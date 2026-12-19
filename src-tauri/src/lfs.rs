//! Git LFS: large files kept outside the history, where the repository only has a
//! small text in their place, the pointer.
//!
//! Reading needs nothing installed: what is a pointer, how big the file behind it is
//! and whether its content is here. Changing anything is the work of the user's own
//! `git-lfs`, which git runs as a filter. Without it, or without its filter set up, git
//! would store the whole file in the history, so `can_store` looks first.
//!
//! A download that fails would stop git halfway, with files of both commits. Inside
//! `moving`, such a file stays as its pointer instead, and `download` brings it afterwards.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::SystemTime;

use git2::{AttrCheckFlags, AttrValue, Delta, DiffDelta, DiffFindOptions, FileMode, IndexEntry, IndexEntryExtendedFlag, Oid, Repository, Tree};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::commits;
use crate::error::{Error, Result};
use crate::ops::{finish, git, git_command, git_stdin, no_git};
use crate::worktree::{DiffSource, err, open};
use crate::{progress, undo};

const MISSING: &str = "lfsMissing";
const NOT_SET_UP: &str = "lfsNotSetUp";
/// No pointer is bigger, says its specification.
const MAX_POINTER: u64 = 1024;
/// GitHub warns above this, and refuses files twice as big.
const LARGE: u64 = 50 * 1024 * 1024;
/// No file of attributes worth reading is bigger.
const MAX_RULES: u64 = 1024 * 1024;

// --- Moving files ------------------------------------------------------------

/// How git runs while it moves files.
#[derive(Clone, Copy, PartialEq)]
struct Mode {
    /// `git-lfs` is missing: the filter is turned off, and pointers are written as they are.
    off: bool,
    /// Every file in LFS is written as its pointer, whether its content is here or not.
    pointers: bool,
}

thread_local! {
    static MOVING: Cell<Option<Mode>> = const { Cell::new(None) };
}

fn within<T>(mode: Mode, work: impl FnOnce() -> T) -> T {
    // On drop, so a panic doesn't leave the thread, which is used again, like this.
    struct Back(Option<Mode>);
    impl Drop for Back {
        fn drop(&mut self) {
            MOVING.set(self.0);
        }
    }
    let _back = Back(MOVING.replace(Some(mode)));
    work()
}

/// Run something that takes files from one commit to another. A file whose content can't
/// be downloaded stays as its pointer, where git would stop halfway; without `git-lfs`,
/// every file in LFS does. `left` says which.
pub fn moving<T>(dir: &str, work: impl FnOnce() -> T) -> T {
    match MOVING.get() {
        Some(_) => work(),
        None => within(Mode { off: broken(dir), pointers: false }, work),
    }
}

/// Like `moving`, for what had better fail without `git-lfs`.
pub fn skipping<T>(work: impl FnOnce() -> T) -> T {
    within(Mode { off: false, pointers: false }, work)
}

/// A clone: nothing of LFS is here yet, and `download` brings it as a step of its own.
pub fn cloning<T>(dir: &str, work: impl FnOnce() -> T) -> T {
    within(Mode { off: broken(dir), pointers: true }, work)
}

/// For every git, and every program that runs it.
pub fn prepare(cmd: &mut Command) {
    let Some(mode) = MOVING.get() else { return };
    // Documented by git-lfs (git-lfs-config(5), lfs.skipdownloaderrors): the file keeps
    // the pointer, and the filter doesn't fail.
    cmd.env("GIT_LFS_SKIP_DOWNLOAD_ERRORS", "1");
    if mode.pointers {
        // Not for anything else: then git-lfs doesn't even use what is here.
        cmd.env("GIT_LFS_SKIP_SMUDGE", "1");
    }
    if mode.off {
        // What `git -c` uses to pass its settings on; a program such as `gh` takes no `-c`.
        let mut settings = std::env::var("GIT_CONFIG_PARAMETERS").unwrap_or_default();
        for set in ["process=", "smudge=", "clean=", "required=false"] {
            settings.push_str(&format!(" 'filter.lfs.{set}'"));
        }
        cmd.env("GIT_CONFIG_PARAMETERS", settings.trim());
    }
}

// --- Pointers ----------------------------------------------------------------

#[derive(Clone, PartialEq, Debug)]
pub struct Pointer {
    /// SHA-256 of the content.
    oid: String,
    pub size: u64,
}

pub fn pointer(bytes: &[u8]) -> Option<Pointer> {
    if bytes.len() as u64 > MAX_POINTER {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let version = text.lines().next()?.strip_prefix("version ")?;
    if !["https://git-lfs.github.com/spec/v1", "https://hawser.github.com/spec/v1"].contains(&version) {
        return None;
    }
    let (mut oid, mut size) = (None, None);
    for line in text.lines().skip(1) {
        match line.split_once(' ')? {
            ("oid", value) => oid = value.strip_prefix("sha256:").filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit())),
            ("size", value) => size = value.parse().ok(),
            // With an extension, what is stored is not the file.
            _ => return None,
        }
    }
    Some(Pointer { oid: oid?.to_string(), size: size? })
}

fn pointer_in(repo: &Repository, id: Oid) -> Option<Pointer> {
    let (size, _) = repo.odb().ok()?.read_header(id).ok()?;
    if size as u64 > MAX_POINTER { None } else { pointer(repo.find_blob(id).ok()?.content()) }
}

/// Open a file if it is one: a pipe would never end, and some devices neither.
fn open_file(path: &Path, follow: bool) -> Option<fs::File> {
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | if follow { 0 } else { libc::O_NOFOLLOW });
    }
    if !follow && !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    options.open(path).ok().filter(|f| f.metadata().is_ok_and(|m| m.is_file()))
}

/// The same for a file of the repository, which must not lead out of it: neither the
/// file nor its folders can be links.
fn open_inside(workdir: &Path, file: &str) -> Option<fs::File> {
    let real_folders = file.match_indices('/').all(|(i, _)| fs::symlink_metadata(workdir.join(&file[..i])).is_ok_and(|m| m.is_dir()));
    if !real_folders || file.split('/').any(|part| part == "..") {
        return None;
    }
    open_file(&workdir.join(file), false)
}

/// The start of a file, enough to tell if it is a pointer.
fn start_of(file: fs::File) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(4 * MAX_POINTER).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// The pointer that a file of the working directory is, if it is one.
fn pointer_on_disk(workdir: &Path, file: &str) -> Option<Pointer> {
    let open = open_inside(workdir, file)?;
    if open.metadata().ok()?.len() > MAX_POINTER { None } else { pointer(&start_of(open)?) }
}

/// Whether a change is of an LFS file on either side.
pub fn in_delta(repo: &Repository, delta: &DiffDelta) -> bool {
    [delta.old_file(), delta.new_file()].iter().any(|f| f.mode() != FileMode::Commit && !f.id().is_zero() && pointer_in(repo, f.id()).is_some())
}

/// Where a pointer's content is, if it is on this computer.
pub fn content(repo: &Repository, pointer: &Pointer) -> Option<PathBuf> {
    // Worktrees share it. A relative `lfs.storage` starts there too.
    let set = repo.config().and_then(|c| c.get_string("lfs.storage")).ok().filter(|s| !s.is_empty());
    let store = repo.commondir().join(set.as_deref().unwrap_or("lfs"));
    let file = store.join("objects").join(&pointer.oid[..2]).join(&pointer.oid[2..4]).join(&pointer.oid);
    fs::metadata(&file).is_ok_and(|m| m.is_file() && m.len() == pointer.size).then_some(file)
}

// --- Which files -------------------------------------------------------------

/// What libgit2 says, which is enough to choose how to show a file: it may not read
/// the attributes of the system. `tracked` asks git.
fn has_filter(repo: &Repository, file: &str) -> bool {
    let value = repo.get_attr(Path::new(file), "filter", AttrCheckFlags::default()).ok().flatten();
    matches!(AttrValue::from_string(value), AttrValue::String("lfs"))
}

/// The ones of these files that go to LFS.
pub fn tracked(dir: &str, files: &[String]) -> Result<HashSet<String>> {
    if files.is_empty() {
        return Ok(HashSet::new());
    }
    let mut child = git_command(&root(dir)?).args(["check-attr", "--stdin", "-z", "filter"]).stdin(Stdio::piped()).spawn().map_err(no_git)?;
    let (mut input, list) = (child.stdin.take().unwrap(), files.join("\0") + "\0");
    // At the same time as reading: git answers as it goes, and stops if nobody reads it.
    let writer = std::thread::spawn(move || input.write_all(list.as_bytes()));
    let out = child.wait_with_output()?;
    let _ = writer.join();
    if !out.status.success() {
        return finish(out).map(|_| HashSet::new());
    }
    // Path, attribute and value, over and over.
    let text = String::from_utf8_lossy(&out.stdout);
    let fields: Vec<&str> = text.split('\0').collect();
    Ok(fields.chunks_exact(3).filter(|f| f[2] == "lfs").map(|f| f[0].to_string()).collect())
}

fn root(dir: &str) -> Result<String> {
    Ok(open(dir)?.workdir().ok_or("noWorkdir")?.to_string_lossy().into_owned())
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Pattern {
    pub pattern: String,
    /// The file that says so.
    pub file: String,
}

/// A whole file of attributes. Git ignores one that is a link, and so does this.
fn rules(file: Option<fs::File>) -> String {
    let Some(file) = file.filter(|f| f.metadata().is_ok_and(|m| m.len() <= MAX_RULES)) else { return String::new() };
    let mut bytes = Vec::new();
    let _ = file.take(MAX_RULES).read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

/// What the user has for every repository.
fn own_rules(repo: &Repository) -> String {
    let set = repo.config().and_then(|c| c.get_path("core.attributesFile")).ok();
    let usual = || {
        let home = || std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(|h| PathBuf::from(h).join(".config"));
        Some(std::env::var_os("XDG_CONFIG_HOME").filter(|d| !d.is_empty()).map(PathBuf::from).or_else(home)?.join("git/attributes"))
    };
    set.or_else(usual).map(|path| rules(open_file(&path, true))).unwrap_or_default()
}

/// The patterns of the repository's own attribute files, and whether the user has more
/// for every repository.
fn patterns(repo: &Repository) -> Result<(Vec<Pattern>, bool)> {
    let workdir = repo.workdir().ok_or("noWorkdir")?;
    let mut files = vec![".gitattributes".to_string()];
    for entry in repo.index().map_err(err)?.iter().filter(|e| e.path.ends_with(b"/.gitattributes")) {
        files.push(String::from_utf8_lossy(&entry.path).into_owned());
    }
    files.dedup();
    let own = own_rules(repo);
    let mut all: Vec<(String, String)> = files.into_iter().map(|f| (rules(open_inside(workdir, &f)), f)).collect();
    all.push((rules(open_file(&repo.commondir().join("info/attributes"), true)), ".git/info/attributes".into()));
    let macros: HashSet<&str> = all.iter().map(|(text, _)| text).chain([&own]).flat_map(|text| text.lines()).filter_map(lfs_macro).collect();
    let found = all
        .iter()
        .flat_map(|(text, file)| text.lines().filter_map(|line| lfs_pattern(line, &macros)).map(|pattern| Pattern { pattern, file: file.clone() }))
        .collect();
    Ok((found, own.lines().any(|line| lfs_pattern(line, &macros).is_some())))
}

/// The name of "[attr]large filter=lfs -text".
fn lfs_macro(line: &str) -> Option<&str> {
    let mut words = line.trim().strip_prefix("[attr]")?.split_whitespace();
    let name = words.next()?;
    words.any(|w| w == "filter=lfs").then_some(name)
}

/// The pattern of a line such as `*.psd filter=lfs diff=lfs merge=lfs -text`.
fn lfs_pattern(line: &str, macros: &HashSet<&str>) -> Option<String> {
    let line = line.trim();
    let (pattern, attributes) = match line.strip_prefix('"') {
        Some(rest) => rest.split_once('"')?,
        None => line.split_once([' ', '\t'])?,
    };
    if pattern.starts_with('#') || pattern.starts_with("[attr]") || !attributes.split_whitespace().any(|a| a == "filter=lfs" || macros.contains(a)) {
        return None;
    }
    // How git-lfs writes a space, and a "#" at the start.
    Some(pattern.replace("[[:space:]]", " ").replace("\\#", "#"))
}

// --- The state of a repository -----------------------------------------------

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Setup {
    Ready,
    /// `git-lfs` isn't installed.
    Missing,
    /// It is, but git doesn't know it has to run it.
    NotSetUp,
    /// Nothing would upload the content with a push.
    NoHook,
}

struct Tool {
    installed: bool,
    configured: bool,
    /// The user told it not to download on its own.
    skips: bool,
    hook: bool,
}

/// `git lfs …`. The filter may name a `git-lfs` that isn't in the `PATH`.
fn lfs(dir: &str, args: &[&str]) -> Vec<String> {
    let mut all = Vec::new();
    if let Some(program) = own_program(dir) {
        // Only counts if git finds no `git-lfs`. An alias runs in the root of the repository.
        all.extend(["-c".to_string(), format!("alias.lfs=!cd \"${{GIT_PREFIX:-.}}\" && {program}")]);
    }
    all.push("lfs".into());
    all.extend(args.iter().map(|a| a.to_string()));
    all
}

fn run_lfs(dir: &str, args: &[&str]) -> Result<String> {
    git(dir, &lfs(dir, args).iter().map(String::as_str).collect::<Vec<_>>())
}

/// The program of the filter as the settings write it, quotes included, if it has a path.
fn own_program(dir: &str) -> Option<String> {
    let filters = filters(dir);
    let command = filters.iter().find(|(key, _)| key.ends_with(".process")).or(filters.iter().find(|(key, _)| key.ends_with(".clean")))?.1.trim();
    let end = match command.chars().next()? {
        quote @ ('"' | '\'') => command[1..].find(quote)? + 2,
        _ => command.find(' ').unwrap_or(command.len()),
    };
    let program = &command[..end];
    program.contains(['/', '\\']).then(|| program.to_string())
}

/// The commands of the filter. Git itself says, because libgit2 doesn't read every file
/// it takes settings from.
fn filters(dir: &str) -> Vec<(String, String)> {
    settings(dir, r"^filter\.lfs\.(clean|smudge|process)$")
}

fn settings(dir: &str, names: &str) -> Vec<(String, String)> {
    let out = git(dir, &["config", "--get-regexp", names, "."]).unwrap_or_default();
    let mut all: Vec<(String, String)> = Vec::new();
    for (key, value) in out.lines().filter_map(|l| l.split_once(' ')) {
        // The last one is the one that counts.
        all.retain(|(k, _)| k != key);
        all.push((key.to_string(), value.to_string()));
    }
    all
}

fn installed(dir: &str) -> bool {
    run_lfs(dir, &["version"]).is_ok()
}

/// Git has been told to run a program that isn't there.
fn broken(dir: &str) -> bool {
    !filters(dir).is_empty() && !installed(dir)
}

fn tool(dir: &str) -> Tool {
    let filters = filters(dir);
    Tool {
        installed: installed(dir),
        configured: filters.iter().any(|(key, _)| !key.ends_with(".smudge")),
        skips: filters.iter().any(|(_, v)| v.contains("--skip")),
        hook: has_hook(dir),
    }
}

/// Whether something uploads the content with a push, as far as it can be told.
fn has_hook(dir: &str) -> bool {
    if settings(dir, r"^hook\..*\.command$").iter().any(|(_, v)| v.contains("lfs")) {
        return true;
    }
    let hooks = Path::new(dir).join(git(dir, &["rev-parse", "--git-path", "hooks"]).unwrap_or_default());
    let read = |path: PathBuf| open_file(&path, true).and_then(start_of).map(|b| String::from_utf8_lossy(&b).to_lowercase());
    let Some(hook) = read(hooks.join("pre-push")) else { return false };
    if hook.contains("lfs") {
        return true;
    }
    // Husky keeps its own in ".husky/_", and they run the ones of the folder above.
    if hooks.ends_with("_") {
        return read(hooks.join("../pre-push")).is_some_and(|hook| hook.contains("lfs"));
    }
    // These run what some other file says: better to say nothing than to be wrong.
    ["husky", "lefthook", "pre-commit", "overcommit", "pre-push.d"].iter().any(|runner| hook.contains(runner))
}

impl Tool {
    fn state(&self) -> Setup {
        match self {
            Tool { installed: false, .. } => Setup::Missing,
            Tool { configured: false, .. } => Setup::NotSetUp,
            Tool { hook: false, .. } => Setup::NoHook,
            _ => Setup::Ready,
        }
    }

    /// Whether git can turn files into pointers and back.
    fn works(&self) -> Result<()> {
        match self.state() {
            Setup::Missing => Err(MISSING.into()),
            Setup::NotSetUp => Err(NOT_SET_UP.into()),
            _ => Ok(()),
        }
    }
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// None if the repository doesn't use LFS, and then there is nothing else either.
    pub setup: Option<Setup>,
    pub patterns: Vec<Pattern>,
    /// The user told `git-lfs` not to download on its own.
    pub skips: bool,
    /// Files of which only the pointer is here.
    pub pending: usize,
    /// What has to be downloaded for them.
    pub pending_bytes: u64,
    /// Files that a pattern covers, but whose content is in the history.
    pub plain: Vec<String>,
    /// The ones of the files asked about that go to LFS.
    pub marked: Vec<String>,
}

/// `changed`: files to mark if they go to LFS.
pub fn status(dir: &str, changed: &[String]) -> Result<Status> {
    let repo = open(dir)?;
    if repo.is_bare() {
        return Ok(Status::default());
    }
    let (patterns, own) = patterns(&repo)?;
    if patterns.is_empty() && !own {
        return Ok(Status::default());
    }
    let entries = entries(&repo)?;
    let mut names: Vec<String> = entries.iter().map(|(path, _)| path.clone()).collect();
    names.extend(changed.iter().cloned());
    let lfs = tracked(dir, &names)?;
    if patterns.is_empty() && lfs.is_empty() {
        return Ok(Status::default());
    }
    let tool = tool(dir);
    let mut out = Status { setup: Some(tool.state()), skips: tool.skips, patterns, ..Status::default() };
    out.marked = changed.iter().filter(|f| lfs.contains(*f)).cloned().collect();

    let workdir = repo.workdir().ok_or("noWorkdir")?;
    let odb = repo.odb().map_err(err)?;
    for (path, entry) in entries.iter().filter(|(path, _)| lfs.contains(path)) {
        match pointer_in(&repo, entry.id) {
            // An empty file has no pointer.
            None if odb.read_header(entry.id).is_ok_and(|(size, _)| size > 0) => out.plain.push(path.clone()),
            None => {}
            Some(pointer) => {
                if pointer_on_disk(workdir, path).as_ref() == Some(&pointer) {
                    out.pending += 1;
                    out.pending_bytes += if content(&repo, &pointer).is_some() { 0 } else { pointer.size };
                }
            }
        }
    }
    Ok(out)
}

fn entries(repo: &Repository) -> Result<Vec<(String, IndexEntry)>> {
    Ok(repo.index().map_err(err)?.iter().filter(is_file).map(|e| (String::from_utf8_lossy(&e.path).into_owned(), e)).collect())
}

/// The files that are only their pointer, and whether their content is here to be put
/// in place.
fn pending(dir: &str) -> Result<Vec<(String, bool)>> {
    let repo = open(dir)?;
    let Some(workdir) = repo.workdir() else { return Ok(Vec::new()) };
    let (patterns, own) = patterns(&repo)?;
    if patterns.is_empty() && !own {
        return Ok(Vec::new());
    }
    let entries = entries(&repo)?;
    let lfs = tracked(dir, &entries.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>())?;
    let waiting = entries.into_iter().filter(|(path, _)| lfs.contains(path)).filter_map(|(path, entry)| {
        let pointer = pointer_on_disk(workdir, &path)?;
        (pointer_in(&repo, entry.id)? == pointer).then(|| (path, content(&repo, &pointer).is_some()))
    });
    Ok(waiting.collect())
}

/// What moving to another commit left without its content.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Left {
    pub files: usize,
    /// `download` can bring it. If not, `git-lfs` is missing or isn't set up.
    pub download: bool,
}

/// The files that are only their pointer now. To give to `left` after moving.
pub fn waiting(dir: &str) -> HashSet<String> {
    pending(dir).unwrap_or_default().into_iter().map(|(path, _)| path).collect()
}

pub fn left(dir: &str, before: &HashSet<String>) -> Option<Left> {
    let files = waiting(dir).difference(before).count();
    if files == 0 {
        return None;
    }
    let tool = tool(dir);
    // As they asked for.
    (!tool.skips).then(|| Left { files, download: tool.works().is_ok() })
}

/// A file, settled and wanted in the working directory.
fn is_file(e: &IndexEntry) -> bool {
    let stage = (e.flags >> 12) & 3;
    stage == 0 && e.mode & 0o170000 == 0o100000 && e.flags_extended & IndexEntryExtendedFlag::SKIP_WORKTREE.bits() == 0
}

type Stamp = (u64, Option<SystemTime>);

/// Whether a file that libgit2 takes for changed, since it was staged, holds what its pointer says. Libgit2
/// doesn't run the filter: once the date of the file changes, it compares the content
/// with the pointer.
pub fn only_looks_changed(repo: &Repository, entry: &git2::StatusEntry) -> bool {
    static HASHES: LazyLock<Mutex<HashMap<PathBuf, (Stamp, String)>>> = LazyLock::new(Default::default);
    if !entry.status().contains(git2::Status::WT_MODIFIED) {
        return false;
    }
    let Some(delta) = entry.index_to_workdir().filter(|d| d.old_file().mode() == d.new_file().mode()) else { return false };
    let (Some(file), Some(workdir)) = (delta.old_file().path().and_then(Path::to_str).map(str::to_string), repo.workdir()) else { return false };
    let Some(pointer) = pointer_in(repo, delta.old_file().id()) else { return false };
    let full = workdir.join(&file);
    let Some(meta) = fs::symlink_metadata(&full).ok().filter(|m| m.is_file() && m.len() == pointer.size) else { return false };
    if !has_filter(repo, &file) {
        return false;
    }
    let stamp = (meta.len(), meta.modified().ok());
    let known = || HASHES.lock().unwrap_or_else(PoisonError::into_inner);
    let hash = known().get(&full).filter(|(of, _)| *of == stamp).map(|(_, hash)| hash.clone());
    // It is asked every few seconds, and the file may be huge.
    let Some(hash) = hash.or_else(|| {
        let hash = sha256(&full)?;
        known().insert(full, (stamp, hash.clone()));
        Some(hash)
    }) else {
        return false;
    };
    hash == pointer.oid
}

fn sha256(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let (mut hash, mut buf) = (Sha256::new(), vec![0; 64 * 1024]);
    loop {
        match file.read(&mut buf).ok()? {
            0 => return Some(hash.finalize().iter().map(|b| format!("{b:02x}")).collect()),
            n => hash.update(&buf[..n]),
        }
    }
}

// --- Seeing the file and not its pointer -------------------------------------

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Version {
    pub size: u64,
    /// In LFS, and not in the history.
    pub lfs: bool,
    /// Its content is on this computer.
    pub here: bool,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Versions {
    /// In a conflict, "ours".
    pub old: Option<Version>,
    /// In a conflict, "theirs".
    pub new: Option<Version>,
}

enum Place {
    Blob(Oid),
    File(PathBuf),
    Nowhere,
}

pub struct Side {
    pub version: Version,
    place: Place,
}

impl Side {
    fn of(repo: &Repository, pointer: &Pointer) -> Side {
        let place = content(repo, pointer).map_or(Place::Nowhere, Place::File);
        Side { version: Version { size: pointer.size, lfs: true, here: !matches!(place, Place::Nowhere) }, place }
    }

    fn blob(repo: &Repository, id: Oid) -> Result<Side> {
        if let Some(pointer) = pointer_in(repo, id) {
            return Ok(Side::of(repo, &pointer));
        }
        let (size, _) = repo.odb().and_then(|odb| odb.read_header(id)).map_err(err)?;
        Ok(Side { version: Version { size: size as u64, lfs: false, here: true }, place: Place::Blob(id) })
    }

    fn disk(repo: &Repository, file: &Path) -> Option<Side> {
        let (workdir, file) = (repo.workdir()?, file.to_str()?);
        let size = open_inside(workdir, file)?.metadata().ok()?.len();
        if let Some(pointer) = pointer_on_disk(workdir, file) {
            return Some(Side::of(repo, &pointer));
        }
        Some(Side { version: Version { size, lfs: has_filter(repo, file), here: true }, place: Place::File(workdir.join(file)) })
    }

    /// None if it isn't here or is bigger than `limit`.
    pub fn read(&self, repo: &Repository, limit: u64) -> Option<Vec<u8>> {
        if self.version.size > limit {
            return None;
        }
        match &self.place {
            Place::Blob(id) => Some(repo.find_blob(*id).ok()?.content().to_vec()),
            Place::File(path) => {
                let mut bytes = Vec::new();
                open_file(path, false)?.take(limit).read_to_end(&mut bytes).ok()?;
                Some(bytes)
            }
            Place::Nowhere => None,
        }
    }
}

pub struct Sides {
    pub old: Option<Side>,
    pub new: Option<Side>,
}

impl Sides {
    pub fn versions(&self) -> Versions {
        let version = |side: &Option<Side>| side.as_ref().map(|s| s.version.clone());
        Versions { old: version(&self.old), new: version(&self.new) }
    }
}

/// What a change compares, if any of its sides is in LFS.
pub fn sides(repo: &Repository, source: DiffSource, delta: &DiffDelta) -> Result<Option<Sides>> {
    let (old, new) = (delta.old_file(), delta.new_file());
    if [&old, &new].iter().any(|f| matches!(f.mode(), FileMode::Commit | FileMode::Tree | FileMode::Link)) {
        return Ok(None);
    }
    let sides = Sides {
        old: if matches!(delta.status(), Delta::Added | Delta::Untracked) { None } else { Some(Side::blob(repo, old.id())?) },
        new: match source {
            _ if delta.status() == Delta::Deleted => None,
            DiffSource::Unstaged => new.path().and_then(|path| Side::disk(repo, path)),
            _ => Some(Side::blob(repo, new.id())?),
        },
    };
    let lfs = [&sides.old, &sides.new].into_iter().flatten().any(|s| s.version.lfs);
    Ok(lfs.then_some(sides))
}

/// Both sides of a conflict over an LFS file. Git merges the pointers as text, and
/// what it leaves in the file is worth nothing.
pub fn in_conflict(repo: &Repository, file: &str) -> Option<Versions> {
    let index = repo.index().ok()?;
    let side = |stage| index.get_path(Path::new(file), stage).and_then(|e| Side::blob(repo, e.id).ok()).map(|s| s.version);
    let versions = Versions { old: side(2), new: side(3) };
    let lfs = [&versions.old, &versions.new].into_iter().flatten().any(|v| v.lfs);
    lfs.then_some(versions)
}

// --- Before git does something it shouldn't ----------------------------------

/// Fails if staging these files would put in the history what belongs in LFS, or
/// store as their content the remains of a conflict between pointers.
pub fn can_store(dir: &str, files: &[String]) -> Result<()> {
    if files.is_empty() {
        return Ok(());
    }
    let root = PathBuf::from(root(dir)?);
    let mut lfs: Vec<String> = tracked(dir, files)?.into_iter().collect();
    lfs.sort();
    let mut contents = false;
    for file in lfs {
        let Some(start) = open_inside(&root, &file).and_then(start_of).filter(|s| !s.is_empty()) else { continue };
        let text = String::from_utf8_lossy(&start);
        if text.contains("<<<<<<< ") && text.contains("oid sha256:") {
            return Err(Error::new("lfsConflict").with("path", file));
        }
        contents = contents || pointer(&start).is_none();
    }
    if contents { tool(dir).works() } else { Ok(()) }
}

/// Fails if git couldn't write these files: it deletes what is there before finding out.
pub fn can_write(dir: &str, files: &[String]) -> Result<()> {
    if broken(dir) && !tracked(dir, files)?.is_empty() { Err(MISSING.into()) } else { Ok(()) }
}

/// Git compares again, through the filter, the files written in the same second as its
/// index, and goes on doing so until it writes the index again. Without `git-lfs` that
/// fails, also for a commit that has nothing to do with them. True if it did something.
pub fn settle(dir: &str) -> bool {
    if !broken(dir) {
        return false;
    }
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let args = ["update-index", "-q", "--refresh", "--force-write-index"];
    // It says no if there are changes, and writes the index all the same.
    within(Mode { off: true, pointers: false }, || drop(git(dir, &args)));
    true
}

/// Fails if this stash has files in LFS and there is no `git-lfs`. They would come back
/// as pointers, and nothing would say that their content is somewhere else.
pub fn can_unstash(dir: &str, stash: &str) -> Result<()> {
    if !broken(dir) {
        return Ok(());
    }
    let repo = open(dir)?;
    let stash = commits::read(&repo, commits::find(&repo, stash)?)?;
    let has = |from: Option<Tree>, to: &commits::Commit| -> Result<bool> {
        let diff = repo.diff_tree_to_tree(from.as_ref(), Some(&to.tree(&repo)?), None).map_err(err)?;
        Ok(diff.deltas().any(|d| in_delta(&repo, &d)))
    };
    let untracked = stash.parents().get(2).map(|id| commits::read(&repo, *id)).transpose()?;
    if has(stash.parent_tree(&repo)?, &stash)? || untracked.is_some_and(|untracked| has(None, &untracked).unwrap_or(true)) { Err(MISSING.into()) } else { Ok(()) }
}

/// What git, its hooks or a server say about LFS.
pub fn explain(lower: &str) -> Option<&'static str> {
    let has = |texts: &[&str]| texts.iter().any(|t| lower.contains(t));
    if has(&["git-lfs: command not found", "git-lfs: not found", "'git-lfs' was not found", "'lfs' is not a git command"]) {
        Some(MISSING)
    } else if has(&["gh008", "unknown git lfs object", "lfs objects are missing"]) {
        Some("lfsNotUploaded")
    } else if has(&["hook already exists: "]) {
        Some("lfsHookExists")
    } else {
        None
    }
}

// --- Operations --------------------------------------------------------------

/// The hooks `git lfs install` adds, for pushing and for locked files.
const HOOKS: [&str; 4] = ["pre-push", "post-checkout", "post-commit", "post-merge"];

/// Tell git to run `git-lfs`, only in this repository. Gives back the hooks of the
/// repository's own that it didn't add itself to: `git lfs install` stops at the first
/// one, once the filters are in place.
pub fn set_up(dir: &str) -> Result<Vec<String>> {
    let done = run_lfs(dir, &["install", "--local"]);
    if let Err(e) = done {
        if e != "lfsHookExists" || !tool(dir).configured {
            return Err(e);
        }
    }
    let hooks = Path::new(dir).join(git(dir, &["rev-parse", "--git-path", "hooks"])?);
    let ours = |name: &&str| open_file(&hooks.join(name), true).and_then(start_of).is_some_and(|b| String::from_utf8_lossy(&b).contains("git lfs"));
    Ok(HOOKS.iter().filter(|name| !ours(name)).map(|name| name.to_string()).collect())
}

/// Send new files to LFS: the ones `patterns` cover, and the ones named in `names` as
/// they are. `stored` are files already in the index with their content, to turn into
/// pointers there; what isn't staged stays that way.
/// Gives back what `set_up` does, if it had to run.
pub fn track(dir: &str, patterns: &[String], names: &[String], stored: &[String]) -> Result<Vec<String>> {
    let bad = |p: &&String| p.trim().is_empty() || p.starts_with(['-', '!', '#']) || p.contains(['\n', '\r', '"']);
    if let Some(bad) = patterns.iter().chain(names).find(bad) {
        return Err(Error::new("lfsBadPattern").with("pattern", bad));
    }
    let dir = &root(dir)?;
    // `git lfs track` would write wherever a link leads.
    let file = Path::new(dir).join(".gitattributes");
    if fs::symlink_metadata(&file).is_ok_and(|m| !m.is_file()) {
        return Err("lfsBadAttributes".into());
    }
    let hooks = match tool(dir).works() {
        Err(e) if e == NOT_SET_UP => set_up(dir)?,
        other => other.map(|_| Vec::new())?,
    };
    let before = fs::read(&file).unwrap_or_default();
    for (files, flag) in [(patterns, None), (names, Some("--filename"))] {
        if !files.is_empty() {
            let mut args = vec!["track"];
            args.extend(flag);
            args.push("--");
            args.extend(files.iter().map(String::as_str));
            run_lfs(dir, &args)?;
        }
    }
    if stored.is_empty() {
        return Ok(hooks);
    }
    let repo = open(dir)?;
    let index = repo.index().map_err(err)?;
    if index.has_conflicts() {
        return Err("conflicts".into());
    }
    let mut changes = String::new();
    if let Some(rules) = staged_rules(&repo, &before, &fs::read(&file).unwrap_or_default())? {
        let mode = index.get_path(Path::new(".gitattributes"), 0).map_or(0o100644, |e| e.mode);
        changes.push_str(&format!("{mode:o} {}\t.gitattributes\0", git_stdin(dir, &["hash-object", "-w", "--stdin", "--no-filters"], &rules)?));
    }
    for file in stored {
        let Some(entry) = index.get_path(Path::new(file), 0) else { continue };
        let empty = repo.odb().and_then(|odb| odb.read_header(entry.id)).map_err(err)?.0 == 0;
        if !empty && pointer_in(&repo, entry.id).is_none() {
            changes.push_str(&format!("{:o} {}\t{file}\0", entry.mode, store(dir, file, entry.id)?));
        }
    }
    if !changes.is_empty() {
        git_stdin(dir, &["update-index", "-z", "--add", "--index-info"], changes.as_bytes())?;
    }
    Ok(hooks)
}

/// What `.gitattributes` has in the index, with the lines that are in `after` and not in
/// `before` at the end. The user may have others there that aren't staged.
fn staged_rules(repo: &Repository, before: &[u8], after: &[u8]) -> Result<Option<Vec<u8>>> {
    let lines = |text: &[u8]| text.split(|b| *b == b'\n').map(|l| l.strip_suffix(b"\r").unwrap_or(l).to_vec()).filter(|l| !l.is_empty()).collect::<Vec<_>>();
    let known: HashSet<Vec<u8>> = lines(before).into_iter().collect();
    let new: Vec<Vec<u8>> = lines(after).into_iter().filter(|l| !known.contains(l)).collect();
    if new.is_empty() {
        return Ok(None);
    }
    let mut text = match repo.index().map_err(err)?.get_path(Path::new(".gitattributes"), 0) {
        Some(entry) => repo.find_blob(entry.id).map_err(err)?.content().to_vec(),
        None => Vec::new(),
    };
    let end: &[u8] = if text.windows(2).any(|w| w == b"\r\n") { b"\r\n" } else { b"\n" };
    if !text.is_empty() && !text.ends_with(b"\n") {
        text.extend_from_slice(end);
    }
    for line in new {
        text.extend(line);
        text.extend_from_slice(end);
    }
    Ok(Some(text))
}

/// Give the content that the index has to LFS, and its pointer back. The file on disk may
/// have changes that nobody has staged.
fn store(dir: &str, file: &str, blob: Oid) -> Result<Oid> {
    let mut read = git_command(dir).args(["cat-file", "blob", &blob.to_string()]).stderr(Stdio::null()).spawn().map_err(no_git)?;
    let out = git_command(dir).args(["hash-object", "-w", "--stdin", "--path", file]).stdin(read.stdout.take().unwrap()).output().map_err(no_git);
    let whole = read.wait()?.success();
    let id = Oid::from_str(&finish(out?)?).map_err(err)?;
    if whole && pointer_in(&open(dir)?, id).is_some() { Ok(id) } else { Err(Error::new("lfsFailed").detail(file)) }
}

/// Stop sending new files to LFS. `file` is the one with the pattern.
pub fn untrack(dir: &str, pattern: &str, file: &str) -> Result<()> {
    let stays = || Error::new("lfsPatternStays").with("pattern", pattern).with("file", file);
    let root = PathBuf::from(root(dir)?);
    open_inside(&root, file).ok_or_else(stays)?;
    let folder = root.join(file.strip_suffix(".gitattributes").ok_or_else(stays)?);
    run_lfs(&folder.to_string_lossy(), &["untrack", "--", pattern])?;
    if patterns(&open(dir)?)?.0.iter().any(|p| p.pattern == pattern && p.file == file) { Err(stays()) } else { Ok(()) }
}

/// Bring the content of the files that only have their pointer. In two halves: the
/// download can be cancelled, and writing the files can't, so none is cut short.
pub fn download(dir: &str) -> Result<()> {
    tool(dir).works()?;
    if git(dir, &["remote"])?.is_empty() {
        return Err("noRemotes".into());
    }
    let fetch = lfs(dir, &["fetch"]);
    let fetched = progress::git(dir, &fetch.iter().map(String::as_str).collect::<Vec<_>>());
    progress::no_way_back()?;
    // Even if some file failed: the others are here.
    let written = undo::unrecorded(dir, || put_in_place(dir));
    fetched.map_err(|e| if e.code.is_empty() { Error::new("lfsFailed").detail(e.text()) } else { e })?;
    written
}

/// Write the files whose content is here, and only those: without names, `git lfs
/// checkout` would also bring back the ones the user has deleted.
fn put_in_place(dir: &str) -> Result<()> {
    let root = root(dir)?;
    let ready: Vec<String> = pending(dir)?.into_iter().filter(|(_, here)| *here).map(|(path, _)| escaped(&path)).collect();
    // Windows allows 32K characters per command.
    for chunk in ready.chunks(100) {
        let mut args = vec!["checkout", "--"];
        args.extend(chunk.iter().map(String::as_str));
        run_lfs(&root, &args)?;
    }
    Ok(())
}

/// A path as `git lfs checkout` takes it: as a pattern, where "[x]" would be one letter.
fn escaped(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for c in path.chars() {
        if matches!(c, '\\' | '[' | ']' | '*' | '?') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Large {
    pub path: String,
    pub size: u64,
    /// A pattern already covers it, but what is staged is its content.
    pub tracked: bool,
    /// In the index already.
    pub stored: bool,
}

#[derive(Serialize, Default, PartialEq, Debug)]
pub struct LargeFiles {
    pub files: Vec<Large>,
    /// Whether `git-lfs` is there to take them.
    pub installed: bool,
}

/// What is about to be committed that is better in LFS: what is staged, and `loose`, the
/// files that will be staged with it.
pub fn large_files(dir: &str, loose: &[String]) -> Result<LargeFiles> {
    let repo = open(dir)?;
    let head = commits::head_tree(&repo)?;
    // What a merge brings is already in the history.
    let merged: Option<Tree> = commits::find(&repo, "MERGE_HEAD").and_then(|id| commits::read(&repo, id)?.tree(&repo)).ok();
    let mut diff = repo.diff_tree_to_index(head.as_ref(), None, None).map_err(err)?;
    diff.find_similar(Some(DiffFindOptions::new().renames(true).exact_match_only(true))).map_err(err)?;
    let odb = repo.odb().map_err(err)?;
    let mut staged = Vec::new();
    for delta in diff.deltas().filter(|d| matches!(d.status(), Delta::Added | Delta::Modified)) {
        let file = delta.new_file();
        let Some(path) = file.path().filter(|_| matches!(file.mode(), FileMode::Blob | FileMode::BlobExecutable)) else { continue };
        if merged.as_ref().is_some_and(|t| t.get_path(path).is_ok_and(|e| e.id() == file.id())) || pointer_in(&repo, file.id()).is_some() {
            continue;
        }
        let (size, _) = odb.read_header(file.id()).map_err(err)?;
        if size > 0 {
            staged.push((path.to_string_lossy().into_owned(), size as u64));
        }
    }

    let (rules, own) = patterns(&repo)?;
    let lfs = if own || !rules.is_empty() { tracked(dir, &staged.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>())? } else { HashSet::new() };
    let mut files: Vec<Large> = staged
        .into_iter()
        .map(|(path, size)| Large { tracked: lfs.contains(&path), path, size, stored: true })
        .filter(|f| f.tracked || f.size > LARGE)
        .collect();
    let workdir = repo.workdir().ok_or("noWorkdir")?;
    let big = |path: &String| fs::symlink_metadata(workdir.join(path)).ok().filter(|m| m.is_file() && m.len() > LARGE).map(|m| m.len());
    let loose: Vec<(String, u64)> = loose.iter().filter_map(|path| Some((path.clone(), big(path)?))).collect();
    let lfs = tracked(dir, &loose.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>())?;
    // The ones with a pattern go to LFS by themselves, or `can_store` says why not.
    let loose = loose.into_iter().filter(|(path, _)| !lfs.contains(path) && !files.iter().any(|f| f.path == *path));
    let loose: Vec<Large> = loose.map(|(path, size)| Large { path, size, tracked: false, stored: false }).collect();
    files.extend(loose);
    let installed = !files.is_empty() && installed(dir);
    Ok(LargeFiles { files, installed })
}

/// What to do with the files of `large_files`.
#[derive(Deserialize)]
pub struct Tracking {
    pub patterns: Vec<String>,
    pub names: Vec<String>,
    pub stored: Vec<String>,
}

/// Almost everything runs with `fake-git-lfs.sh` in place of `git-lfs`, in a `PATH`
/// and a configuration of its own. Only `a_round_trip_with_the_real_one` needs the real
/// one, and does nothing without it.
#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use crate::images;
    use crate::ops::{self, tests::write};
    use crate::submodules::{Follow, following};
    use crate::worktree::{DiffOpts, FileDiff, file_diff, file_sides, working_status};
    use std::cell::RefCell;
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    thread_local! {
        static PLACE: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
    }

    /// What git runs with in these tests; nothing in the rest.
    pub fn isolate(cmd: &mut Command) {
        PLACE.with_borrow(|place| {
            let Some(place) = place else { return };
            let path = std::env::var_os("PATH").unwrap_or_default();
            let dirs = std::iter::once(place.join("bin")).chain(std::env::split_paths(&path));
            cmd.env("PATH", std::env::join_paths(dirs).unwrap())
                .env("GIT_CONFIG_GLOBAL", place.join("gitconfig"))
                .env("GIT_CONFIG_NOSYSTEM", "1");
        });
    }

    const ODD: &str = "año [x] 😀.bin";

    struct Lab {
        base: PathBuf,
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            PLACE.set(None);
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    impl Lab {
        fn new(name: &str) -> Lab {
            let base = std::env::temp_dir().join(format!("gitopen-lfs-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(base.join("bin")).unwrap();
            let config = "[user]\n\tname = Ada\n\temail = ada@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n";
            fs::write(base.join("gitconfig"), config).unwrap();
            PLACE.set(Some(base.clone()));
            Lab { base }
        }

        /// With the fake one installed.
        fn fake(name: &str) -> Lab {
            let lab = Lab::new(name);
            // To check the tests against the real one, where it is installed.
            if std::env::var_os("GITOPEN_REAL_LFS").is_none() {
                lab.program(include_str!("../tests/fake-git-lfs.sh"));
            }
            lab
        }

        fn program(&self, text: &str) {
            let file = self.base.join("bin/git-lfs");
            fs::write(&file, text).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        }

        /// What a shell says without it. It can't just be taken away: the computer may have the real one.
        fn uninstall(&self) {
            self.program("#!/bin/sh\necho 'git-lfs: command not found' >&2\nexit 127\n");
        }

        fn path(&self, name: &str) -> String {
            self.base.join(name).to_str().unwrap().to_string()
        }

        fn repo(&self) -> String {
            let d = self.path("repo");
            ops::init(&d).unwrap();
            d
        }

        /// A repository that keeps `*.bin` in LFS, with one commit.
        fn tracking(&self) -> String {
            let d = self.repo();
            track(&d, &["*.bin".into()], &[], &[]).unwrap();
            write(&d, ODD, "one\n");
            write(&d, "a.txt", "text\n");
            save(&d);
            d
        }

        /// The same, pushed to a remote of its own. Gives its URL too.
        fn shared(&self) -> (String, String) {
            let d = self.tracking();
            let bare = self.path("remote.git");
            git(&d, &["init", "-q", "--bare", &bare]).unwrap();
            let url = format!("file://{bare}");
            ops::add_remote(&d, "origin", &url).unwrap();
            ops::push(&d, false).unwrap();
            (d, url)
        }
    }

    fn save(d: &str) -> String {
        ops::stage_all(d).unwrap();
        ops::commit(d, "save", false).unwrap()
    }

    fn read(d: &str, file: &str) -> String {
        fs::read_to_string(Path::new(d).join(file)).unwrap()
    }

    /// What the index has for a file.
    fn stored(d: &str, file: &str) -> Vec<u8> {
        let repo = open(d).unwrap();
        let entry = repo.index().unwrap().get_path(Path::new(file), 0).unwrap();
        repo.find_blob(entry.id).unwrap().content().to_vec()
    }

    fn state(d: &str) -> Status {
        status(d, &[]).unwrap()
    }

    fn changes(d: &str) -> Vec<(String, &'static str)> {
        let s = working_status(d).unwrap();
        s.staged.into_iter().chain(s.unstaged).chain(s.conflicted).map(|e| (e.path, e.status)).collect()
    }

    fn view(d: &str, source: DiffSource, file: &str, commit: Option<&str>) -> FileDiff {
        file_diff(d, source, file, commit, None, DiffOpts::default()).unwrap()
    }

    fn lines(diff: &FileDiff) -> Vec<String> {
        diff.hunks.iter().flat_map(|h| &h.lines).map(|l| format!("{}{}", l.kind, l.text)).collect()
    }

    fn in_lfs(size: u64, here: bool) -> Option<Version> {
        Some(Version { size, lfs: true, here })
    }

    fn undo_last(d: &str) {
        undo::undo(d, undo::last(d).unwrap().expect("something to undo").id).unwrap();
    }

    #[test]
    fn reads_pointers_and_patterns() {
        let oid = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";
        let text = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize 12345\n");
        assert_eq!(pointer(text.as_bytes()), Some(Pointer { oid: oid.into(), size: 12345 }));
        for bad in [
            String::new(),
            "version https://git-lfs.github.com/spec/v1\n".into(),
            text.replace("4d7a", "../.."),
            text.replace("12345", "-1"),
            text.replace("oid", "ext-0-x sha256:1\noid"),
            format!("{text}{}", "x 1\n".repeat(400)),
        ] {
            assert_eq!(pointer(bad.as_bytes()), None, "{bad:?}");
        }
        for (line, pattern) in [
            ("*.psd filter=lfs diff=lfs merge=lfs -text", Some("*.psd")),
            ("my[[:space:]]file.bin\tfilter=lfs", Some("my file.bin")),
            ("\"my file.bin\" filter=lfs", Some("my file.bin")),
            ("\\#1.bin filter=lfs", Some("#1.bin")),
            ("*.iso big", Some("*.iso")),
            ("[attr]big filter=lfs", None),
            ("# *.psd filter=lfs", None),
            ("*.txt text", None),
            ("*.psd -filter", None),
            ("", None),
        ] {
            assert_eq!(lfs_pattern(line, &HashSet::from(["big"])).as_deref(), pattern, "{line:?}");
        }
    }

    /// A clone, a change and a push, and what another clone gets from it.
    fn round_trip(lab: &Lab) {
        let (_, url) = lab.shared();
        let a = lab.path("a");
        ops::clone(&url, &a).unwrap();
        // Only the pointers: the rest is another step, which can fail without losing the clone.
        assert!(pointer(read(&a, ODD).as_bytes()).is_some());
        if state(&a).setup != Some(Setup::Ready) {
            set_up(&a).unwrap();
        }
        let s = state(&a);
        assert_eq!((s.setup, s.pending, s.pending_bytes), (Some(Setup::Ready), 1, 4));
        download(&a).unwrap();
        assert_eq!((read(&a, ODD).as_str(), state(&a).pending), ("one\n", 0));
        assert_eq!(changes(&a), []);

        write(&a, ODD, "two, longer\n");
        assert_eq!(changes(&a), [(ODD.to_string(), "modified")]);
        save(&a);
        assert_eq!(pointer(&stored(&a, ODD)).unwrap().size, 12);
        ops::push(&a, false).unwrap();

        let b = lab.path("b");
        ops::clone(&url, &b).unwrap();
        set_up(&b).unwrap();
        download(&b).unwrap();
        assert_eq!(read(&b, ODD), "two, longer\n");
    }

    #[test]
    fn clones_changes_and_pushes() {
        round_trip(&Lab::fake("round-trip"));
    }

    #[test]
    fn a_round_trip_with_the_real_one() {
        let lab = Lab::new("real");
        if git(lab.base.to_str().unwrap(), &["lfs", "version"]).is_err() {
            eprintln!("skipped: git-lfs is not installed");
            return;
        }
        round_trip(&lab);
        let d = lab.path("a");
        untrack(&d, "*.bin", ".gitattributes").unwrap();
        assert_eq!(state(&d).patterns, []);
    }

    #[test]
    fn downloads_report_progress() {
        let lab = Lab::fake("progress");
        let (_, url) = lab.shared();
        let a = lab.path("a");
        ops::clone(&url, &a).unwrap();
        set_up(&a).unwrap();
        let seen: std::sync::Arc<Mutex<Vec<String>>> = Default::default();
        let into = seen.clone();
        progress::tracked("lfs-progress", move |p| into.lock().unwrap().push(p.phase), || download(&a)).unwrap();
        assert!(seen.lock().unwrap().iter().any(|p| p == "Downloading LFS objects"), "{seen:?}");

        // Cancelled, nothing is written: what had been downloaded stays for the next time.
        let b = lab.path("b");
        ops::clone(&url, &b).unwrap();
        set_up(&b).unwrap();
        let out = progress::tracked("lfs-cancel", |_| {}, || {
            assert!(progress::cancel("lfs-cancel"));
            download(&b)
        });
        assert_eq!(out.unwrap_err(), progress::CANCELLED);
        assert_eq!(state(&b).pending, 1);

        // A file that the server doesn't have.
        fs::remove_dir_all(lab.base.join("remote.git/lfs")).unwrap();
        assert!(download(&b).is_err());
        assert_eq!((state(&b).pending, changes(&b)), (1, vec![]));
        git(&b, &["remote", "remove", "origin"]).unwrap();
        assert_eq!(download(&b).unwrap_err(), "noRemotes");
    }

    #[test]
    fn without_the_filter_nothing_is_stored_as_it_is() {
        let lab = Lab::fake("not-set-up");
        let d = lab.repo();
        write(&d, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
        write(&d, ODD, "one\n");
        write(&d, "a.txt", "text\n");
        assert_eq!(state(&d).setup, Some(Setup::NotSetUp));
        for error in [ops::stage_all(&d), ops::stage(&d, &[ODD.into()])] {
            assert_eq!(error.unwrap_err(), NOT_SET_UP);
        }
        assert!(working_status(&d).unwrap().staged.is_empty());
        ops::stage(&d, &["a.txt".into(), ".gitattributes".into()]).unwrap();
        lab.uninstall();
        assert_eq!(state(&d).setup, Some(Setup::Missing));
        assert_eq!(ops::stage_all(&d).unwrap_err(), MISSING);
        assert_eq!(set_up(&d).unwrap_err(), MISSING);
        assert_eq!(track(&d, &["*.x".into()], &[], &[]).unwrap_err(), MISSING);

        lab.program(include_str!("../tests/fake-git-lfs.sh"));
        let global = fs::read(lab.base.join("gitconfig")).unwrap();
        set_up(&d).unwrap();
        assert_eq!(fs::read(lab.base.join("gitconfig")).unwrap(), global);
        assert_eq!(state(&d).setup, Some(Setup::Ready));
        save(&d);
        assert!(pointer(&stored(&d, ODD)).is_some());
        fs::remove_file(Path::new(&d).join(".git/hooks/pre-push")).unwrap();
        assert_eq!(state(&d).setup, Some(Setup::NoHook));
        // Somebody else's hook stays.
        write(&d, ".git/hooks/pre-push", "#!/bin/sh\necho mine\n");
        assert_eq!(set_up(&d).unwrap(), ["pre-push"]);
        assert_eq!(read(&d, ".git/hooks/pre-push"), "#!/bin/sh\necho mine\n");
    }

    /// As Husky or lefthook leave them: git-lfs stops at the first one, with the filters set.
    #[test]
    fn hooks_of_its_own_do_not_stop_it() {
        let lab = Lab::fake("own-hooks");
        let d = lab.repo();
        let hook = Path::new(&d).join(".git/hooks/post-checkout");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, "#!/bin/sh\necho mine\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let left = track(&d, &["*.bin".into()], &[], &[]).unwrap();
        assert_eq!(left, ["post-checkout", "post-commit", "post-merge"]);
        assert_eq!((state(&d).setup, read(&d, ".git/hooks/post-checkout").as_str()), (Some(Setup::Ready), "#!/bin/sh\necho mine\n"));
        write(&d, ODD, "one\n");
        save(&d);
        assert!(pointer(&stored(&d, ODD)).is_some());
        // Once set up, nothing more to say.
        assert_eq!(track(&d, &["*.psd".into()], &[], &[]).unwrap(), Vec::<String>::new());
    }

    /// With the date it would have after a while: git reads again the files as new as its
    /// index, whether they have changed or not.
    fn age(d: &str, file: &str) {
        let open = fs::File::options().write(true).open(Path::new(d).join(file)).unwrap();
        open.set_modified(SystemTime::now() - std::time::Duration::from_secs(60)).unwrap();
        git(d, &["update-index", "--refresh"]).unwrap();
    }

    /// As the commands do it.
    fn go(d: &str, action: undo::Action, work: impl FnOnce() -> Result<()>) -> Result<Follow> {
        following(d, || undo::recorded(d, action, work))
    }

    fn checkout(d: &str, to: &str) -> Result<Follow> {
        go(d, undo::Action::Checkout { to: to.into() }, || ops::checkout(d, to, false))
    }

    fn is_pointer(d: &str, file: &str) -> bool {
        pointer(read(d, file).as_bytes()).is_some()
    }

    /// A clone with the content of main ("one"). In "other", one commit more changes it
    /// ("other") and a.txt, and neither this computer nor the server has that content.
    fn offline(lab: &Lab) -> (String, String) {
        let (d, url) = lab.shared();
        git(&d, &["switch", "-q", "-c", "other"]).unwrap();
        write(&d, "a.txt", "other\n");
        write(&d, ODD, "other\n");
        let other = save(&d);
        ops::push(&d, false).unwrap();
        let a = lab.path("a");
        ops::clone(&url, &a).unwrap();
        set_up(&a).unwrap();
        download(&a).unwrap();
        git(&a, &["branch", "-q", "other", "origin/other"]).unwrap();
        fs::remove_dir_all(lab.base.join("remote.git/lfs")).unwrap();
        (a, other)
    }

    #[test]
    fn moving_never_waits_for_a_download() {
        use undo::Action;
        let lab = Lab::fake("offline");
        let (d, other) = offline(&lab);
        let first = git(&d, &["rev-parse", "main"]).unwrap();
        let left = Some(Left { files: 1, download: true });
        type Work<'a> = Box<dyn FnOnce() -> Result<()> + 'a>;
        let moves: Vec<(&str, Action, Work)> = vec![
            ("checkout", Action::Checkout { to: "other".into() }, Box::new(|| ops::checkout(&d, "other", false))),
            ("commit", Action::Checkout { to: other.clone() }, Box::new(|| ops::checkout_commit(&d, &other))),
            ("branch", Action::CreateBranch { name: "new".into(), switched: true }, Box::new(|| ops::create_branch(&d, "new", Some("other"), true))),
            ("merge", Action::Merge { target: "other".into() }, Box::new(|| ops::merge(&d, "other", false).map(drop))),
            ("merge commit", Action::Merge { target: "other".into() }, Box::new(|| ops::merge(&d, "other", true).map(drop))),
            ("rebase", Action::Rebase { onto: "other".into() }, Box::new(|| ops::rebase(&d, "other").map(drop))),
            ("cherry-pick", Action::CherryPick { sha: other.clone() }, Box::new(|| ops::cherry_pick(&d, &other).map(drop))),
            ("reset", Action::Reset { mode: "hard".into(), sha: other.clone() }, Box::new(|| ops::reset(&d, &other, "hard"))),
        ];
        for (what, action, work) in moves {
            let follow = go(&d, action, work).unwrap_or_else(|e| panic!("{what}: {e}"));
            assert_eq!(follow.lfs, left, "{what}");
            assert!(read(&d, "a.txt") == "other\n" && is_pointer(&d, ODD), "{what}");
            assert_eq!((changes(&d), state(&d).pending), (vec![], 1), "{what}");
            // What is here goes back to its place, without asking the server.
            let back = following(&d, || undo::undo(&d, undo::last(&d).unwrap().expect(what).id)).unwrap();
            assert_eq!((back.lfs, git(&d, &["rev-parse", "HEAD"]).unwrap()), (None, first.clone()), "{what}");
            assert_eq!((read(&d, ODD).as_str(), read(&d, "a.txt").as_str(), changes(&d)), ("one\n", "text\n", vec![]), "{what}");
        }

        // The download fails by itself, and nothing else does.
        checkout(&d, "other").unwrap();
        assert_eq!(download(&d).unwrap_err(), "lfsFailed");
        assert_eq!((git(&d, &["rev-parse", "HEAD"]).unwrap(), changes(&d)), (other.clone(), vec![]));
        go(&d, Action::Revert { sha: other.clone() }, || ops::revert(&d, &other).map(drop)).unwrap();
        assert_eq!(read(&d, ODD), "one\n");

        let w = crate::trees::create(&d, &lab.path("tree"), &crate::trees::Source::Commit { sha: other }).unwrap();
        assert_eq!(serde_json::to_value(&w).unwrap()["lfs"], serde_json::json!({ "files": 1, "download": true }));
        assert_eq!(read(&lab.path("tree"), "a.txt"), "other\n");
    }

    #[test]
    fn a_pull_without_its_files_keeps_local_changes() {
        let lab = Lab::fake("offline-pull");
        for mode in ["ff", "rebase", "merge"] {
            let (d, _) = offline(&lab);
            git(&d, &["branch", "-q", "--set-upstream-to=origin/other", "main"]).unwrap();
            write(&d, "a.txt", "text\n");
            write(&d, "mine.txt", "base\n");
            git(&d, &["add", "mine.txt"]).unwrap();
            write(&d, "mine.txt", "not committed\n");
            let follow = ops::pull(&d, mode).unwrap_or_else(|e| panic!("{mode}: {e}"));
            assert_eq!(follow.lfs, Some(Left { files: 1, download: true }), "{mode}");
            assert_eq!((read(&d, "a.txt").as_str(), read(&d, "mine.txt").as_str()), ("other\n", "not committed\n"), "{mode}");
            assert!(!Path::new(&d).join(".git/MERGE_AUTOSTASH").exists());
            undo_last(&d);
            assert_eq!((read(&d, ODD).as_str(), read(&d, "mine.txt").as_str()), ("one\n", "not committed\n"), "{mode}");
            for folder in ["repo", "remote.git", "a"] {
                fs::remove_dir_all(lab.base.join(folder)).unwrap();
            }
        }
    }

    #[test]
    fn a_failed_download_loses_no_discard_or_stash() {
        let lab = Lab::fake("offline-files");
        let (d, _) = offline(&lab);
        checkout(&d, "other").unwrap();
        write(&d, ODD, "mine\n");
        ops::stash_save(&d, None, false).unwrap();
        assert!(is_pointer(&d, ODD) && changes(&d).is_empty());
        ops::stash_action(&d, "pop", 0).unwrap();
        assert_eq!(read(&d, ODD), "mine\n");
        ops::discard(&d, &[ODD.into()]).unwrap();
        assert!(is_pointer(&d, ODD) && changes(&d).is_empty());
    }

    /// Without the program, git would stop halfway in any of these.
    #[test]
    fn nothing_is_left_halfway_when_it_is_missing() {
        let lab = Lab::fake("missing");
        let (d, url) = lab.shared();
        git(&d, &["switch", "-q", "-c", "other"]).unwrap();
        write(&d, "a.txt", "other\n");
        write(&d, ODD, "other\n");
        save(&d);
        write(&d, "a.txt", "only text\n");
        let text = save(&d);
        git(&d, &["switch", "-q", "main"]).unwrap();
        age(&d, ODD);
        // Its hooks would fail too.
        fs::remove_file(Path::new(&d).join(".git/hooks/pre-push")).unwrap();
        write(&d, ODD, "in a stash\n");
        ops::stash_save(&d, None, false).unwrap();
        age(&d, ODD);
        lab.uninstall();

        let follow = checkout(&d, "other").unwrap();
        assert_eq!(follow.lfs, Some(Left { files: 1, download: false }));
        assert!(read(&d, "a.txt") == "only text\n" && is_pointer(&d, ODD) && changes(&d).is_empty());
        let follow = checkout(&d, "main").unwrap();
        assert!(follow.lfs.is_none() && is_pointer(&d, ODD), "it was already a pointer");
        // Only about text, and to a commit where the file is another one.
        let pick = go(&d, undo::Action::CherryPick { sha: text.clone() }, || ops::cherry_pick(&d, &text).map(drop));
        assert_eq!(pick.unwrap_err(), "conflicts");
        following(&d, || ops::sequence(&d, "abort")).unwrap();
        write(&d, "b.txt", "b\n");
        save(&d);

        // Nobody would know that its content is elsewhere.
        assert_eq!(ops::stash_action(&d, "pop", 0).unwrap_err(), MISSING);
        assert_eq!(changes(&d), []);
        ops::stash_action(&d, "drop", 0).unwrap();

        write(&d, ODD, "changed\n");
        assert_eq!(ops::discard(&d, &[ODD.into()]).unwrap_err(), MISSING);
        assert_eq!(ops::restore_file(&d, &text, ODD).unwrap_err(), MISSING);
        assert_eq!(ops::stash_save(&d, None, false).unwrap_err(), MISSING);
        assert_eq!(read(&d, ODD), "changed\n");
        let reset = undo::Action::Reset { mode: "hard".into(), sha: "HEAD".into() };
        go(&d, reset, || ops::reset(&d, "HEAD", "hard")).unwrap();
        assert!(is_pointer(&d, ODD) && changes(&d).is_empty());
        following(&d, || undo::undo(&d, undo::last(&d).unwrap().unwrap().id)).unwrap();
        assert_eq!(read(&d, ODD), "changed\n");

        // Its hook stops a push that would leave the content behind.
        let hook = "#!/bin/sh\necho \"'git-lfs' was not found on your path.\" >&2\nexit 2\n";
        write(&d, ".git/hooks/pre-push", hook);
        fs::set_permissions(Path::new(&d).join(".git/hooks/pre-push"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(ops::push(&d, false).unwrap_err(), MISSING);

        // Set up for every repository: the clone is whole, with the pointers.
        git(&d, &["config", "--global", "filter.lfs.process", "git-lfs filter-process"]).unwrap();
        git(&d, &["config", "--global", "filter.lfs.required", "true"]).unwrap();
        let c = lab.path("clone");
        ops::clone(&url, &c).unwrap();
        let s = state(&c);
        assert_eq!((s.setup, s.pending, changes(&c)), (Some(Setup::Missing), 1, vec![]));
        assert_eq!(download(&c).unwrap_err(), MISSING);
    }

    #[test]
    fn a_hook_that_fails_afterwards_undoes_nothing() {
        let lab = Lab::fake("hook");
        let d = lab.tracking();
        git(&d, &["branch", "other"]).unwrap();
        write(&d, "a.txt", "changed\n");
        let second = save(&d);
        let hook = Path::new(&d).join(".git/hooks/post-checkout");
        fs::write(&hook, "#!/bin/sh\necho \"'git-lfs' was not found on your path.\" >&2\nexit 2\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let follow = checkout(&d, "other").unwrap();
        assert_eq!(follow.notes.iter().map(|n| n.code).collect::<Vec<_>>(), ["hookFailed"]);
        assert!(follow.notes[0].text().contains("was not found"));
        let follow = following(&d, || undo::undo(&d, undo::last(&d).unwrap().unwrap().id)).unwrap();
        assert_eq!((follow.notes.len(), ops::head_name(&d).as_str()), (1, "refs/heads/main"));
        for (action, work) in [
            (undo::Action::Checkout { to: second.clone() }, Box::new(|| ops::checkout_commit(&d, &second)) as Box<dyn FnOnce() -> Result<()>>),
            (undo::Action::CreateBranch { name: "new".into(), switched: true }, Box::new(|| ops::create_branch(&d, "new", None, true))),
        ] {
            assert_eq!(go(&d, action, work).unwrap().notes.len(), 1);
        }
        let made = crate::trees::create(&d, &lab.path("tree"), &crate::trees::Source::NewBranch { name: "side".into(), start: None }).unwrap();
        assert_eq!(serde_json::to_value(&made).unwrap()["notes"][0]["code"], "hookFailed");
        // These did fail.
        assert!(ops::checkout(&d, "nothing", false).is_err());
        assert!(ops::create_branch(&d, "new", None, true).is_err());
        write(&d, "a.txt", "mine\n");
        assert_eq!(checkout(&d, "other").unwrap_err(), "localChanges");
    }

    #[test]
    fn only_what_was_staged_goes_to_lfs() {
        let lab = Lab::fake("partly-staged");
        let d = lab.repo();
        write(&d, ".gitattributes", "*.txt text\n");
        write(&d, "data.csv", "a\n");
        save(&d);
        write(&d, ".gitattributes", "*.txt text\n*.mine text\n");
        write(&d, "data.csv", "a\nstaged\n");
        ops::stage(&d, &["data.csv".into()]).unwrap();
        write(&d, "data.csv", "a\nstaged\nnot staged\n");
        track(&d, &["*.csv".into()], &[], &["data.csv".into()]).unwrap();
        let pointer = pointer(&stored(&d, "data.csv")).unwrap();
        let repo = open(&d).unwrap();
        assert_eq!(fs::read_to_string(content(&repo, &pointer).unwrap()).unwrap(), "a\nstaged\n");
        assert_eq!(read(&d, "data.csv"), "a\nstaged\nnot staged\n");
        let rules = String::from_utf8(stored(&d, ".gitattributes")).unwrap();
        assert_eq!(rules, "*.txt text\n*.csv filter=lfs diff=lfs merge=lfs -text\n");
        assert!(read(&d, ".gitattributes").contains("*.mine"));
        let unstaged: Vec<_> = working_status(&d).unwrap().unstaged.into_iter().map(|e| e.path).collect();
        assert_eq!(unstaged, [".gitattributes", "data.csv"]);
    }

    #[test]
    fn finds_the_filter_wherever_it_is_said() {
        let lab = Lab::fake("rules");
        for (name, rules) in [("macro", "[attr]big filter=lfs -text\n*.bin big\n"), ("own", "")] {
            let d = lab.path(name);
            ops::init(&d).unwrap();
            write(&d, ".gitattributes", rules);
            if rules.is_empty() {
                fs::write(lab.base.join("attributes"), "*.bin filter=lfs\n").unwrap();
                git(&d, &["config", "core.attributesFile", &lab.path("attributes")]).unwrap();
            }
            assert_eq!(state(&d).setup.is_some(), !rules.is_empty(), "{name}: nothing in it yet");
            write(&d, ODD, "one\n");
            assert_eq!(ops::stage_all(&d).unwrap_err(), NOT_SET_UP, "{name}");
            assert!(working_status(&d).unwrap().staged.is_empty());
            set_up(&d).unwrap();
            save(&d);
            assert!(pointer(&stored(&d, ODD)).is_some());
            assert_eq!(state(&d).setup, Some(Setup::Ready), "{name}");
        }
    }

    #[test]
    fn nothing_outside_the_repository_is_read() {
        use std::os::unix::fs::symlink;
        let lab = Lab::fake("links");
        let d = lab.repo();
        let rules = Path::new(&d).join(".gitattributes");
        let outside = lab.base.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join(".gitattributes"), "*.secret filter=lfs\n").unwrap();
        symlink(outside.join(".gitattributes"), &rules).unwrap();
        assert_eq!(state(&d).patterns, []);
        assert_eq!(track(&d, &["*.psd".into()], &[], &[]).unwrap_err(), "lfsBadAttributes");
        assert_eq!(fs::read_to_string(outside.join(".gitattributes")).unwrap(), "*.secret filter=lfs\n");
        // A file that never ends, and one that nobody writes to.
        fs::remove_file(&rules).unwrap();
        symlink("/dev/zero", &rules).unwrap();
        assert_eq!(state(&d).patterns, []);
        fs::remove_file(&rules).unwrap();
        assert!(Command::new("mkfifo").arg(&rules).status().unwrap().success());
        assert_eq!(state(&d).patterns, []);
        fs::remove_file(&rules).unwrap();
        fs::write(&rules, format!("*.psd filter=lfs\n{}", "#".repeat(MAX_RULES as usize))).unwrap();
        assert_eq!(state(&d).patterns, []);
        fs::remove_file(&rules).unwrap();

        // A folder of the repository that is now a link to another one.
        fs::create_dir(Path::new(&d).join("sub")).unwrap();
        write(&d, "sub/.gitattributes", "*.bin filter=lfs\n");
        ops::stage_all(&d).unwrap();
        fs::remove_dir_all(Path::new(&d).join("sub")).unwrap();
        symlink(&outside, Path::new(&d).join("sub")).unwrap();
        assert_eq!(state(&d).patterns, []);
        assert_eq!(untrack(&d, "*.secret", "sub/.gitattributes").unwrap_err(), "lfsPatternStays");
        assert!(open_inside(Path::new(&d), "../outside/.gitattributes").is_none());
    }

    #[test]
    fn a_program_out_of_the_path_is_found() {
        let lab = Lab::fake("own-program");
        let d = lab.tracking();
        // The fake, at any rate: what matters is where it is.
        lab.program(include_str!("../tests/fake-git-lfs.sh"));
        let program = lab.base.join("my programs");
        fs::create_dir(&program).unwrap();
        fs::copy(lab.base.join("bin/git-lfs"), program.join("git-lfs")).unwrap();
        fs::remove_file(lab.base.join("bin/git-lfs")).unwrap();
        if git(&d, &["lfs", "version"]).is_ok() {
            return; // This computer has the real one.
        }
        assert_eq!(state(&d).setup, Some(Setup::Missing));
        for name in ["clean", "smudge"] {
            git(&d, &["config", &format!("filter.lfs.{name}"), &format!("'{}' {name} -- %f", program.join("git-lfs").display())]).unwrap();
        }
        assert_eq!(state(&d).setup, Some(Setup::Ready));
        write(&d, ODD, "two\n");
        save(&d);
        assert!(pointer(&stored(&d, ODD)).is_some());
        checkout(&d, "main").unwrap();
        fs::create_dir(Path::new(&d).join("sub")).unwrap();
        write(&d, "sub/.gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
        save(&d);
        untrack(&d, "*.bin", "sub/.gitattributes").unwrap();
        assert_eq!(state(&d).patterns, [Pattern { pattern: "*.bin".into(), file: ".gitattributes".into() }]);
    }

    #[test]
    fn hooks_of_other_programs_are_understood() {
        let lab = Lab::fake("hooks");
        let d = lab.tracking();
        let hook = |text: &str| write(&d, ".git/hooks/pre-push", text);
        hook("#!/bin/sh\nnpm test\n");
        assert_eq!(state(&d).setup, Some(Setup::NoHook));
        hook("#!/bin/sh\nexec lefthook run pre-push\n");
        assert_eq!(state(&d).setup, Some(Setup::Ready));
        fs::create_dir_all(Path::new(&d).join(".husky/_")).unwrap();
        git(&d, &["config", "core.hooksPath", ".husky/_"]).unwrap();
        write(&d, ".husky/_/pre-push", "#!/usr/bin/env sh\n. \"$(dirname \"$0\")/h\"\n");
        write(&d, ".husky/pre-push", "npm test\n");
        assert_eq!(state(&d).setup, Some(Setup::NoHook));
        write(&d, ".husky/pre-push", "npm test\ngit lfs pre-push \"$@\"\n");
        assert_eq!(state(&d).setup, Some(Setup::Ready));
    }

    #[test]
    fn a_download_leaves_deleted_files_deleted() {
        let lab = Lab::fake("deleted");
        let (d, url) = lab.shared();
        write(&d, "second.bin", "second\n");
        save(&d);
        ops::push(&d, false).unwrap();
        let a = lab.path("a");
        ops::clone(&url, &a).unwrap();
        set_up(&a).unwrap();
        fs::remove_file(Path::new(&a).join(ODD)).unwrap();
        download(&a).unwrap();
        assert_eq!(read(&a, "second.bin"), "second\n");
        assert_eq!(changes(&a), [(ODD.to_string(), "deleted")]);
    }

    #[test]
    fn shows_the_file_and_not_its_pointer() {
        let lab = Lab::fake("diff");
        let d = lab.tracking();
        write(&d, ODD, "one\ntwo\n");
        let diff = view(&d, DiffSource::Unstaged, ODD, None);
        assert_eq!(lines(&diff), [" one", "+two"]);
        assert_eq!((diff.additions, diff.deletions, diff.filtered), (1, 0, true));
        assert_eq!(diff.lfs, Some(Versions { old: in_lfs(4, true), new: in_lfs(8, true) }));
        ops::stage_all(&d).unwrap();
        assert_eq!(lines(&view(&d, DiffSource::Staged, ODD, None)), [" one", "+two"]);
        let id = ops::commit(&d, "two", false).unwrap();
        assert_eq!(lines(&view(&d, DiffSource::Commit, ODD, Some(&id))), [" one", "+two"]);
        let sides = file_sides(&d, DiffSource::Commit, ODD, Some(&id), None).unwrap();
        assert_eq!((sides.old.as_deref(), sides.new.as_deref()), (Some("one\n"), Some("one\ntwo\n")));
        let files = crate::git::commit_detail(&d, &id).unwrap().files;
        assert_eq!(files.iter().map(|f| (f.lfs, f.additions, f.deletions)).collect::<Vec<_>>(), [(true, 0, 0)]);
        assert_eq!(crate::history::blame(&d, ODD).err().unwrap(), "lfsNoLines");

        write(&d, "new.bin", b"\0\x01binary");
        write(&d, "plain.txt", "x\n");
        let diff = view(&d, DiffSource::Unstaged, "new.bin", None);
        assert_eq!((diff.binary, diff.lfs), (true, Some(Versions { old: None, new: in_lfs(8, true) })));
        assert_eq!(view(&d, DiffSource::Unstaged, "plain.txt", None).lfs, None);
        fs::remove_file(Path::new(&d).join(ODD)).unwrap();
        assert_eq!(view(&d, DiffSource::Unstaged, ODD, None).lfs, Some(Versions { old: in_lfs(8, true), new: None }));

        // In another folder, as `lfs.storage` can say; a worktree shares it.
        fs::rename(Path::new(&d).join(".git/lfs"), lab.base.join("store")).unwrap();
        assert_eq!(view(&d, DiffSource::Commit, ODD, Some(&id)).lfs, Some(Versions { old: in_lfs(4, false), new: in_lfs(8, false) }));
        assert!(view(&d, DiffSource::Commit, ODD, Some(&id)).hunks.is_empty());
        git(&d, &["config", "lfs.storage", &lab.path("store")]).unwrap();
        let w = lab.path("worktree");
        git(&d, &["branch", "side"]).unwrap();
        git(&d, &["worktree", "add", "-q", &w, "side"]).unwrap();
        for dir in [&d, &w] {
            assert_eq!(lines(&view(dir, DiffSource::Commit, ODD, Some(&id))), [" one", "+two"]);
        }
        assert_eq!(state(&w).setup, Some(Setup::Ready));
    }

    #[test]
    fn images_in_lfs_are_seen() {
        let lab = Lab::fake("images");
        let d = lab.repo();
        let png = |body: &str| [b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR", body.as_bytes()].concat();
        track(&d, &["*.png".into()], &[], &[]).unwrap();
        write(&d, "logo.png", png("one"));
        save(&d);
        write(&d, "logo.png", png("three"));
        let id = save(&d);
        let sides = || images::sides(&d, DiffSource::Commit, "logo.png", Some(&id), None).unwrap();
        let seen = |v: Option<images::ImageVersion>| v.map(|v| (v.mime, v.size, v.missing)).unwrap();
        assert_eq!((seen(sides().old), seen(sides().new)), ((Some("image/png"), 19, false), (Some("image/png"), 21, false)));
        fs::remove_dir_all(Path::new(&d).join(".git/lfs")).unwrap();
        assert_eq!(seen(sides().new), (None, 21, true));
    }

    #[test]
    fn a_new_date_is_not_a_change() {
        let lab = Lab::fake("date");
        let d = lab.tracking();
        let file = fs::File::options().write(true).open(Path::new(&d).join(ODD)).unwrap();
        file.set_modified(SystemTime::now() + std::time::Duration::from_secs(60)).unwrap();
        assert_eq!(changes(&d), []);
        // Nor after staging it.
        write(&d, "staged.bin", "staged\n");
        ops::stage(&d, &["staged.bin".into()]).unwrap();
        let staged = fs::File::options().write(true).open(Path::new(&d).join("staged.bin")).unwrap();
        staged.set_modified(SystemTime::now() + std::time::Duration::from_secs(60)).unwrap();
        assert_eq!(changes(&d), [("staged.bin".to_string(), "added")]);
        assert_eq!(crate::git::repo_info(&d).unwrap().changed_files, 1);
        ops::commit(&d, "staged", false).unwrap();
        assert_eq!(crate::git::repo_info(&d).unwrap().changed_files, 0);
        // As long as the one before, but another one.
        write(&d, ODD, "two\n");
        assert_eq!(changes(&d), [(ODD.to_string(), "modified")]);
        assert_eq!(status(&d, &[ODD.into(), "a.txt".into()]).unwrap().marked, [ODD]);
        write(&d, ODD, "one\n");
        fs::set_permissions(Path::new(&d).join(ODD), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(changes(&d).len(), 1, "its permissions did change");
    }

    #[test]
    fn discards_resets_and_stashes_come_back_whole() {
        let lab = Lab::fake("undo");
        let d = lab.tracking();
        let first = git(&d, &["rev-parse", "HEAD"]).unwrap();
        write(&d, ODD, "changed\n");
        let files = vec![ODD.to_string()];
        undo::recorded(&d, undo::Action::Discard { files: files.clone() }, || ops::discard(&d, &files)).unwrap();
        assert_eq!((read(&d, ODD).as_str(), changes(&d)), ("one\n", vec![]));
        undo_last(&d);
        assert_eq!(read(&d, ODD), "changed\n");

        write(&d, "new.bin", "new\n");
        ops::stash_save(&d, None, true).unwrap();
        assert_eq!((read(&d, ODD).as_str(), changes(&d)), ("one\n", vec![]));
        let stash = git(&d, &["rev-parse", "stash@{0}"]).unwrap();
        assert!(in_delta_of(&d, &stash));
        ops::stash_action(&d, "pop", 0).unwrap();
        assert_eq!((read(&d, ODD).as_str(), read(&d, "new.bin").as_str()), ("changed\n", "new\n"));

        let second = save(&d);
        let reset = undo::Action::Reset { mode: "hard".into(), sha: first.clone() };
        undo::recorded(&d, reset, || ops::reset(&d, &first, "hard")).unwrap();
        assert_eq!(read(&d, ODD), "one\n");
        undo_last(&d);
        assert_eq!((git(&d, &["rev-parse", "HEAD"]).unwrap(), changes(&d)), (second, vec![]));
        assert_eq!((read(&d, ODD).as_str(), read(&d, "new.bin").as_str()), ("changed\n", "new\n"));
    }

    fn in_delta_of(d: &str, commit: &str) -> bool {
        crate::git::commit_detail(d, commit).unwrap().files.iter().any(|f| f.lfs)
    }

    #[test]
    fn lines_are_never_staged_apart() {
        let lab = Lab::fake("lines");
        let d = lab.tracking();
        write(&d, ODD, "one\ntwo\n");
        let diff = view(&d, DiffSource::Unstaged, ODD, None);
        let pick = || [ops::LinePick { hunk: 0, fingerprint: diff.hunks[0].fingerprint.clone(), lines: None }];
        for key in ["clean", "smudge", "required"] {
            assert_eq!(ops::apply_lines(&d, ODD, &pick(), ops::HunkAction::Stage, DiffOpts::default()).unwrap_err(), "fileFiltered");
            assert_eq!(ops::apply_lines(&d, ODD, &pick(), ops::HunkAction::Discard, DiffOpts::default()).unwrap_err(), "fileFiltered");
            git(&d, &["config", "--unset", &format!("filter.lfs.{key}")]).unwrap();
        }
        assert_eq!(read(&d, ODD), "one\ntwo\n");
    }

    #[test]
    fn a_conflict_keeps_one_whole_file() {
        let lab = Lab::fake("conflict");
        let d = lab.tracking();
        git(&d, &["switch", "-q", "-c", "other"]).unwrap();
        write(&d, ODD, "theirs, long\n");
        save(&d);
        git(&d, &["switch", "-q", "main"]).unwrap();
        write(&d, ODD, "ours\n");
        save(&d);
        for (side, text) in [("ours", "ours\n"), ("theirs", "theirs, long\n")] {
            assert_eq!(ops::merge(&d, "other", false).unwrap_err(), "conflicts");
            let diff = view(&d, DiffSource::Unstaged, ODD, None);
            assert!(diff.conflict && diff.hunks.is_empty());
            assert_eq!(diff.lfs, Some(Versions { old: in_lfs(5, true), new: in_lfs(13, true) }));
            assert_eq!(crate::conflicts::load(&d, ODD).unwrap_err(), "conflictBinary");
            // What git left there is two pointers and some marks.
            assert_eq!(ops::stage(&d, &[ODD.into()]).unwrap_err(), "lfsConflict");
            assert_eq!(ops::stage_all(&d).unwrap_err(), "lfsConflict");
            ops::resolve(&d, ODD, side).unwrap();
            assert_eq!(read(&d, ODD), text);
            assert_eq!(pointer(&stored(&d, ODD)).unwrap().size, text.len() as u64);
            ops::sequence(&d, "abort").unwrap();
            assert_eq!((read(&d, ODD).as_str(), changes(&d)), ("ours\n", vec![]));
        }
    }

    #[test]
    fn patterns_are_added_and_removed() {
        let lab = Lab::fake("patterns");
        let d = lab.repo();
        assert_eq!(state(&d).setup, None);
        write(&d, "big file [1]", "already here\n");
        write(&d, "old.psd", "already here\n");
        save(&d);
        for bad in ["", " ", "-x", "!*.psd", "a\nb", "#x"] {
            assert_eq!(track(&d, &[bad.into()], &[], &[]).unwrap_err(), "lfsBadPattern", "{bad:?}");
        }
        // It sets the repository up, if needed.
        track(&d, &["*.psd".into(), "my art/**".into()], &[], &[]).unwrap();
        let s = state(&d);
        // The real git-lfs writes several in no fixed order; for the filter it makes no difference.
        let mut patterns: Vec<&str> = s.patterns.iter().map(|p| p.pattern.as_str()).collect();
        patterns.sort();
        assert_eq!(patterns, ["*.psd", "my art/**"]);
        assert_eq!((s.setup, s.plain), (Some(Setup::Ready), vec!["old.psd".to_string()]));
        // Into LFS, the ones the history already had.
        track(&d, &[], &[], &["old.psd".into()]).unwrap();
        assert!(pointer(&stored(&d, "old.psd")).is_some());
        assert_eq!((state(&d).plain, read(&d, "old.psd").as_str()), (vec![], "already here\n"));

        untrack(&d, "my art/**", ".gitattributes").unwrap();
        assert_eq!(state(&d).patterns.len(), 1);
        write(&d, ".git/info/attributes", "*.iso filter=lfs\n");
        assert_eq!(untrack(&d, "*.iso", ".git/info/attributes").unwrap_err(), "lfsPatternStays");
    }

    #[test]
    fn warns_of_large_files_once_committed() {
        let lab = Lab::fake("large");
        let d = lab.repo();
        let big = |name: &str, size: u64| {
            let file = fs::File::create(Path::new(&d).join(name)).unwrap();
            file.set_len(size).unwrap();
        };
        let loose = |all: bool| if all { working_status(&d).unwrap().unstaged.into_iter().map(|e| e.path).collect() } else { vec![] };
        let found = |all| large_files(&d, &loose(all)).unwrap().files.into_iter().map(|f| (f.path, f.tracked, f.stored)).collect::<Vec<_>>();
        big("limit.psd", LARGE);
        big("big one.psd", LARGE + 1);
        assert_eq!(found(false), []);
        assert_eq!(found(true), [("big one.psd".to_string(), false, false)]);
        ops::stage_all(&d).unwrap();
        for all in [true, false] {
            assert_eq!(found(all), [("big one.psd".to_string(), false, true)]);
        }
        assert!(large_files(&d, &[]).unwrap().installed);
        // By its name, which isn't a pattern.
        track(&d, &[], &["big one.psd".into()], &["big one.psd".into()]).unwrap();
        assert_eq!(found(true), []);
        assert_eq!(pointer(&stored(&d, "big one.psd")).unwrap().size, LARGE + 1);
        assert!(pointer(&stored(&d, "limit.psd")).is_none());
        save(&d);

        // Staged in a terminal without the filter: small, but it doesn't belong there.
        write(&d, "big one.psd", "small\n");
        within(Mode { off: true, pointers: false }, || git(&d, &["add", "."])).unwrap();
        assert_eq!(found(false), [("big one.psd".to_string(), true, true)]);
        track(&d, &[], &[], &["big one.psd".into()]).unwrap();
        assert_eq!(found(false), []);
        assert_eq!(pointer(&stored(&d, "big one.psd")).unwrap().size, 6);
    }
}
