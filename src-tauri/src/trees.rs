//! Git worktrees: several folders on the same repository, each one on its own
//! branch. (The files of one of them are `worktree.rs`.)
//!
//! They are read from the git folder they share, where each one has another of its
//! own in `worktrees/`, so also the ones whose folder is gone show up. Writing is
//! always `git worktree`.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use git2::{FileMode, IndexEntryExtendedFlag, IndexEntryFlag, ObjectType, Oid, Repository, Sort, StatusOptions};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::history::{self, CommitBrief};
use crate::lfs;
use crate::ops::{self, git};
use crate::submodules::{self, Follow, State};
use crate::undo;
use crate::worktree;

const GONE: &str = "worktreeGone";
const MAX_COMMITS: usize = 100;
/// Reading what has changed in a worktree takes a thread; this many at a time.
const AT_ONCE: usize = 8;
/// How long to look for repositories in the folders that git ignores, which may be huge.
const SEARCH: Duration = Duration::from_secs(5);

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Tree {
    /// Its own git folder, which tells it apart from the rest: `RepoInfo::id`.
    pub id: String,
    pub path: String,
    /// The folder the others come from. It can't be moved or removed.
    pub main: bool,
    /// The one this list was asked from.
    pub current: bool,
    /// A repository without files of its own, which only has worktrees.
    pub bare: bool,
    /// The branch that is in use in it, also in the middle of a rebase or a bisect. None if HEAD is detached.
    pub branch: Option<String>,
    pub head: Option<String>,
    /// Why it is locked; empty if nobody said.
    pub locked: Option<String>,
    /// Its folder isn't there any more.
    pub missing: bool,
    /// Files with uncommitted changes. None if they weren't read: in the current one, whoever asks knows already.
    pub changes: Option<usize>,
    /// As in `WorkingStatus`.
    pub state: &'static str,
}

/// How git writes a path: with "/" also on Windows, and without the "\\?\" that Rust adds there.
pub fn plain(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    if !cfg!(windows) {
        return text;
    }
    let text = match text.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!("//{share}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_string(),
    };
    text.replace('\\', "/")
}

/// The whole path of a folder, the same for all the ways to get to it.
fn real(path: &Path) -> PathBuf {
    fs::canonicalize(path).map_or_else(|_| path.to_path_buf(), |real| plain(&real).into())
}

/// Without "..", for a path that may not exist.
fn joined(folder: &Path, relative: &Path) -> PathBuf {
    let mut out = folder.to_path_buf();
    for part in relative.components() {
        match part {
            Component::ParentDir => drop(out.pop()),
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// What tells a worktree apart, and what it has in common with the others.
pub struct Place {
    pub id: String,
    pub common: String,
    /// The name of the repository, if this is one of its linked worktrees.
    pub worktree_of: Option<String>,
}

pub fn place(repo: &Repository) -> Place {
    let common = real(repo.commondir());
    Place { id: plain(&real(repo.path())), worktree_of: repo.is_worktree().then(|| repository_name(&common)), common: plain(&common) }
}

/// "app" for "app/.git", "app.git" and "app/.bare".
fn repository_name(common: &Path) -> String {
    let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let own = name(common);
    if own.starts_with('.') {
        return common.parent().map(name).unwrap_or(own);
    }
    own.strip_suffix(".git").map(str::to_string).unwrap_or(own)
}

fn line_of(file: PathBuf) -> Option<String> {
    Some(String::from_utf8_lossy(&fs::read(file).ok()?).trim_end_matches(['\r', '\n']).to_string())
}

/// What its git folder says about a worktree: its branch, its commit and if it is locked.
fn read(common: &Repository, git_dir: &Path, path: String) -> Tree {
    let mut tree = Tree { id: plain(git_dir), path, state: "clean", ..Default::default() };
    let head = line_of(git_dir.join("HEAD")).unwrap_or_default();
    if let Some(name) = head.strip_prefix("ref:").map(str::trim) {
        tree.branch = name.strip_prefix("refs/heads/").map(str::to_string);
        tree.head = common.refname_to_id(name).ok().map(|id| id.to_string());
    } else {
        tree.head = Oid::from_str(&head).ok().map(|id| id.to_string());
        // Its HEAD is detached meanwhile, but git keeps the branch for it.
        let rebasing = ["rebase-merge", "rebase-apply"].iter().find_map(|f| line_of(git_dir.join(f).join("head-name")));
        let bisecting = || line_of(git_dir.join("BISECT_START")).filter(|b| common.find_reference(&format!("refs/heads/{b}")).is_ok());
        tree.branch = rebasing.and_then(|name| name.strip_prefix("refs/heads/").map(str::to_string)).or_else(bisecting);
    }
    tree.locked = line_of(git_dir.join("locked")).map(|reason| reason.trim().to_string());
    tree
}

impl Tree {
    /// Whether something would break without it: it is there, or it is locked because it will be.
    fn counts(&self) -> bool {
        !self.missing || self.locked.is_some()
    }
}

/// Every worktree, the main one first and the rest by folder, without looking at their files.
fn read_all(repo: &Repository) -> Result<Vec<Tree>> {
    let shared = real(repo.commondir());
    let common = Repository::open(&shared)?;
    let own = plain(&real(repo.path()));

    // Seen from itself, with the path it was opened with.
    let workdir = if repo.is_worktree() { common.workdir() } else { repo.workdir() };
    let mut main = read(&common, &shared, plain(workdir.unwrap_or(&shared)).trim_end_matches('/').to_string());
    (main.main, main.bare) = (true, workdir.is_none());
    main.missing = workdir.is_some_and(|w| !w.exists());

    let mut linked = Vec::new();
    for name in common.worktrees()?.iter().filter_map(|n| n.ok().flatten()) {
        let git_dir = shared.join("worktrees").join(name);
        let Some(file) = line_of(git_dir.join("gitdir")).map(PathBuf::from) else { continue };
        let file = if file.is_relative() { joined(&git_dir, &file) } else { file };
        let mut tree = read(&common, &git_dir, plain(file.parent().unwrap_or(&file)));
        tree.missing = !file.exists();
        linked.push(tree);
    }
    linked.sort_by(|a, b| a.path.cmp(&b.path));

    let mut all = vec![main];
    all.extend(linked);
    for tree in &mut all {
        tree.current = tree.id == own;
    }
    Ok(all)
}

/// Every worktree, with what is going on in the others.
pub fn list(dir: &str) -> Result<Vec<Tree>> {
    let mut all = read_all(&worktree::open(dir)?)?;
    let mut others: Vec<&mut Tree> = all.iter_mut().filter(|t| !t.current && !t.bare && !t.missing).collect();
    for some in others.chunks_mut(AT_ONCE) {
        std::thread::scope(|s| {
            for tree in some {
                s.spawn(|| {
                    if let Ok(status) = worktree::working_status(&tree.path) {
                        tree.changes = Some(changed_files(&status).len());
                        tree.state = status.state;
                    }
                });
            }
        });
    }
    Ok(all)
}

/// For `refs_state`: where every worktree is, and whether it is there and locked.
pub fn fingerprint(repo: &Repository) -> Vec<String> {
    let all = read_all(repo).unwrap_or_default();
    all.iter().map(|t| format!("worktree {} {} {:?} {:?} {:?} {}", t.id, t.path, t.branch, t.head, t.locked, t.missing)).collect()
}

/// The branches in use in the other worktrees, and where.
pub fn in_use_elsewhere(repo: &Repository) -> HashMap<String, String> {
    let others = read_all(repo).unwrap_or_default().into_iter().filter(|t| !t.current && !t.bare);
    others.filter_map(|t| Some((t.branch?, t.path))).collect()
}

/// Git refuses to touch a branch that is in use in another worktree: which one, and where.
pub fn in_use(message: &str) -> Option<Error> {
    // "'main' is already used by worktree at '/code/app'", and "checked out at" before git 2.41.
    message.lines().find_map(|line| {
        let (before, path) = ["used by worktree at '", "checked out at '"].iter().find_map(|t| line.split_once(t))?;
        let path = &path[..path.rfind('\'')?];
        let branch = &before[before.find('\'')? + 1..before.rfind('\'')?];
        // Not to offer opening one that isn't there.
        let code = if Path::new(path).exists() { "branchInUse" } else { "branchInUseGone" };
        Some(Error::new(code).with("branch", branch.strip_prefix("refs/heads/").unwrap_or(branch)).with("path", path))
    })
}

fn changed_files(status: &worktree::WorkingStatus) -> BTreeSet<&str> {
    [&status.staged, &status.unstaged, &status.conflicted].into_iter().flatten().map(|e| e.path.as_str()).collect()
}

// --- Creating ------------------------------------------------------------------

/// What a new worktree starts on.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    /// As `ops::checkout`: a remote one gets its local branch.
    Branch { name: String, remote: bool },
    /// Without `start`, from the commit of this worktree.
    NewBranch { name: String, start: Option<String> },
    Commit { sha: String },
}

#[derive(Serialize)]
pub struct Created {
    pub path: String,
    /// With the submodules, which a new worktree doesn't have yet.
    #[serde(flatten)]
    pub follow: Follow,
}

/// A folder that git can fill: one that doesn't exist, or an empty one if `empty` will do.
fn check_free(folder: &str, empty: bool) -> Result<()> {
    if !Path::new(folder).is_absolute() {
        return Err("badDestination".into());
    }
    let free = match fs::symlink_metadata(folder) {
        Err(_) => true,
        Ok(_) => empty && fs::read_dir(folder).is_ok_and(|mut d| d.next().is_none()),
    };
    if free { Ok(()) } else { Err(Error::new("worktreeFolderInUse").with("path", folder)) }
}

pub fn create(dir: &str, folder: &str, source: &Source) -> Result<Created> {
    check_free(folder, true)?;
    let repo = worktree::open(dir)?;
    let exists = |name: &str| repo.find_reference(&format!("refs/heads/{name}")).is_ok();
    submodules::take_notes();
    let mut new_branch = None;
    let mut args = vec!["worktree", "add"];
    let start = match source {
        Source::Branch { name, remote } => {
            ops::check_ref_name(name)?;
            let local = if *remote { name.split_once('/').map_or(name.as_str(), |(_, n)| n) } else { name };
            if *remote && !exists(local) {
                args.extend(["--track", "-b", local]);
                new_branch = Some(local);
                name
            } else {
                local
            }
        }
        Source::NewBranch { name, start } => {
            ops::check_ref_name(name)?;
            if start.is_none() && repo.head().is_err() {
                return Err("worktreeNoCommits".into());
            }
            args.extend(["-b", name]);
            new_branch = Some(name).filter(|n| !exists(n)).map(String::as_str);
            let start = start.as_deref().unwrap_or("HEAD");
            if ops::follows_another(dir, name, start) {
                args.push("--no-track");
            }
            start
        }
        Source::Commit { sha } => {
            Oid::from_str(sha).map_err(|_| "badCommit")?;
            args.push("--detach");
            sha
        }
    };
    args.extend(["--", folder, start]);
    let made = || read_all(&repo).map(|all| all.into_iter().find(|t| real(Path::new(&t.path)) == real(Path::new(folder)) && !t.missing));
    if let Err(e) = lfs::moving(dir, || git(dir, &args)) {
        // It is there: what failed is a hook, which runs last.
        if made()?.is_none() {
            // Git creates the branch first.
            if let Some(name) = new_branch.filter(|n| exists(n)) {
                let _ = git(dir, &["branch", "-D", name]);
            }
            return Err(e);
        }
        ops::hook_failed(&e);
    }

    let tree = made()?.ok_or(GONE)?;
    // Another one with the same name may have left its history.
    undo::forget(&tree.id);
    let missing = submodules::list(&tree.path).unwrap_or_default().into_iter().filter(|s| s.state == State::Missing);
    let warnings = missing.map(|s| Error::new("submoduleMissing").with("path", s.path)).collect();
    let follow = Follow { warnings, notes: submodules::take_notes(), lfs: lfs::left(&tree.path, &HashSet::new()), ..Follow::default() };
    Ok(Created { path: tree.path, follow })
}

// --- Changing the ones there are -------------------------------------------------

/// The worktree at `folder`, as `list` writes it, and a folder to run git in that stays there.
fn find(dir: &str, folder: &str) -> Result<(Tree, String)> {
    let repo = worktree::open(dir)?;
    let all = read_all(&repo)?;
    let tree = all.iter().find(|t| t.path == folder).ok_or(GONE)?.clone();
    let stays = all.iter().filter(|t| !t.bare && !t.missing && t.id != tree.id).find(|t| t.main || t.current);
    let runs_in = stays.map_or_else(|| plain(&real(repo.commondir())), |t| t.path.clone());
    Ok((tree, runs_in))
}

/// Not the main one, nor one that is locked.
fn ensure_loose(tree: &Tree) -> Result<()> {
    if tree.main {
        return Err("worktreeMain".into());
    }
    if tree.locked.is_some() {
        return Err(Error::new("worktreeLocked").with("path", &tree.path));
    }
    Ok(())
}

pub fn lock(dir: &str, folder: &str, reason: &str) -> Result<()> {
    let mut args = vec!["worktree", "lock"];
    if !reason.trim().is_empty() {
        args.extend(["--reason", reason.trim()]);
    }
    args.extend(["--", folder]);
    git(dir, &args).map(drop)
}

pub fn unlock(dir: &str, folder: &str) -> Result<()> {
    git(dir, &["worktree", "unlock", "--", folder]).map(drop)
}

/// Take a worktree to another folder, which must not exist. Returns its path.
pub fn relocate(dir: &str, folder: &str, to: &str) -> Result<String> {
    let (tree, runs_in) = find(dir, folder)?;
    ensure_loose(&tree)?;
    let repo = worktree::open(dir)?;
    ensure_alone(&repo, &tree, &read_all(&repo)?)?;
    // Into an empty folder, git would put it inside.
    check_free(to, false)?;
    if let Some(parent) = Path::new(to).parent() {
        fs::create_dir_all(parent)?;
    }
    git(&runs_in, &["worktree", "move", "--", folder, to])?;
    let moved = read_all(&worktree::open(&runs_in)?)?.into_iter().find(|t| t.id == tree.id);
    Ok(moved.ok_or(GONE)?.path)
}

/// What `git worktree prune` would forget, by the name of their git folders.
fn prunable(dir: &str) -> Result<BTreeSet<String>> {
    let out = ops::git_command(dir).args(["worktree", "prune", "--dry-run", "--verbose"]).output().map_err(ops::no_git)?;
    if !out.status.success() {
        return ops::finish(out).map(|_| BTreeSet::new());
    }
    // "Removing worktrees/app-x: gitdir file points to non-existent location", in one output or the other.
    let text = [out.stdout, out.stderr].map(|b| String::from_utf8_lossy(&b).into_owned()).join("\n");
    Ok(text.lines().filter_map(|l| Some(l.strip_prefix("Removing worktrees/")?.split_once(": ")?.0.to_string())).collect())
}

/// Forget the worktrees at `folders`, whose folder is gone. `seen` is the fingerprint of
/// the `Loss` of all of them together. Git forgets every one it can't find, so if that is
/// any other by now, as with a disk that has just been unplugged, it does nothing.
pub fn prune(dir: &str, folders: &[String], seen: &str) -> Result<()> {
    if loss(dir, folders)?.fingerprint != seen {
        return Err("worktreeChanged".into());
    }
    let chosen: Vec<Tree> = read_all(&worktree::open(dir)?)?.into_iter().filter(|t| folders.contains(&t.path)).collect();
    let names: BTreeSet<String> = chosen.iter().filter_map(|t| Some(Path::new(&t.id).file_name()?.to_string_lossy().into_owned())).collect();
    if chosen.iter().any(|t| t.main || t.counts()) {
        return Err("worktreeChanged".into());
    }
    let going = prunable(dir)?;
    if !names.is_subset(&going) {
        return Err("worktreeChanged".into());
    }
    let repo = worktree::open(dir)?;
    let all = read_all(&repo)?;
    let shared = real(repo.commondir()).join("worktrees");
    for git_dir in going.difference(&names).map(|name| shared.join(name)) {
        if all.iter().any(|t| t.id == plain(&git_dir)) {
            return Err("worktreeChanged".into());
        }
        // What is left of one that is too broken for the list. It can go if it holds nothing.
        let rest = read(&repo, &git_dir, String::new());
        let others: Vec<&Tree> = all.iter().filter(|t| !folders.contains(&t.path)).collect();
        let (commits, past) = loose_commits(&repo, &[&rest], &others)?;
        let staged = staged_files(&repo, &rest, &mut Vec::new())?;
        if commits.total + past.total + staged.len() > 0 || has_autostash(&git_dir) || git_dir.join("modules").exists() {
            return Err(Error::new("worktreeLeftover").with("path", plain(&git_dir)));
        }
    }
    git(dir, &["worktree", "prune"])?;
    chosen.iter().for_each(|t| undo::forget(&t.id));
    Ok(())
}

// --- Other repositories inside ---------------------------------------------------

/// A path with its links resolved, as far as it exists.
fn settled(path: &Path) -> PathBuf {
    match (fs::canonicalize(path), path.parent(), path.file_name()) {
        (Err(_), Some(parent), Some(name)) => settled(parent).join(name),
        _ => real(path),
    }
}

/// Whether two paths are the same folder, also if they are written with other capitals.
fn same_folder(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (fs::metadata(a), fs::metadata(b)) {
            return (a.dev(), a.ino()) == (b.dev(), b.ino());
        }
        a == b
    }
    #[cfg(not(unix))]
    {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    }
}

fn is_inside(path: &Path, folder: &Path) -> bool {
    let (path, folder) = (settled(path), settled(folder));
    path.ancestors().any(|p| same_folder(p, &folder))
}

/// The repositories that git keeps in `modules` for the submodules of a worktree, also
/// for the ones that are no longer downloaded, and for the submodules inside them.
fn modules_in(git_dir: &Path) -> Result<Vec<(String, PathBuf)>> {
    fn look(folder: &Path, name: &str, out: &mut Vec<(String, PathBuf)>) -> Result<()> {
        if folder.join("HEAD").is_file() && folder.join("objects").is_dir() {
            out.push((name.to_string(), folder.to_path_buf()));
            return start(folder, &format!("{name}/"), out);
        }
        for entry in fs::read_dir(folder)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                look(&entry.path(), &format!("{name}/{}", entry.file_name().to_string_lossy()), out)?;
            }
        }
        Ok(())
    }
    fn start(git_dir: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) -> Result<()> {
        let modules = git_dir.join("modules");
        if !modules.exists() {
            return Ok(());
        }
        for entry in fs::read_dir(modules)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                look(&entry.path(), &format!("{prefix}{}", entry.file_name().to_string_lossy()), out)?;
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    start(git_dir, "", &mut out)?;
    out.sort();
    Ok(out)
}

/// Other worktrees in its folder would go with this one.
fn ensure_alone(repo: &Repository, tree: &Tree, all: &[Tree]) -> Result<()> {
    let folder = Path::new(&tree.path);
    let mut inside = Vec::new();
    if folder.exists() {
        inside.extend(all.iter().filter(|t| t.id != tree.id && t.counts() && is_inside(Path::new(&t.path), folder)).map(|t| t.path.clone()));
        if inside.is_empty() && is_inside(repo.commondir(), folder) {
            inside.push(plain(&real(repo.commondir())));
        }
    }
    if inside.is_empty() {
        return Ok(());
    }
    Err(Error::new("worktreeHoldsOthers").with("path", &tree.path).with("others", inside.join(", ")))
}

// --- Removing ------------------------------------------------------------------

/// What goes away with some worktrees and is nowhere else. What can't be read is an
/// error, never an empty list.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Loss {
    /// Files with uncommitted changes: new ones, ones that git was told not to look at
    /// and the ones inside submodules included.
    pub files: Vec<String>,
    /// Files that git ignores, and folders where it ignores everything, as "node_modules/".
    pub ignored: Vec<String>,
    /// Repositories inside the ignored folders, which go with everything in them.
    pub repositories: Vec<String>,
    /// Ignored folders too big to look for repositories in all of them.
    pub unsearched: Vec<String>,
    /// Commits of a detached HEAD that no branch, tag or other worktree has, newest first.
    pub commits: Commits,
    /// Commits that HEAD was on before, and that only its reflog remembers.
    pub past: Commits,
    /// Repositories inside it with commits that their remotes don't have.
    pub submodules: Vec<SubmoduleLoss>,
    /// What it was in the middle of, as in `WorkingStatus`.
    pub state: &'static str,
    /// Changes that git set aside when that started, and hasn't put back.
    pub autostash: bool,
    /// To remove only what the user has seen here: it changes with any of the above, the
    /// contents of the files included.
    pub fingerprint: String,
    /// Git refuses to remove it unless it is told twice.
    #[serde(skip)]
    force: bool,
}

#[derive(Serialize, Default)]
pub struct Commits {
    pub total: usize,
    /// The first ones.
    pub list: Vec<CommitBrief>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleLoss {
    pub path: String,
    /// Commits that no branch of its remotes has, as far as it is known here.
    pub commits: usize,
    pub autostash: bool,
}

/// What removing the worktrees at `folders`, all of them, would lose.
pub fn loss(dir: &str, folders: &[String]) -> Result<Loss> {
    let repo = worktree::open(dir)?;
    let all = read_all(&repo)?;
    let mut out = Loss { state: "clean", ..Default::default() };
    let mut seen = Vec::new();
    let mut gone = Vec::new();
    let until = Instant::now() + SEARCH;
    for folder in folders {
        let tree = all.iter().find(|t| t.path == *folder).ok_or(GONE)?;
        if tree.main {
            return Err("worktreeMain".into());
        }
        ensure_alone(&repo, tree, &all)?;
        seen.push(format!("{} {:?} {:?} {}", tree.id, tree.head, tree.branch, tree.missing));
        let git_dir = Path::new(&tree.id);
        let mut inner = modules_in(git_dir)?;
        out.force |= git_dir.join("modules").exists();
        if tree.missing {
            // The files are gone, but what was staged is still in the repository.
            out.files.extend(staged_files(&repo, tree, &mut seen)?);
        } else if !tree.bare {
            look(&worktree::open(folder)?, "", &mut out, &mut Search { until, inner: &mut inner, seen: &mut seen })?;
        }
        out.autostash |= has_autostash(git_dir);
        inner.sort_by(|a, b| (&a.1, &a.0).cmp(&(&b.1, &b.0)));
        inner.dedup_by(|a, b| a.1 == b.1);
        for (path, git_dir) in inner {
            // The worktrees of that repository depend on it, wherever they are.
            let others: Vec<String> = read_all(&Repository::open(plain(&git_dir))?)?.into_iter().filter(|t| !t.main && t.counts()).map(|t| t.path).collect();
            if !others.is_empty() {
                return Err(Error::new("worktreeHoldsOthers").with("path", &tree.path).with("others", others.join(", ")));
            }
            let commits = unpushed(&git_dir, &mut seen)?;
            let autostash = has_autostash(&git_dir);
            if commits > 0 || autostash {
                out.submodules.push(SubmoduleLoss { path, commits, autostash });
            }
        }
        gone.push(tree);
    }
    let held = |t: &Tree| !gone.iter().any(|g| g.id == t.id);
    (out.commits, out.past) = loose_commits(&repo, &gone, &all.iter().filter(|t| held(t)).collect::<Vec<_>>())?;

    seen.push(format!("{} {} {} {}", out.state, out.autostash, out.commits.total, out.past.total));
    seen.extend(out.files.iter().chain(&out.ignored).chain(&out.repositories).cloned());
    seen.extend(out.submodules.iter().map(|s| format!("{s:?}")));
    out.fingerprint = Oid::hash_object(ObjectType::Blob, seen.join("\0").as_bytes())?.to_string();
    out.force |= !out.files.is_empty() || out.state != "clean";
    Ok(out)
}

/// What `look` gathers besides the loss itself.
struct Search<'a> {
    until: Instant,
    /// The repositories that go, by what to call them and their git folder.
    inner: &'a mut Vec<(String, PathBuf)>,
    seen: &'a mut Vec<String>,
}

/// The files of a worktree or a submodule, and of the submodules in it.
fn look(repo: &Repository, prefix: &str, out: &mut Loss, search: &mut Search) -> Result<()> {
    let root = repo.workdir().ok_or("noWorkdir")?.to_path_buf();
    let dir = plain(&root);
    let status = worktree::working_status(&dir)?;
    if status.state != "clean" {
        search.seen.push(format!("{prefix} {}", status.state));
        if prefix.is_empty() {
            out.state = status.state;
        }
    }
    let mut files = BTreeSet::new();
    let index = repo.index()?;
    // Libgit2 takes the ones outside a sparse checkout for deleted.
    let sparse = |path: &str| index.get_path(Path::new(path), 0).is_some_and(|e| e.flags_extended & IndexEntryExtendedFlag::SKIP_WORKTREE.bits() != 0);
    let absent: BTreeSet<&str> = status.unstaged.iter().filter(|e| e.status == "deleted" && sparse(&e.path)).map(|e| e.path.as_str()).collect();
    for entry in [&status.staged, &status.unstaged, &status.conflicted].into_iter().flatten() {
        match &entry.submodule {
            // Its own files are listed one by one.
            Some(s) if !s.foreign && s.from == s.to => continue,
            Some(s) if s.foreign => {
                if let Ok(own) = Repository::open(root.join(&entry.path))
                    && is_inside(own.commondir(), &root)
                {
                    add_repository(format!("{prefix}{}", entry.path), own.commondir(), search.inner)?;
                }
            }
            _ => {}
        }
        if !absent.contains(entry.path.as_str()) || status.staged.iter().any(|s| s.path == entry.path) {
            files.insert(entry.path.clone());
        }
    }
    files.extend(hidden_changes(repo, &dir)?);
    let ignored = ignored_files(repo)?;
    for name in files.iter().chain(&ignored) {
        search.seen.push(name.clone());
        // Programs write in the ignored folders all the time: only the folder itself counts.
        if files.contains(name) || !name.ends_with('/') {
            stamp(&root.join(name), search.seen);
        }
    }
    for name in ignored.iter().filter(|name| name.ends_with('/')) {
        let mut found = Vec::new();
        if !find_repositories(&root.join(name), search.until, &mut found) {
            out.unsearched.push(format!("{prefix}{name}"));
        }
        found.sort();
        for folder in found {
            let name = format!("{prefix}{}", plain(folder.strip_prefix(&root).unwrap_or(&folder)));
            // If it can't be read, or its repository is somewhere else, it is enough to name it.
            if let Ok(own) = Repository::open(&folder)
                && is_inside(own.commondir(), &root)
            {
                add_repository(name.clone(), own.commondir(), search.inner)?;
            }
            out.repositories.push(name);
        }
    }
    search.seen.extend(index.iter().map(|e| format!("{} {:o} {} {}", e.id, e.mode, e.flags, String::from_utf8_lossy(&e.path))));
    search.seen.push(format!("{:?}", repo.head().ok().and_then(|h| h.target())));
    out.files.extend(files.into_iter().map(|f| format!("{prefix}{f}")));
    out.ignored.extend(ignored.into_iter().map(|f| format!("{prefix}{f}")));

    for sub in submodules::list(&dir)? {
        let folder = root.join(&sub.path);
        match Repository::open(&folder) {
            Ok(own) => {
                out.force = true;
                // An old one, with its repository in its own folder.
                if is_inside(own.path(), &root) {
                    add_repository(format!("{prefix}{}", sub.path), own.path(), search.inner)?;
                }
                look(&own, &format!("{prefix}{}/", sub.path), out, search)?;
            }
            // Not downloaded, but with something in its folder that git doesn't look at.
            Err(_) if folder.exists() && (!folder.is_dir() || fs::read_dir(&folder)?.next().is_some()) => {
                out.files.push(format!("{prefix}{}/", sub.path));
                stamp(&folder, search.seen);
            }
            Err(_) => {}
        }
    }
    Ok(())
}

/// The folders with a repository of their own inside `folder`. False if there was no time
/// to look everywhere, or something couldn't be read.
fn find_repositories(folder: &Path, until: Instant, out: &mut Vec<PathBuf>) -> bool {
    let mut complete = true;
    let mut pending = vec![folder.to_path_buf()];
    while let Some(folder) = pending.pop() {
        if Instant::now() > until {
            return false;
        }
        let Ok(entries) = fs::read_dir(&folder) else {
            complete = false;
            continue;
        };
        for entry in entries {
            let Some((entry, kind)) = entry.ok().and_then(|e| e.file_type().ok().map(|kind| (e, kind))) else {
                complete = false;
                continue;
            };
            if entry.file_name() == ".git" {
                out.push(folder.clone());
            } else if kind.is_dir() {
                pending.push(entry.path());
            }
        }
    }
    complete
}

/// What is staged in a worktree whose folder is gone.
fn staged_files(repo: &Repository, tree: &Tree, seen: &mut Vec<String>) -> Result<Vec<String>> {
    let file = Path::new(&tree.id).join("index");
    if !file.exists() {
        return Ok(Vec::new());
    }
    let index = git2::Index::open(&file)?;
    let commit = tree.head.as_deref().and_then(|h| Oid::from_str(h).ok()).and_then(|id| repo.find_commit(id).ok());
    let from = commit.map(|c| c.tree()).transpose()?;
    let diff = repo.diff_tree_to_index(from.as_ref(), Some(&index), None)?;
    let files: BTreeSet<String> = diff.deltas().flat_map(|d| worktree::delta_paths(&d)).collect();
    seen.extend(index.iter().map(|e| format!("{} {}", e.id, String::from_utf8_lossy(&e.path))));
    Ok(files.into_iter().collect())
}

/// A repository, and the ones it keeps for its own submodules.
fn add_repository(name: String, git_dir: &Path, out: &mut Vec<(String, PathBuf)>) -> Result<()> {
    let git_dir = real(git_dir);
    out.extend(modules_in(&git_dir)?.into_iter().map(|(sub, dir)| (format!("{name}/{sub}"), dir)));
    out.push((name, git_dir));
    Ok(())
}

/// Size and date of a file, or of everything in a folder.
fn stamp(path: &Path, seen: &mut Vec<String>) {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) => return seen.push(format!("{:?}", e.kind())),
    };
    seen.push(format!("{:?} {} {:?}", path.file_name(), meta.len(), meta.modified().ok()));
    if meta.is_dir() {
        match fs::read_dir(path) {
            Ok(entries) => {
                let mut inside: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
                inside.sort();
                inside.iter().for_each(|p| stamp(p, seen));
            }
            Err(e) => seen.push(format!("{:?}", e.kind())),
        }
    }
}

/// Files marked `assume-unchanged` or `skip-worktree` that aren't as in the index. Git
/// was told not to look at them, so it says nothing.
fn hidden_changes(repo: &Repository, dir: &str) -> Result<Vec<String>> {
    let root = Path::new(dir);
    let (mut out, mut ask) = (Vec::new(), Vec::new());
    for entry in repo.index()?.iter() {
        let hidden = entry.flags & IndexEntryFlag::VALID.bits() != 0 || entry.flags_extended & IndexEntryExtendedFlag::SKIP_WORKTREE.bits() != 0;
        if !hidden || entry.mode == u32::from(FileMode::Commit) {
            continue;
        }
        let path = String::from_utf8_lossy(&entry.path).into_owned();
        // Not there, as usual outside a sparse checkout: nothing to lose.
        let Ok(meta) = fs::symlink_metadata(root.join(&path)) else { continue };
        if !meta.is_file() || entry.mode == u32::from(FileMode::Link) {
            let same = meta.is_symlink()
                && entry.mode == u32::from(FileMode::Link)
                && fs::read_link(root.join(&path)).is_ok_and(|to| Oid::hash_object(ObjectType::Blob, plain(&to).as_bytes()).is_ok_and(|id| id == entry.id));
            if !same {
                out.push(path);
            }
        } else if path.contains(['\n', '\r', '"', '\u{fffd}']) {
            out.push(path); // The list for git has one per line.
        } else {
            ask.push((path, entry.id));
        }
    }
    if !ask.is_empty() {
        // Git itself, because it converts line endings and runs filters.
        let list: String = ask.iter().map(|(path, _)| format!("{path}\n")).collect();
        let ids = ops::git_stdin(dir, &["hash-object", "--stdin-paths"], list.as_bytes())?;
        let ids: Vec<&str> = ids.lines().collect();
        if ids.len() != ask.len() {
            return Err("gitFailed".into());
        }
        out.extend(ask.iter().zip(ids).filter(|((_, id), now)| id.to_string() != **now).map(|((path, _), _)| path.clone()));
    }
    Ok(out)
}

fn ignored_files(repo: &Repository) -> Result<Vec<String>> {
    let mut opts = StatusOptions::new();
    // Also the ones in a new folder, which are told apart only by looking inside.
    opts.include_ignored(true).include_untracked(true).recurse_untracked_dirs(true).recurse_ignored_dirs(false);
    let all = repo.statuses(Some(&mut opts))?;
    Ok(all.iter().filter(|e| e.status().is_ignored()).map(|e| String::from_utf8_lossy(e.path_bytes()).into_owned()).collect())
}

/// `--autostash` keeps the changes in no list until the rebase or merge ends.
fn has_autostash(git_dir: &Path) -> bool {
    ["rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH"].iter().any(|f| git_dir.join(f).exists())
}

/// The commits a reflog has been on, or the ones of all the reflogs in a folder.
fn reflog_commits(path: &Path, out: &mut BTreeSet<Oid>) -> Result<()> {
    if path.is_dir() {
        for entry in fs::read_dir(path)? {
            reflog_commits(&entry?.path(), out)?;
        }
    } else if path.exists() {
        // "<old> <new> Ada <ada@example.com> 1700000000 +0100\tcommit: …"
        for line in String::from_utf8_lossy(&fs::read(path)?).lines() {
            out.extend(line.split(' ').take(2).filter_map(|id| Oid::from_str(id).ok()).filter(|id| !id.is_zero()));
        }
    }
    Ok(())
}

/// The commits that refs of a worktree's own point at, such as the ones of a bisect.
fn own_refs(git_dir: &Path, out: &mut BTreeSet<Oid>) -> Result<()> {
    fn look(path: &Path, out: &mut BTreeSet<Oid>) -> Result<()> {
        if path.is_dir() {
            for entry in fs::read_dir(path)? {
                look(&entry?.path(), out)?;
            }
        } else {
            out.extend(line_of(path.to_path_buf()).and_then(|id| Oid::from_str(&id).ok()));
        }
        Ok(())
    }
    for name in ["refs", "ORIG_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "MERGE_HEAD"] {
        look(&git_dir.join(name), out)?;
    }
    Ok(())
}

/// The commits that only the `gone` worktrees hold: the ones of their detached HEADs, and
/// the ones that are just in what they remember.
fn loose_commits(repo: &Repository, gone: &[&Tree], others: &[&Tree]) -> Result<(Commits, Commits)> {
    let exists = |id: &Oid| repo.find_commit(*id).is_ok();
    let head = |t: &&Tree| t.head.as_deref().and_then(|h| Oid::from_str(h).ok());
    let heads: BTreeSet<Oid> = gone.iter().filter_map(head).filter(exists).collect();
    let kept: BTreeSet<Oid> = others.iter().filter_map(head).filter(exists).collect();
    let walk = |from: &BTreeSet<Oid>, hidden: &BTreeSet<Oid>| -> Result<Commits> {
        if from.is_empty() {
            return Ok(Commits::default());
        }
        let mut walk = repo.revwalk()?;
        walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME)?;
        from.iter().try_for_each(|id| walk.push(*id))?;
        hidden.iter().try_for_each(|id| walk.hide(*id))?;
        for glob in ["refs/heads", "refs/remotes", "refs/tags"] {
            walk.hide_glob(glob)?;
        }
        let ids = walk.collect::<std::result::Result<Vec<_>, _>>()?;
        let list = ids.iter().take(MAX_COMMITS).map(|id| Ok(history::brief(&repo.find_commit(*id)?))).collect::<Result<_>>()?;
        Ok(Commits { total: ids.len(), list })
    };
    let commits = walk(&heads, &kept)?;

    let mut past = BTreeSet::new();
    for tree in gone {
        reflog_commits(&Path::new(&tree.id).join("logs"), &mut past)?;
        own_refs(Path::new(&tree.id), &mut past)?;
    }
    // The reflogs of the branches, the stashes and the other worktrees stay.
    let mut remembered = BTreeSet::new();
    reflog_commits(&repo.commondir().join("logs").join("refs"), &mut remembered)?;
    for tree in others {
        reflog_commits(&Path::new(&tree.id).join("logs").join("HEAD"), &mut remembered)?;
    }
    remembered.extend(kept.iter().chain(&heads));
    past.retain(exists);
    remembered.retain(exists);
    Ok((commits, walk(&past, &remembered)?))
}

/// How many commits of the repository of a submodule no branch of its remotes has: in its
/// branches, tags and stashes, and where its HEAD has been.
fn unpushed(git_dir: &Path, seen: &mut Vec<String>) -> Result<usize> {
    // Not `open_bare`, which doesn't know where a shallow one ends.
    let repo = Repository::open(plain(git_dir))?;
    let mut from = BTreeSet::new();
    for tree in read_all(&repo)?.iter().filter(|t| !t.main) {
        from.extend(tree.head.as_deref().and_then(|h| Oid::from_str(h).ok()));
        reflog_commits(&Path::new(&tree.id).join("logs").join("HEAD"), &mut from)?;
    }
    for r in repo.references()? {
        let r = r?;
        if !r.is_remote() {
            from.extend(r.peel_to_commit().map(|c| c.id()).ok());
        }
    }
    from.extend(repo.head().ok().and_then(|h| h.target()));
    for log in ["HEAD", "refs/heads", "refs/stash"] {
        reflog_commits(&git_dir.join("logs").join(log), &mut from)?;
    }
    from.retain(|id| repo.find_commit(*id).is_ok());
    seen.extend(from.iter().map(Oid::to_string));
    if from.is_empty() {
        return Ok(0);
    }
    let mut walk = repo.revwalk()?;
    from.iter().try_for_each(|id| walk.push(*id))?;
    walk.hide_glob("refs/remotes")?;
    Ok(walk.collect::<std::result::Result<Vec<_>, _>>()?.len())
}

/// Remove a worktree and its folder. `seen` is the fingerprint of the `Loss` the user
/// accepted: if there is anything else by now, nothing is removed. Returns what went wrong
/// if it is no longer a worktree but part of its folder is still there.
pub fn remove(dir: &str, folder: &str, seen: &str) -> Result<Option<Error>> {
    let (tree, runs_in) = find(dir, folder)?;
    ensure_loose(&tree)?;
    let loss = loss(dir, &[folder.to_string()])?;
    if loss.fingerprint != seen {
        return Err("worktreeChanged".into());
    }
    let mut args = vec!["worktree", "remove"];
    // Git refuses on its own if there is a change, or a submodule even without any.
    if loss.force {
        args.push("--force");
    }
    args.extend(["--", folder]);
    let done = git(&runs_in, &args);
    // Git takes it off the list even if it can't delete every file.
    let listed = || read_all(&worktree::open(&runs_in)?).map(|all| all.iter().any(|t| t.id == tree.id));
    if done.is_err() && listed().unwrap_or(true) {
        return done.map(|_| None);
    }
    undo::forget(&tree.id);
    Ok(done.err().filter(|_| Path::new(folder).exists()).map(|e| Error::new("worktreeFolderLeft").with("path", folder).detail(e.text())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log::refs_state;
    use crate::ops::tests::{repo, write};
    use crate::ops::{checkout, checkout_commit, commit, create_branch, delete_branch, stage_all};
    use crate::submodules::following;
    use crate::undo::{Action, recorded};
    use crate::worktree::working_status;

    fn save(dir: &str, file: &str, text: &str) -> String {
        write(dir, file, text);
        stage_all(dir).unwrap();
        commit(dir, &format!("{file}: {}", text.trim()), false).unwrap()
    }

    fn lost_with(dir: &str, folder: &str) -> Result<Loss> {
        loss(dir, &[folder.to_string()])
    }

    /// Clean up all the ones whose folder is gone, as the interface does.
    fn prune_all(dir: &str) -> Result<usize> {
        let gone: Vec<String> = list(dir)?.into_iter().filter(|t| t.missing && t.locked.is_none()).map(|t| t.path).collect();
        prune(dir, &gone, &loss(dir, &gone)?.fingerprint).map(|_| gone.len())
    }

    fn file(dir: &str, name: &str) -> String {
        fs::read_to_string(Path::new(dir).join(name)).unwrap()
    }

    /// `main` with two commits, and `feature` with one more from the first that clashes with the second.
    fn start(name: &str) -> String {
        let d = repo(&format!("trees-{name}"));
        save(&d, "f.txt", "base\n");
        git(&d, &["branch", "feature"]).unwrap();
        save(&d, "f.txt", "main\n");
        git(&d, &["switch", "-q", "feature"]).unwrap();
        save(&d, "f.txt", "feature\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        d
    }

    /// A folder next to the repository, with spaces, accents and an emoji.
    fn beside(d: &str, name: &str) -> String {
        let folder = format!("{d} {name} año 🌳");
        let _ = fs::remove_dir_all(&folder);
        folder
    }

    fn branch(name: &str) -> Source {
        Source::Branch { name: name.into(), remote: false }
    }

    fn add(d: &str, name: &str, source: Source) -> String {
        create(d, &beside(d, name), &source).unwrap().path
    }

    fn at(d: &str, folder: &str) -> Tree {
        list(d).unwrap().into_iter().find(|t| t.path == folder).expect("in the list")
    }

    /// The result without its value, which says nothing when comparing errors.
    fn fails<T>(result: Result<T>) -> Error {
        result.err().expect("an error")
    }

    #[test]
    fn creates_from_each_source_and_lists_them() {
        let d = start("create");
        let alone = list(&d).unwrap();
        assert_eq!((alone.len(), alone[0].main, alone[0].current, alone[0].branch.as_deref()), (1, true, true, Some("main")));
        assert_eq!(alone[0].path, crate::git::repo_info(&d).unwrap().path.replace('\\', "/"));

        let existing = add(&d, "existing", branch("feature"));
        assert_eq!(file(&existing, "f.txt"), "feature\n");
        let new = add(&d, "new", Source::NewBranch { name: "feat/año".into(), start: Some("feature".into()) });
        assert_eq!(git(&new, &["log", "-1", "--format=%s"]).unwrap(), "f.txt: feature");
        let first = git(&d, &["rev-parse", "HEAD~1"]).unwrap();
        let detached = add(&d, "detached", Source::Commit { sha: first.clone() });
        // With no start, from where the one that asks is, not the main one.
        let from_here = add(&detached, "here", Source::NewBranch { name: "here".into(), start: None });
        assert_eq!(git(&from_here, &["rev-parse", "HEAD"]).unwrap(), first);

        let all = list(&new).unwrap();
        assert_eq!(all.len(), 5);
        assert!(all[0].main && !all[0].current && all[0].changes == Some(0), "{:?}", all[0]);
        let seen: HashMap<&str, Option<&str>> = all.iter().map(|t| (t.path.as_str(), t.branch.as_deref())).collect();
        assert_eq!(seen[existing.as_str()], Some("feature"));
        assert_eq!(seen[new.as_str()], Some("feat/año"));
        assert_eq!(seen[detached.as_str()], None);
        assert_eq!(at(&d, &detached).head, Some(first));
        assert!(at(&new, &new).current && at(&new, &new).changes.is_none());

        write(&existing, "f.txt", "changed\n");
        write(&existing, "new.txt", "new\n");
        assert_eq!(at(&d, &existing).changes, Some(2));

        // Each one knows it belongs to the same repository.
        let (a, b) = (crate::git::repo_info(&d).unwrap(), crate::git::repo_info(&new).unwrap());
        assert_eq!(a.common, b.common);
        assert_eq!((a.id.as_str(), a.worktree_of), (a.common.as_str(), None));
        assert_eq!(b.worktree_of, Some(a.name));
        assert_eq!(b.id, at(&d, &new).id);
        assert_eq!((b.head.as_deref(), b.local_branches.len()), (Some("feat/año"), 4));
    }

    #[test]
    fn creates_from_a_remote_branch() {
        let remote = start("remote");
        let d = repo("trees-remote-clone");
        git(&d, &["remote", "add", "origin", &remote]).unwrap();
        git(&d, &["fetch", "-q", "origin"]).unwrap();
        let source = || Source::Branch { name: "origin/feature".into(), remote: true };
        // Without commits of its own, the rest can't be done yet.
        assert_eq!(fails(create(&d, &beside(&d, "none"), &Source::NewBranch { name: "x".into(), start: None })), "worktreeNoCommits");
        let folder = add(&d, "tracking", source());
        assert_eq!(git(&folder, &["rev-parse", "--abbrev-ref", "@{u}"]).unwrap(), "origin/feature");
        // Now there is a local branch, and it is taken.
        assert_eq!(fails(create(&d, &beside(&d, "again"), &source())).code, "branchInUse");
    }

    #[test]
    fn refuses_to_create_where_it_would_do_harm() {
        let d = start("refuse");
        let folder = beside(&d, "taken");
        fs::create_dir(&folder).unwrap();
        create(&d, &folder, &branch("feature")).unwrap(); // Empty: git can use it.
        assert_eq!(fails(create(&d, &folder, &Source::NewBranch { name: "x".into(), start: None })).code, "worktreeFolderInUse");
        assert_eq!(fails(create(&d, "beside", &branch("main"))), "badDestination");
        assert_eq!(fails(create(&d, &beside(&d, "name"), &Source::NewBranch { name: "-x".into(), start: None })), "badName");
        assert_eq!(fails(create(&d, &beside(&d, "name"), &Source::Commit { sha: "--lock".into() })), "badCommit");
        // Git makes the branch before finding out the rest: it doesn't stay.
        fs::remove_dir_all(&folder).unwrap();
        let e = fails(create(&d, &folder, &Source::NewBranch { name: "x".into(), start: None }));
        assert_eq!(e.code, "worktreeStillListed", "{e}");
        assert!(git(&d, &["rev-parse", "--verify", "-q", "refs/heads/x"]).is_err());
        // One that was already there does.
        fails(create(&d, &folder, &Source::NewBranch { name: "main".into(), start: None }));
        git(&d, &["rev-parse", "--verify", "-q", "refs/heads/main"]).unwrap();
    }

    #[test]
    fn locks_and_unlocks() {
        let d = start("lock");
        let w = add(&d, "wt", branch("feature"));
        lock(&d, &w, "en el disco externo\n").unwrap();
        assert_eq!(at(&d, &w).locked.as_deref(), Some("en el disco externo"));
        assert_eq!(fails(remove(&d, &w, &lost_with(&d, &w).unwrap().fingerprint)).code, "worktreeLocked");
        assert_eq!(fails(relocate(&d, &w, &beside(&d, "moved"))).code, "worktreeLocked");
        // While it is locked it isn't forgotten, not even without its folder.
        let away = beside(&d, "away");
        fs::rename(&w, &away).unwrap();
        assert!(at(&d, &w).missing);
        assert_eq!(prune_all(&d).unwrap(), 0);
        fs::rename(&away, &w).unwrap();
        unlock(&d, &w).unwrap();
        assert_eq!(at(&d, &w).locked, None);
        lock(&d, &w, " ").unwrap();
        assert_eq!(at(&d, &w).locked.as_deref(), Some(""));
    }

    #[test]
    fn moves_to_another_folder() {
        let d = start("move");
        let w = add(&d, "wt", branch("feature"));
        write(&w, "f.txt", "mine\n");
        assert_eq!(fails(relocate(&d, &list(&d).unwrap()[0].path, &beside(&d, "main"))), "worktreeMain");
        assert_eq!(fails(relocate(&d, &w, &list(&d).unwrap()[0].path)).code, "worktreeFolderInUse");
        let to = format!("{}/inside", beside(&d, "moved"));
        // Also from itself.
        let moved = relocate(&w, &w, &to).unwrap();
        assert_eq!(file(&moved, "f.txt"), "mine\n");
        assert!(!Path::new(&w).exists() && at(&d, &moved).changes == Some(1));
    }

    #[test]
    fn removes_one_without_changes() {
        let d = start("remove");
        let w = add(&d, "wt", branch("feature"));
        let lost = lost_with(&d, &w).unwrap();
        assert!(lost.files.is_empty() && lost.ignored.is_empty() && (lost.commits.total == 0) && lost.submodules.is_empty());
        // From itself, as when it is the one on screen.
        remove(&w, &w, &lost.fingerprint).unwrap();
        assert!(!Path::new(&w).exists());
        assert_eq!(list(&d).unwrap().len(), 1);
        git(&d, &["rev-parse", "--verify", "feature"]).unwrap();
        assert_eq!(fails(lost_with(&d, &w)), GONE);

        let main = list(&d).unwrap()[0].path.clone();
        assert_eq!(fails(lost_with(&d, &main)), "worktreeMain");
        assert_eq!(fails(remove(&d, &main, "")), "worktreeMain");
    }

    #[test]
    fn says_what_is_lost_before_removing() {
        let d = start("loss");
        write(&d, ".gitignore", "*.env\ndeps/\n");
        stage_all(&d).unwrap();
        let base = commit(&d, "ignore", false).unwrap();
        let w = add(&d, "wt", Source::Commit { sha: base });
        let loose = save(&w, "loose.txt", "only here\n");
        write(&w, "año nuevo.txt", "new\n");
        write(&w, "f.txt", "changed\n");
        write(&w, "local.env", "x\n");
        fs::create_dir(Path::new(&w).join("deps")).unwrap();
        write(&w, "deps/a", "x\n");

        let lost = lost_with(&d, &w).unwrap();
        assert_eq!(lost.files, ["año nuevo.txt", "f.txt"]);
        assert_eq!(lost.ignored, ["deps/", "local.env"]);
        assert_eq!(lost.commits.list.iter().map(|c| &c.id).collect::<Vec<_>>(), [&loose]);
        assert_eq!(lost.state, "clean");

        // Anything the user hasn't seen stops it.
        write(&w, "later.txt", "later\n");
        assert_eq!(fails(remove(&d, &w, &lost.fingerprint)), "worktreeChanged");
        assert!(Path::new(&w).join("later.txt").exists());

        // A branch, or another worktree, keeps the commit.
        git(&d, &["branch", "kept", &loose]).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().commits.total, 0);
        git(&d, &["branch", "-D", "kept"]).unwrap();
        let other = add(&d, "other", Source::Commit { sha: loose.clone() });
        assert_eq!(lost_with(&d, &w).unwrap().commits.total, 0);

        remove(&d, &w, &lost_with(&d, &w).unwrap().fingerprint).unwrap();
        assert!(!Path::new(&w).exists());
        // One whose folder is gone still holds its commits.
        fs::remove_dir_all(&other).unwrap();
        assert_eq!(lost_with(&d, &other).unwrap().commits.total, 1);
        remove(&d, &other, &lost_with(&d, &other).unwrap().fingerprint).unwrap();
        assert_eq!(list(&d).unwrap().len(), 1);
    }

    #[test]
    fn forgets_the_ones_that_are_gone() {
        let d = start("prune");
        let (gone, stays) = (add(&d, "gone", branch("feature")), add(&d, "stays", Source::NewBranch { name: "x".into(), start: None }));
        fs::remove_dir_all(&gone).unwrap();
        let tree = at(&d, &gone);
        assert!(tree.missing && tree.branch.as_deref() == Some("feature") && tree.changes.is_none());
        assert_eq!(prune_all(&stays).unwrap(), 1);
        assert_eq!(list(&d).unwrap().len(), 2);
        assert!(!at(&d, &stays).missing);
    }

    #[test]
    fn a_new_branch_does_not_follow_a_remote_one_of_another_name() {
        let origin = start("follow-origin");
        let d = start("follow");
        git(&d, &["remote", "add", "origin", &origin]).unwrap();
        git(&d, &["fetch", "-q", "origin"]).unwrap();
        let new = |name: &str| Source::NewBranch { name: name.into(), start: Some("refs/remotes/origin/main".into()) };
        create(&d, &beside(&d, "fix"), &new("fix")).unwrap();
        assert!(git(&d, &["config", "branch.fix.merge"]).is_err());
    }

    #[test]
    fn a_branch_in_use_says_where() {
        let d = start("in-use");
        let w = add(&d, "it's", branch("feature"));
        let expected = |e: Error| {
            assert_eq!((e.code, e.params["branch"].as_str(), e.params["path"].as_str()), ("branchInUse", "feature", w.as_str()), "{e}");
        };
        expected(fails(checkout(&d, "feature", false)));
        expected(fails(delete_branch(&d, "feature", true)));
        expected(fails(create(&d, &beside(&d, "two"), &branch("feature"))));
        assert_eq!(in_use_elsewhere(&worktree::open(&d).unwrap()), HashMap::from([("feature".into(), w.clone())]));

        // Also while it is being rebased, with its HEAD detached.
        assert_eq!(fails(ops::rebase(&w, "main")).code, "conflicts");
        let tree = at(&d, &w);
        assert_eq!((tree.branch.as_deref(), tree.state), (Some("feature"), "rebase"));
        expected(fails(checkout(&d, "feature", false)));

        let old = "fatal: 'feat/x' is already checked out at 'C:/code/it's here'";
        assert_eq!(in_use(old), Some(Error::new("branchInUseGone").with("branch", "feat/x").with("path", "C:/code/it's here")));
        assert_eq!(in_use("fatal: invalid reference: x"), None);
    }

    #[test]
    fn a_change_of_branch_shows_in_the_others() {
        let d = start("refs");
        let w = add(&d, "wt", branch("feature"));
        let mut state = refs_state(&d).unwrap();
        let mut changes = |what: &str| {
            let now = refs_state(&d).unwrap();
            assert_ne!(now, state, "{what}");
            assert_eq!(refs_state(&d).unwrap(), now);
            state = now;
        };
        create_branch(&w, "other", None, true).unwrap();
        changes("a new branch");
        checkout(&w, "feature", false).unwrap();
        changes("a switch");
        save(&w, "g.txt", "x\n");
        changes("a commit");
        lock(&d, &w, "").unwrap();
        changes("a lock");
        unlock(&d, &w).unwrap();
        changes("an unlock");
        ops::rename_branch(&d, "feature", "renamed").unwrap();
        changes("a rename");
        assert_eq!(at(&d, &w).branch.as_deref(), Some("renamed"));
        fs::remove_dir_all(&w).unwrap();
        changes("a folder that is gone");
    }

    #[test]
    fn conflicts_are_resolved_inside_one() {
        let d = start("conflict");
        let w = add(&d, "wt", branch("feature"));
        assert_eq!(fails(ops::merge(&w, "main", false)), "conflicts");
        let st = working_status(&w).unwrap();
        assert_eq!((st.state, st.conflicted.len()), ("merge", 1));
        assert!(st.prepared_message.unwrap().contains("main"));
        assert_eq!((at(&d, &w).state, working_status(&d).unwrap().state), ("merge", "clean"));
        assert_eq!(lost_with(&d, &w).unwrap().state, "merge");
        // With the editor.
        let conflict = crate::conflicts::load(&w, "f.txt").unwrap();
        crate::conflicts::save(&w, "f.txt", "both\n", &conflict.disk).unwrap();
        ops::sequence(&w, "continue").unwrap();
        assert_eq!((working_status(&w).unwrap().state, file(&w, "f.txt").as_str()), ("clean", "both\n"));
        assert_eq!(git(&w, &["rev-list", "--count", "--merges", "HEAD"]).unwrap(), "1");
        assert_eq!(file(&d, "f.txt"), "main\n");
    }

    #[test]
    fn rebases_inside_one() {
        let d = start("rebase");
        let w = add(&d, "wt", branch("feature"));
        assert_eq!(fails(ops::rebase(&w, "main")), "conflicts");
        ops::sequence(&w, "abort").unwrap();
        assert_eq!((working_status(&w).unwrap().state, file(&w, "f.txt").as_str()), ("clean", "feature\n"));
        assert_eq!(fails(ops::rebase(&w, "main")), "conflicts");
        assert_eq!(working_status(&w).unwrap().state, "rebase");
        ops::resolve(&w, "f.txt", "theirs").unwrap();
        ops::sequence(&w, "continue").unwrap();
        assert_eq!((working_status(&w).unwrap().state, file(&w, "f.txt").as_str()), ("clean", "feature\n"));

        save(&w, "g.txt", "g\n");
        let base = git(&w, &["rev-parse", "main"]).unwrap();
        let commits = history::rebase_commits(&w, &base).unwrap();
        let step = |i: usize, action: &str, message: Option<&str>| ops::RebaseStep { sha: commits[i].id.clone(), action: action.into(), message: message.map(Into::into) };
        ops::interactive_rebase(&w, &base, &[step(1, "reword", Some("first")), step(0, "pick", None)]).unwrap();
        assert_eq!(git(&w, &["log", "--format=%s", "main..HEAD"]).unwrap(), "f.txt: feature\nfirst");
        assert_eq!(git(&d, &["symbolic-ref", "--short", "HEAD"]).unwrap(), "main");
    }

    #[test]
    fn undo_and_stash_inside_one() {
        let d = start("undo");
        let w = add(&d, "wt", branch("feature"));
        let undo_last = |dir: &str, kind: &str| {
            let info = undo::last(dir).unwrap().expect("something to undo");
            assert_eq!(info.kind, kind);
            undo::undo(dir, info.id).unwrap();
        };
        let tip = git(&w, &["rev-parse", "HEAD"]).unwrap();
        write(&w, "g.txt", "g\n");
        stage_all(&w).unwrap();
        recorded(&w, Action::Commit, || commit(&w, "g", false)).unwrap();
        // Each worktree has its own history.
        assert!(undo::last(&d).unwrap().is_none());
        undo_last(&w, "commit");
        assert_eq!(git(&w, &["rev-parse", "HEAD"]).unwrap(), tip);
        assert_eq!(working_status(&w).unwrap().staged.len(), 1);

        recorded(&w, Action::Reset { mode: "hard".into(), sha: "HEAD~1".into() }, || ops::reset(&w, "HEAD~1", "hard")).unwrap();
        assert!(!Path::new(&w).join("g.txt").exists());
        undo_last(&w, "reset");
        assert_eq!((file(&w, "g.txt").as_str(), file(&w, "f.txt").as_str()), ("g\n", "feature\n"));

        // Stashes belong to all of them.
        ops::stash_save(&w, Some("mine"), true).unwrap();
        assert_eq!((worktree::stash_list(&w).unwrap().len(), worktree::stash_list(&d).unwrap().len()), (1, 1));
        recorded(&w, Action::DropStash { index: 0 }, || ops::stash_action(&w, "drop", 0)).unwrap();
        undo_last(&w, "dropStash");
        ops::stash_action(&d, "pop", 0).unwrap();
        assert_eq!(file(&d, "g.txt"), "g\n");

        // Another one in the same place starts with nothing to undo.
        recorded(&w, Action::CreateBranch { name: "x".into(), switched: true }, || create_branch(&w, "x", None, true)).unwrap();
        assert!(undo::last(&w).unwrap().is_some());
        remove(&d, &w, &lost_with(&d, &w).unwrap().fingerprint).unwrap();
        create(&d, &w, &branch("x")).unwrap();
        assert!(undo::last(&w).unwrap().is_none());
    }

    #[test]
    fn undoing_a_rebase_leaves_the_branches_of_others_alone() {
        let d = start("undo-rebase");
        git(&d, &["config", "rebase.updateRefs", "true"]).unwrap();
        git(&d, &["switch", "-q", "-c", "stack", "main~1"]).unwrap();
        save(&d, "1.txt", "1\n");
        git(&d, &["branch", "middle"]).unwrap();
        save(&d, "2.txt", "2\n");
        let w = add(&d, "wt", branch("feature"));
        let before = git(&d, &["rev-parse", "stack", "middle"]).unwrap();
        // Somebody commits in the other one while this one is rebased.
        recorded(&d, Action::Rebase { onto: "main".into() }, || {
            save(&w, "other.txt", "x\n");
            ops::rebase(&d, "main")
        })
        .unwrap();
        let feature = git(&d, &["rev-parse", "feature"]).unwrap();

        // "middle" moved along. Once it is in use elsewhere, undo would move it under its feet.
        checkout(&w, "middle", false).unwrap();
        let id = undo::last(&d).unwrap().unwrap().id;
        assert_eq!(fails(undo::undo(&d, id)).code, "branchInUse");
        checkout(&w, "feature", false).unwrap();
        undo::undo(&d, id).unwrap();
        assert_eq!(git(&d, &["rev-parse", "stack", "middle"]).unwrap(), before);
        assert_eq!(git(&d, &["rev-parse", "feature"]).unwrap(), feature);
        assert!(working_status(&w).unwrap().staged.is_empty());
    }

    #[test]
    fn submodules_inside_one() {
        let lib = repo("trees-sub-lib");
        let v1 = save(&lib, "a.txt", "one\n");
        let d = start("sub");
        submodules::add(&d, &lib, "vendor/my lib", None).unwrap();
        commit(&d, "Add lib", false).unwrap();
        git(&d, &["branch", "next"]).unwrap();
        save(&lib, "a.txt", "two\n");
        git(&d, &["switch", "-q", "next"]).unwrap();
        submodules::latest(&d, "vendor/my lib").unwrap();
        stage_all(&d).unwrap();
        commit(&d, "Bump lib", false).unwrap();

        let made = create(&d, &beside(&d, "wt"), &branch("main")).unwrap();
        assert_eq!(made.follow.warnings.len(), 1);
        assert_eq!(made.follow.warnings[0], Error::new("submoduleMissing").with("path", "vendor/my lib"));
        let w = made.path;
        submodules::update(&w, &[]).unwrap();
        let sub = Path::new(&w).join("vendor/my lib").to_string_lossy().into_owned();
        assert_eq!(git(&sub, &["rev-parse", "HEAD"]).unwrap(), v1);
        // It follows, and the one in the other worktree stays.
        let follow = following(&w, || checkout_commit(&w, "next")).unwrap();
        assert_eq!(follow.updated, ["vendor/my lib"], "{follow:?}");
        assert!(working_status(&w).unwrap().unstaged.is_empty() && working_status(&d).unwrap().unstaged.is_empty());

        // Its repository is inside the worktree, with what nobody else has.
        assert_eq!(fails(relocate(&d, &w, &beside(&d, "moved"))).code, "worktreeHasSubmodules");
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false")] {
            git(&sub, &["config", key, value]).unwrap();
        }
        git(&sub, &["switch", "-q", "-c", "mine"]).unwrap();
        save(&sub, "mine.txt", "mine\n");
        git(&sub, &["switch", "-q", "--detach", "HEAD~1"]).unwrap();
        let lost = lost_with(&d, &w).unwrap();
        assert!(lost.files.is_empty(), "{:?}", lost.files);
        assert_eq!((lost.submodules.len(), lost.submodules[0].commits), (1, 1));
        remove(&d, &w, &lost.fingerprint).unwrap();
        assert!(!Path::new(&w).exists());
        assert!(submodules::list(&d).unwrap()[0].checked_out.is_some());
    }

    #[test]
    fn around_a_bare_repository_and_with_relative_paths() {
        let source = start("bare");
        let base = beside(&source, "bare");
        fs::create_dir(&base).unwrap();
        let bare = format!("{base}/app.git");
        git(&source, &["clone", "-q", "--bare", "--no-local", ".", &bare]).unwrap();
        let w = create(&bare, &format!("{base}/wt"), &branch("feature")).unwrap().path;
        let all = list(&w).unwrap();
        assert!(all[0].main && all[0].bare && !all[0].missing && all[0].changes.is_none(), "{:?}", all[0]);
        assert_eq!(crate::git::repo_info(&w).unwrap().worktree_of.as_deref(), Some("app"));
        // Nobody works in the bare one, so its branch is free.
        checkout(&w, "main", false).unwrap();
        remove(&w, &w, &lost_with(&w, &w).unwrap().fingerprint).unwrap();
        assert_eq!(list(&bare).unwrap().len(), 1);

        // Since git 2.48. An older one ignores the setting.
        git(&source, &["config", "worktree.useRelativePaths", "true"]).unwrap();
        let w = add(&source, "relative", branch("feature"));
        let tree = at(&source, &w);
        assert!(!tree.missing && tree.changes == Some(0), "{tree:?}");
        assert!(at(&w, &w).current);
        assert_eq!(repository_name(Path::new("/code/app/.bare")), "app");
    }

    /// The loss must have what `look` finds, and removing must go ahead with it.
    fn removes(d: &str, w: &str) {
        remove(d, w, &lost_with(d, w).unwrap().fingerprint).unwrap();
        assert!(!Path::new(w).exists());
    }

    #[test]
    fn never_takes_another_worktree_along() {
        let d = start("nested");
        let outer = add(&d, "outer", branch("feature"));
        let inner = create(&d, &format!("{outer}/deep/inner"), &Source::NewBranch { name: "inner".into(), start: None }).unwrap().path;
        write(&inner, "unsaved.txt", "x\n");
        lock(&d, &inner, "").unwrap();
        let refused = |e: Error| assert_eq!((e.code, e.params["others"].as_str()), ("worktreeHoldsOthers", inner.as_str()), "{e}");
        refused(fails(lost_with(&d, &outer)));
        refused(fails(remove(&d, &outer, "")));
        refused(fails(relocate(&d, &outer, &beside(&d, "moved"))));
        assert_eq!(file(&inner, "unsaved.txt"), "x\n");
        // One that only starts with the same letters isn't inside.
        assert!(!is_inside(Path::new(&format!("{outer}-2")), Path::new(&outer)));
        // Whatever the capitals, if the disk doesn't tell them apart.
        let shout = outer.to_uppercase();
        assert_eq!(is_inside(&Path::new(&shout).join("deep"), Path::new(&outer)), Path::new(&shout).exists());

        unlock(&d, &inner).unwrap();
        removes(&d, &inner);
        removes(&d, &outer);
    }

    #[cfg(unix)]
    #[test]
    fn finds_one_inside_through_a_link() {
        let d = start("nested-link");
        let outer = add(&d, "outer", branch("feature"));
        let link = beside(&d, "link");
        let _ = fs::remove_file(&link);
        std::os::unix::fs::symlink(&outer, &link).unwrap();
        assert!(is_inside(Path::new(&format!("{link}/not/yet")), Path::new(&outer)));
        let inner = create(&d, &format!("{link}/inner"), &Source::NewBranch { name: "inner".into(), start: None }).unwrap().path;
        assert_eq!(fails(lost_with(&d, &outer)).code, "worktreeHoldsOthers");
        fs::remove_file(&link).unwrap();
        assert!(Path::new(&inner).exists());
    }

    #[test]
    fn sees_the_files_git_was_told_not_to_look_at() {
        let d = start("hidden");
        for f in ["assume.txt", "skip ñ.txt", "same.txt", "away.txt"] {
            write(&d, f, "one\r\n");
        }
        stage_all(&d).unwrap();
        commit(&d, "more", false).unwrap();
        let w = add(&d, "wt", Source::NewBranch { name: "x".into(), start: None });
        git(&w, &["update-index", "--assume-unchanged", "assume.txt", "same.txt"]).unwrap();
        git(&w, &["update-index", "--skip-worktree", "skip ñ.txt", "away.txt"]).unwrap();
        fs::remove_file(Path::new(&w).join("away.txt")).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().files, Vec::<String>::new());
        write(&w, "assume.txt", "mine\n");
        write(&w, "skip ñ.txt", "mine\n");
        assert_eq!(git(&w, &["status", "--porcelain"]).unwrap(), "");
        assert_eq!(lost_with(&d, &w).unwrap().files, ["assume.txt", "skip ñ.txt"]);
        removes(&d, &w);
    }

    #[test]
    fn sees_ignored_files_inside_new_folders() {
        let d = start("ignored");
        write(&d, ".gitignore", "*.env\ndeps/\n");
        stage_all(&d).unwrap();
        commit(&d, "ignore", false).unwrap();
        let w = add(&d, "wt", Source::NewBranch { name: "x".into(), start: None });
        for (folder, f) in [("new", "a.env"), ("mix", "a.env"), ("mix", "b.txt"), ("deps", "a")] {
            fs::create_dir_all(Path::new(&w).join(folder)).unwrap();
            write(&w, &format!("{folder}/{f}"), "x\n");
        }
        let lost = lost_with(&d, &w).unwrap();
        assert_eq!(lost.files, ["mix/b.txt"]);
        // Git may name the folder if there is nothing else in it.
        assert!(lost.ignored == ["deps/", "mix/a.env", "new/"] || lost.ignored == ["deps/", "mix/a.env", "new/a.env"], "{:?}", lost.ignored);
        removes(&d, &w);
    }

    #[test]
    fn a_change_in_what_was_listed_stops_it() {
        let d = start("contents");
        write(&d, ".gitignore", "*.env\ndeps/\n");
        stage_all(&d).unwrap();
        commit(&d, "ignore", false).unwrap();
        let w = add(&d, "wt", Source::NewBranch { name: "x".into(), start: None });
        fs::create_dir_all(Path::new(&w).join("deps/deep")).unwrap();
        for f in ["f.txt", "new.txt", "a.env", "deps/deep/a"] {
            write(&w, f, "seen\n");
        }
        // In an ignored folder there is always some program writing.
        let seen = lost_with(&d, &w).unwrap().fingerprint;
        write(&w, "deps/deep/a", "other\n");
        write(&w, "deps/b", "new\n");
        assert_eq!(lost_with(&d, &w).unwrap().fingerprint, seen);
        fs::create_dir(Path::new(&w).join("sub")).unwrap();
        write(&w, "sub/b.env", "x\n");
        assert_ne!(lost_with(&d, &w).unwrap().fingerprint, seen);
        for f in ["f.txt", "new.txt", "a.env"] {
            let seen = lost_with(&d, &w).unwrap().fingerprint;
            assert_eq!(seen, lost_with(&w, &w).unwrap().fingerprint, "the same if nothing changes");
            write(&w, f, "seen, and more\n");
            assert_eq!(fails(remove(&d, &w, &seen)), "worktreeChanged", "{f}");
        }
        // Staging leaves the list as it was, but what is staged is something else to lose.
        let seen = lost_with(&d, &w).unwrap().fingerprint;
        git(&w, &["add", "f.txt"]).unwrap();
        assert_eq!(fails(remove(&d, &w, &seen)), "worktreeChanged");
        removes(&d, &w);
    }

    #[test]
    fn cleans_up_only_what_was_confirmed() {
        let d = start("prune-set");
        let one = add(&d, "one", Source::Commit { sha: git(&d, &["rev-parse", "main"]).unwrap() });
        let loose = save(&one, "loose.txt", "only here\n");
        let two = add(&d, "two", Source::Commit { sha: loose.clone() });
        let disk = add(&d, "disk", branch("feature"));
        fs::remove_dir_all(&one).unwrap();
        fs::remove_dir_all(&two).unwrap();
        // Each one has the commit of the other, but nobody will have it without both.
        let both = [one.clone(), two.clone()];
        assert_eq!(lost_with(&d, &one).unwrap().commits.total, 0);
        let lost = loss(&d, &both).unwrap();
        assert_eq!((lost.commits.total, lost.commits.list[0].id.as_str()), (1, loose.as_str()));
        assert_eq!(fails(prune(&d, &both, "")), "worktreeChanged");

        // A disk is unplugged while the question is on screen.
        let away = beside(&d, "away");
        fs::rename(&disk, &away).unwrap();
        assert_eq!(fails(prune(&d, &both, &lost.fingerprint)), "worktreeChanged");
        assert_eq!(list(&d).unwrap().len(), 4);
        fs::rename(&away, &disk).unwrap();
        // Nor one that has come back.
        let three = [one, two, disk.clone()];
        assert_eq!(fails(prune(&d, &three, &loss(&d, &three).unwrap().fingerprint)), "worktreeChanged");
        prune(&d, &both, &lost.fingerprint).unwrap();
        assert_eq!(list(&d).unwrap().len(), 2);
    }

    #[test]
    fn says_what_autostash_set_aside() {
        let d = start("autostash");
        for (n, start) in ["rebase", "merge"].into_iter().enumerate() {
            let w = add(&d, start, Source::NewBranch { name: format!("x{n}"), start: Some("feature".into()) });
            save(&w, "g.txt", "g\n");
            write(&w, "g.txt", "unsaved\n");
            assert!(!lost_with(&d, &w).unwrap().autostash);
            git(&w, &[start, "--autostash", "main"]).unwrap_err();
            let lost = lost_with(&d, &w).unwrap();
            assert!(lost.autostash && lost.state == start, "{start}");
            removes(&d, &w);
        }
    }

    #[test]
    fn says_which_commits_only_its_reflog_has() {
        let d = start("reflog");
        let w = add(&d, "wt", Source::Commit { sha: git(&d, &["rev-parse", "main"]).unwrap() });
        let old = save(&w, "old.txt", "old\n");
        git(&w, &["switch", "-q", "--detach", "main"]).unwrap();
        let lost = lost_with(&d, &w).unwrap();
        assert_eq!((lost.commits.total, lost.past.total, lost.past.list[0].id.as_str()), (0, 1, old.as_str()));

        // What a branch was on is also in its own reflog, which stays.
        git(&w, &["switch", "-q", "feature"]).unwrap();
        save(&w, "more.txt", "more\n");
        commit(&w, "amended", true).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().past.total, 1);
        git(&d, &["tag", "kept", &old]).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().past.total, 0);
        // Also without its folder.
        git(&d, &["tag", "-d", "kept"]).unwrap();
        fs::remove_dir_all(&w).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().past.total, 1);
    }

    #[test]
    fn looks_inside_submodules_also_the_ones_taken_down() {
        let lib = repo("trees-subloss-lib");
        write(&lib, ".gitignore", "*.env\n");
        save(&lib, "a.txt", "one\n");
        let d = start("subloss");
        submodules::add(&d, &lib, "vendor/my lib", None).unwrap();
        commit(&d, "Add lib", false).unwrap();
        let w = add(&d, "wt", Source::NewBranch { name: "x".into(), start: None });
        submodules::update(&w, &[]).unwrap();
        let sub = Path::new(&w).join("vendor/my lib").to_string_lossy().into_owned();
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false")] {
            git(&sub, &["config", key, value]).unwrap();
        }
        let clean = lost_with(&d, &w).unwrap();
        assert!(clean.files.is_empty() && clean.ignored.is_empty() && clean.submodules.is_empty());

        write(&sub, "local.env", "x\n");
        write(&sub, "new.txt", "x\n");
        let lost = lost_with(&d, &w).unwrap();
        assert_eq!((lost.files, lost.ignored), (vec!["vendor/my lib/new.txt".to_string()], vec!["vendor/my lib/local.env".to_string()]));
        write(&sub, "new.txt", "seen, and more\n");
        assert_eq!(fails(remove(&d, &w, &lost.fingerprint)), "worktreeChanged");

        // Committed, left behind, and then the submodule goes: its repository is still there.
        save(&sub, "new.txt", "mine\n");
        git(&sub, &["switch", "-q", "--detach", "HEAD~1"]).unwrap();
        git(&w, &["submodule", "deinit", "-f", "vendor/my lib"]).unwrap();
        let lost = lost_with(&d, &w).unwrap();
        assert_eq!((lost.submodules.len(), lost.submodules[0].path.as_str(), lost.submodules[0].commits), (1, "vendor/my lib", 1));
        // Something in its empty folder, where git doesn't look.
        write(&sub, "stray.txt", "x\n");
        assert_eq!(lost_with(&d, &w).unwrap().files, ["vendor/my lib/"]);
        fs::remove_file(Path::new(&sub).join("stray.txt")).unwrap();

        // A worktree of the submodule lives in that repository, wherever its folder is.
        let module = modules_in(Path::new(&at(&d, &w).id)).unwrap().remove(0).1;
        let other = beside(&d, "of the submodule");
        git(&module.to_string_lossy(), &["worktree", "add", "-q", "--detach", &other]).unwrap();
        assert_eq!(fails(lost_with(&d, &w)).code, "worktreeHoldsOthers");
        git(&module.to_string_lossy(), &["worktree", "remove", "--force", &other]).unwrap();
        removes(&d, &w);
    }

    #[test]
    fn counts_the_commits_of_a_shallow_submodule() {
        let lib = repo("trees-shallow-lib");
        save(&lib, "a.txt", "one\n");
        save(&lib, "a.txt", "two\n");
        let d = start("shallow");
        submodules::add(&d, &lib, "lib", None).unwrap();
        commit(&d, "Add lib", false).unwrap();
        let w = add(&d, "wt", Source::NewBranch { name: "x".into(), start: None });
        let url = format!("file://{}{lib}", if lib.starts_with('/') { "" } else { "/" }).replace('\\', "/");
        git(&w, &["config", "submodule.lib.url", &url]).unwrap();
        git(&w, &["submodule", "update", "--init", "--depth", "1"]).unwrap();
        let module = Path::new(&at(&d, &w).id).join("modules/lib");
        assert!(module.join("shallow").exists());
        assert!(lost_with(&d, &w).unwrap().submodules.is_empty());
        let sub = format!("{w}/lib");
        git(&sub, &["-c", "user.name=Ada", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "mine"]).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().submodules[0].commits, 1);
        removes(&d, &w);
    }

    #[test]
    fn names_the_repositories_in_ignored_folders() {
        let d = start("ignored-repo");
        write(&d, ".gitignore", "vendor/\n");
        stage_all(&d).unwrap();
        commit(&d, "ignore", false).unwrap();
        let w = add(&d, "wt", Source::NewBranch { name: "x".into(), start: None });
        let lib = format!("{w}/vendor/deep/lib");
        fs::create_dir_all(&lib).unwrap();
        git(&lib, &["init", "-q", "-b", "main"]).unwrap();
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false")] {
            git(&lib, &["config", key, value]).unwrap();
        }
        save(&lib, "a.txt", "only here\n");
        let lost = lost_with(&d, &w).unwrap();
        assert_eq!((lost.ignored, lost.repositories), (vec!["vendor/".to_string()], vec!["vendor/deep/lib".to_string()]));
        assert_eq!((lost.submodules[0].path.as_str(), lost.submodules[0].commits), ("vendor/deep/lib", 1));
        assert!(lost.unsearched.is_empty());
        assert!(!find_repositories(Path::new(&w), Instant::now() - Duration::from_secs(1), &mut Vec::new()));

        let elsewhere = add(&lib, "elsewhere", Source::Commit { sha: git(&lib, &["rev-parse", "HEAD"]).unwrap() });
        assert_eq!(fails(lost_with(&d, &w)).code, "worktreeHoldsOthers");
        save(&elsewhere, "b.txt", "x\n");
        // Deleted by hand, it isn't in the way, but its commit still goes with the repository.
        fs::remove_dir_all(&elsewhere).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().submodules[0].commits, 2);
        removes(&d, &w);
    }

    #[test]
    fn one_inside_that_was_deleted_by_hand_is_not_in_the_way() {
        let d = start("nested-gone");
        let outer = add(&d, "outer", branch("feature"));
        let inner = create(&d, &format!("{outer}/inner"), &Source::NewBranch { name: "inner".into(), start: None }).unwrap().path;
        fs::remove_dir_all(&inner).unwrap();
        lost_with(&d, &outer).unwrap();
        // Locked, it may be a disk that isn't connected.
        lock(&d, &inner, "").unwrap();
        assert_eq!(fails(lost_with(&d, &outer)).code, "worktreeHoldsOthers");
        unlock(&d, &inner).unwrap();
        removes(&d, &outer);
    }

    #[test]
    fn cleans_up_around_what_is_left_of_others() {
        let d = start("leftover");
        let gone = add(&d, "gone", branch("feature"));
        fs::remove_dir_all(&gone).unwrap();
        let left = Path::new(&d).join(".git/worktrees/left");
        fs::create_dir(&left).unwrap();
        assert_eq!(list(&d).unwrap().len(), 2);
        // With a commit that nothing else has, it stays, and so does the rest.
        let tree = git(&d, &["rev-parse", "HEAD^{tree}"]).unwrap();
        let loose = git(&d, &["commit-tree", "-m", "loose", &tree]).unwrap();
        fs::write(left.join("HEAD"), format!("{loose}\n")).unwrap();
        assert_eq!(fails(prune_all(&d)).code, "worktreeLeftover");
        assert_eq!(list(&d).unwrap().len(), 2);
        fs::write(left.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        assert_eq!(prune_all(&d).unwrap(), 1);
        assert!(list(&d).unwrap().len() == 1 && !left.exists());
    }

    #[test]
    fn what_was_staged_outlives_the_folder() {
        let d = start("staged-gone");
        let w = add(&d, "wt", branch("feature"));
        write(&w, "staged ñ.txt", "only in the index\n");
        write(&w, "unstaged.txt", "gone with the folder\n");
        git(&w, &["add", "staged ñ.txt"]).unwrap();
        fs::remove_dir_all(&w).unwrap();
        assert_eq!(lost_with(&d, &w).unwrap().files, ["staged ñ.txt"]);
        remove(&d, &w, &lost_with(&d, &w).unwrap().fingerprint).unwrap();
        assert_eq!(list(&d).unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn says_which_folder_is_left_when_git_cannot_delete_it() {
        use std::os::unix::fs::PermissionsExt;
        let d = start("read-only");
        write(&d, ".gitignore", "cache/\n");
        stage_all(&d).unwrap();
        commit(&d, "ignore", false).unwrap();
        let w = add(&d, "wt", Source::NewBranch { name: "x".into(), start: None });
        recorded(&w, Action::CreateBranch { name: "y".into(), switched: true }, || create_branch(&w, "y", None, true)).unwrap();
        let cache = Path::new(&w).join("cache");
        fs::create_dir(&cache).unwrap();
        write(&w, "cache/a", "x\n");
        fs::set_permissions(&cache, fs::Permissions::from_mode(0o555)).unwrap();
        let left = remove(&d, &w, &lost_with(&d, &w).unwrap().fingerprint).unwrap();
        fs::set_permissions(&cache, fs::Permissions::from_mode(0o755)).unwrap();
        // Root can delete it all the same.
        if let Some(left) = left {
            assert_eq!((left.code, left.params["path"].as_str()), ("worktreeFolderLeft", w.as_str()));
            assert!(!left.text().is_empty() && cache.join("a").exists());
        }
        assert_eq!(list(&d).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&w);
        create(&d, &w, &branch("y")).unwrap();
        assert!(undo::last(&w).unwrap().is_none());
    }
}
