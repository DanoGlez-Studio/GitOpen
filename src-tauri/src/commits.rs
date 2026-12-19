//! Reading commits, also the ones that libgit2 refuses to read.
//!
//! Git takes commits whose date isn't a number, whose author has no e-mail or that
//! lack one of those lines, and old repositories have them. For libgit2 they are an
//! error, which stops whatever goes through them. Here libgit2 always goes first, so
//! a healthy repository pays nothing. Only where it fails is the commit taken apart by
//! hand, or the history walked by the user's `git`.
//!
//! What can't be read is told as it is: a date that isn't there is `None`, never 0, and
//! an object that is missing or damaged is an error (`damagedRepo`), never left out.

use std::collections::HashMap;
use std::ffi::CString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::SystemTime;

use git2::{ErrorClass, ErrorCode, ObjectType, Oid, Reference, Repository, Sort, Status, StatusOptions, Statuses, Tree};
use libgit2_sys as raw;

use crate::error::{Error, Result};
use crate::ops::{finish, git_command, no_git};
use crate::trees::plain;

/// Something that should be in the repository is missing, or can't be read.
pub const DAMAGED: &str = "damagedRepo";

/// Empty if it can't be known.
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Person {
    pub name: String,
    pub email: String,
    /// Seconds since the Unix epoch.
    pub time: Option<i64>,
}

pub enum Commit<'r> {
    Whole(git2::Commit<'r>),
    /// One that has parents, but not here: a shallow clone ends in it.
    Last(git2::Commit<'r>),
    /// One that libgit2 can't read.
    Broken(Broken),
}

pub struct Broken {
    id: Oid,
    tree: Oid,
    parents: Vec<Oid>,
    author: Person,
    committer: Person,
    message: String,
}

impl Commit<'_> {
    pub fn id(&self) -> Oid {
        match self {
            Commit::Whole(c) | Commit::Last(c) => c.id(),
            Commit::Broken(c) => c.id,
        }
    }

    pub fn parents(&self) -> Vec<Oid> {
        match self {
            Commit::Whole(c) => c.parent_ids().collect(),
            Commit::Last(_) => Vec::new(),
            Commit::Broken(c) => c.parents.clone(),
        }
    }

    pub fn tree<'r>(&self, repo: &'r Repository) -> Result<Tree<'r>> {
        let id = match self {
            Commit::Whole(c) | Commit::Last(c) => c.tree_id(),
            Commit::Broken(c) => c.tree,
        };
        Ok(repo.find_tree(id)?)
    }

    /// The tree of its first parent, if it has any.
    pub fn parent_tree<'r>(&self, repo: &'r Repository) -> Result<Option<Tree<'r>>> {
        self.parents().first().map(|id| read(repo, *id)?.tree(repo)).transpose()
    }

    pub fn author(&self) -> Person {
        match self {
            Commit::Whole(c) | Commit::Last(c) => person(c, &c.author(), b"author "),
            Commit::Broken(c) => c.author.clone(),
        }
    }

    pub fn committer(&self) -> Person {
        match self {
            Commit::Whole(c) | Commit::Last(c) => person(c, &c.committer(), b"committer "),
            Commit::Broken(c) => c.committer.clone(),
        }
    }

    /// When it was committed.
    pub fn time(&self) -> Option<i64> {
        match self {
            Commit::Whole(c) | Commit::Last(c) => written(c, c.time().seconds(), b"committer "),
            Commit::Broken(c) => c.committer.time,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Commit::Whole(c) | Commit::Last(c) => c.message().unwrap_or(""),
            Commit::Broken(c) => &c.message,
        }
    }

    pub fn summary(&self) -> String {
        match self {
            Commit::Whole(c) | Commit::Last(c) => c.summary().ok().flatten().unwrap_or("").to_string(),
            // The first paragraph in one line, as libgit2 does.
            Commit::Broken(c) => c.message.trim_start().lines().map(str::trim).take_while(|l| !l.is_empty()).collect::<Vec<_>>().join(" "),
        }
    }
}

fn person(c: &git2::Commit, who: &git2::Signature, field: &[u8]) -> Person {
    Person { name: who.name().unwrap_or("").to_string(), email: who.email().unwrap_or("").to_string(), time: written(c, who.when().seconds(), field) }
}

/// The date libgit2 has read, if the commit has one. Where there is none it says 0, or
/// takes the time zone for it: only those few are looked at.
fn written(c: &git2::Commit, seconds: i64, field: &[u8]) -> Option<i64> {
    if seconds.abs() >= 10_000 {
        return Some(seconds);
    }
    let line = c.raw_header_bytes().split(|b| *b == b'\n').find_map(|l| l.strip_prefix(field))?;
    signature(line).time.map(|_| seconds)
}

pub fn read(repo: &Repository, id: Oid) -> Result<Commit<'_>> {
    match repo.find_commit(id) {
        Ok(commit) if in_shallow_worktree(repo) && own_parents(repo, id).is_some() => Ok(Commit::Last(commit)),
        Ok(commit) => Ok(Commit::Whole(commit)),
        Err(_) => by_hand(repo, id).map(Commit::Broken),
    }
}

pub fn exists(repo: &Repository, id: Oid) -> bool {
    read(repo, id).is_ok()
}

fn damaged(detail: impl ToString) -> Error {
    Error::new(DAMAGED).detail(detail)
}

fn by_hand(repo: &Repository, id: Oid) -> Result<Broken> {
    let odb = repo.odb()?;
    let object = odb.read(id)?;
    if object.kind() != ObjectType::Commit {
        return Err("badCommit".into());
    }
    let mut commit = parse(id, object.data()).ok_or_else(|| damaged(format!("bad commit object {id}")))?;
    if let Some(parents) = own_parents(repo, id) {
        commit.parents = parents;
    }
    Ok(commit)
}

/// Libgit2 looks for where a shallow clone ends in the folder of each worktree, and it is
/// in the one they share.
fn in_shallow_worktree(repo: &Repository) -> bool {
    repo.is_worktree() && repo.commondir().join("shallow").exists()
}

/// The parents that the repository says a commit has, if it says so: none where a shallow
/// clone ends, since they aren't here.
fn own_parents(repo: &Repository, id: Oid) -> Option<Vec<Oid>> {
    ["shallow", "info/grafts"].iter().find_map(|file| grafts(&repo.commondir().join(file))?.get(&id).cloned())
}

type Grafts = Arc<HashMap<Oid, Vec<Oid>>>;

/// What one of those files says. It is asked for every commit, so it is only read again
/// when it changes. None if there isn't one.
fn grafts(file: &Path) -> Option<Grafts> {
    type Stamp = (u64, Option<SystemTime>);
    static READ: Mutex<Vec<(PathBuf, Stamp, Grafts)>> = Mutex::new(Vec::new());
    let meta = std::fs::metadata(file).ok()?;
    let stamp = (meta.len(), meta.modified().ok());
    let mut read = READ.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((.., grafts)) = read.iter().find(|(path, of, _)| path == file && *of == stamp) {
        return Some(grafts.clone());
    }
    let text = std::fs::read_to_string(file).ok()?;
    let ids = |line: &str| line.split_whitespace().map(Oid::from_str).collect::<std::result::Result<Vec<_>, _>>().ok();
    let grafts: Grafts = Arc::new(text.lines().filter_map(ids).filter_map(|ids| Some((*ids.first()?, ids[1..].to_vec()))).collect());
    read.retain(|(path, ..)| path != file);
    read.push((file.to_path_buf(), stamp, grafts.clone()));
    if read.len() > 8 {
        read.remove(0);
    }
    Some(grafts)
}

/// Without a tree, or with a parent that isn't one, not even git takes it for a commit.
fn parse(id: Oid, data: &[u8]) -> Option<Broken> {
    let end = data.windows(2).position(|w| w == b"\n\n");
    let (header, message) = end.map_or((data, &b""[..]), |at| (&data[..at], &data[at + 2..]));
    let oid = |hex: &[u8]| std::str::from_utf8(hex).ok().filter(|hex| hex.len() == id.as_bytes().len() * 2).and_then(|hex| Oid::from_str(hex).ok());
    let mut lines = header.split(|b| *b == b'\n').peekable();
    let tree = oid(lines.next()?.strip_prefix(b"tree ")?)?;
    let mut parents = Vec::new();
    while let Some(hex) = lines.peek().and_then(|l| l.strip_prefix(b"parent ")) {
        parents.push(oid(hex)?);
        lines.next();
    }
    let rest: Vec<&[u8]> = lines.collect();
    let who = |field: &[u8]| rest.iter().find_map(|l| l.strip_prefix(field)).map(signature).unwrap_or_default();
    Some(Broken { id, tree, parents, author: who(b"author "), committer: who(b"committer "), message: String::from_utf8_lossy(message).into_owned() })
}

/// What can be told from `Name <e-mail> seconds zone`, whatever is missing.
fn signature(line: &[u8]) -> Person {
    let line = String::from_utf8_lossy(line);
    let number = |word: &str| word.strip_prefix('-').unwrap_or(word).bytes().all(|b| b.is_ascii_digit()) && word.ends_with(|c: char| c.is_ascii_digit());
    let zone = |word: &str| word.strip_prefix(['+', '-']).is_some_and(|z| z.len() == 4 && number(z));
    let (who, date) = match line.rfind('>') {
        Some(end) => (&line[..end], line[end + 1..].split_whitespace().next().filter(|word| number(word))),
        // Nothing tells where the date starts, except that it goes at the end.
        None => {
            let line = line.trim_end();
            let before = line.rsplit_once(char::is_whitespace).filter(|(_, last)| zone(last)).map_or(line, |(before, _)| before.trim_end());
            match before.rsplit_once(char::is_whitespace).filter(|(_, last)| number(last)) {
                Some((who, date)) => (who, Some(date)),
                None => (before, None),
            }
        }
    };
    let (name, email) = match who.rsplit_once('<') {
        Some(both) => both,
        None => match who.trim().rsplit_once(char::is_whitespace) {
            Some((name, email)) if email.contains('@') => (name, email),
            None if who.contains('@') => ("", who),
            _ => (who, ""),
        },
    };
    Person { name: name.trim().to_string(), email: email.trim().to_string(), time: date.and_then(|d| d.parse().ok()) }
}

// --- From a name to its commit ------------------------------------------------

/// The commit that an object is, or the one behind a tag. None if it is something else.
fn peel(repo: &Repository, mut id: Oid) -> Result<Option<Oid>> {
    let odb = repo.odb()?;
    loop {
        match odb.read_header(id)?.1 {
            ObjectType::Commit => return read(repo, id).map(|c| Some(c.id())),
            ObjectType::Tag => {
                let tag = odb.read(id)?;
                let target = tag.data().strip_prefix(b"object ").and_then(|rest| std::str::from_utf8(rest.split(|b| *b == b'\n').next()?).ok());
                id = target.and_then(|hex| Oid::from_str(hex).ok()).ok_or_else(|| damaged(format!("bad tag object {id}")))?;
            }
            _ => return Ok(None),
        }
    }
}

/// The commit a reference leads to. None if it leads to none, as a tag on a file.
pub fn of_ref(repo: &Repository, r: &Reference) -> Result<Option<Oid>> {
    if let Ok(commit) = r.peel_to_commit() {
        return Ok(Some(commit.id()));
    }
    match r.resolve().ok().and_then(|r| r.target()) {
        Some(id) => peel(repo, id),
        None => Ok(None),
    }
}

/// Where HEAD is. None if there are no commits yet, which is not the same as a branch that
/// can't be read.
pub fn head_ref(repo: &Repository) -> Result<Option<Reference<'_>>> {
    match repo.head() {
        Ok(head) => Ok(Some(head)),
        Err(e) if matches!(e.code(), ErrorCode::UnbornBranch | ErrorCode::NotFound) => Ok(None),
        Err(e) => Err(damaged(e.message())),
    }
}

/// The commit that HEAD is at. None if there isn't any yet.
pub fn head(repo: &Repository) -> Result<Option<Commit<'_>>> {
    let Some(head) = head_ref(repo)? else { return Ok(None) };
    of_ref(repo, &head)?.map(|id| read(repo, id)).transpose()
}

pub fn head_tree(repo: &Repository) -> Result<Option<Tree<'_>>> {
    head(repo)?.map(|c| c.tree(repo)).transpose()
}

/// The commit of any name that git understands. A whole SHA is always that object, as for
/// git: a branch or a tag may have been given the same name to pass for it.
pub fn find(repo: &Repository, rev: &str) -> Result<Oid> {
    if let Some(id) = Oid::from_str(rev).ok().filter(|id| id.to_string() == rev.to_lowercase()) {
        if !repo.odb()?.exists(id) {
            return Err("badCommit".into());
        }
        return peel(repo, id)?.ok_or("badCommit".into());
    }
    let e = match repo.revparse_single(rev).and_then(|o| o.peel_to_commit()) {
        Ok(commit) => return Ok(commit.id()),
        Err(e) => e,
    };
    if let Ok(r) = repo.resolve_reference_from_short_name(rev) {
        return of_ref(repo, &r)?.ok_or("badCommit".into());
    }
    if e.code() == ErrorCode::NotFound || rev.starts_with('-') {
        return Err("badCommit".into());
    }
    let id = run(repo, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")], "").map_err(|_| "badCommit")?;
    Ok(Oid::from_str(&id).map_err(|_| "badCommit")?)
}

// --- Walking ------------------------------------------------------------------

/// Run the user's git where libgit2 can't go. It sees the same history as libgit2,
/// without replaced objects, and downloads nothing.
pub fn run(repo: &Repository, args: &[&str], input: &str) -> Result<String> {
    let dir = plain(repo.path());
    let mut child = git_command(&dir)
        .args(["--git-dir", &dir, "--no-replace-objects"])
        .args(args)
        .env("GIT_NO_LAZY_FETCH", "1")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(no_git)?;
    // If it ends without reading it all, it says why itself.
    let _ = child.stdin.take().map(|mut stdin| stdin.write_all(input.as_bytes()));
    finish(child.wait_with_output()?)
}

/// `work`, or `instead` if a commit that libgit2 can't read gets in its way. An object
/// that is missing or damaged is not one of those.
fn or_git<T>(repo: &Repository, work: std::result::Result<T, git2::Error>, instead: impl FnOnce() -> Result<T>) -> Result<T> {
    match work {
        Err(e) if !matches!(e.class(), ErrorClass::Odb | ErrorClass::Zlib | ErrorClass::Os) || in_shallow_worktree(repo) => {
            instead().map_err(|e| if e.code.is_empty() { Error { code: DAMAGED, ..e } } else { e })
        }
        done => Ok(done?),
    }
}

/// What a walk leaves out, with everything before it.
#[derive(Default)]
pub struct Hidden<'a> {
    pub commits: &'a [Oid],
    /// Folders of references, such as "refs/heads".
    pub refs: &'a [&'a str],
}

/// The commits reachable from `from`, up to `limit` of them.
pub fn walk(repo: &Repository, from: &[Oid], hidden: Hidden, sort: Sort, limit: usize) -> Result<Vec<Oid>> {
    if from.is_empty() {
        return Ok(Vec::new());
    }
    let walk = || {
        let mut walk = repo.revwalk()?;
        walk.set_sorting(sort)?;
        from.iter().try_for_each(|id| walk.push(*id))?;
        hidden.commits.iter().try_for_each(|id| walk.hide(*id))?;
        hidden.refs.iter().try_for_each(|folder| walk.hide_glob(folder))?;
        walk.take(limit).collect()
    };
    or_git(repo, walk(), || {
        let mut input: String = from.iter().map(|id| format!("{id}\n")).collect();
        let mut hide = hidden.commits.to_vec();
        for folder in hidden.refs {
            // The ones that lead to nothing hide nothing.
            hide.extend(repo.references_glob(&format!("{folder}/*"))?.flatten().filter_map(|r| of_ref(repo, &r).ok().flatten()));
        }
        input.extend(hide.iter().map(|id| format!("^{id}\n")));
        let count = format!("--max-count={}", limit.min(i32::MAX as usize));
        let mut args = vec!["rev-list", "--stdin", &count];
        if sort.contains(Sort::TOPOLOGICAL) {
            args.push(if sort.contains(Sort::TIME) { "--date-order" } else { "--topo-order" });
        }
        if sort.contains(Sort::REVERSE) {
            args.push("--reverse");
        }
        let ids = run(repo, &args, &input)?;
        Ok(ids.lines().map(Oid::from_str).collect::<std::result::Result<_, _>>()?)
    })
}

/// How many commits `a` has that `b` doesn't, and the other way round.
pub fn ahead_behind(repo: &Repository, a: Oid, b: Oid) -> Result<(usize, usize)> {
    or_git(repo, repo.graph_ahead_behind(a, b), || {
        let counts = run(repo, &["rev-list", "--count", "--left-right", &format!("{a}...{b}")], "")?;
        let mut counts = counts.split_whitespace().filter_map(|n| n.parse().ok());
        counts.next().zip(counts.next()).ok_or("gitFailed".into())
    })
}

/// How far these branches are from their upstreams, as `ahead_behind`, all at once: one git
/// for each would take seconds in a repository with hundreds of them. The ones that git
/// can't count either are left out.
pub fn tracking(repo: &Repository, branches: &[String]) -> HashMap<String, (usize, usize)> {
    // Windows allows 32K characters per command.
    branches.chunks(100).flat_map(|some| tracking_of(repo, some)).collect()
}

/// Git stops at the first damaged one, so they are tried in halves to find it.
fn tracking_of(repo: &Repository, branches: &[String]) -> Vec<(String, (usize, usize))> {
    let mut args = vec!["for-each-ref", "--format=%(refname) %(upstream:track,nobracket)"];
    args.extend(branches.iter().map(String::as_str));
    let Ok(out) = run(repo, &args, "") else {
        if branches.len() < 2 {
            return Vec::new();
        }
        let (some, rest) = branches.split_at(branches.len() / 2);
        return [tracking_of(repo, some), tracking_of(repo, rest)].concat();
    };
    let counts = |line: &str| {
        let (name, counts) = line.split_once(' ').unwrap_or((line, ""));
        let count = |what: &str| counts.split(", ").find_map(|part| part.strip_prefix(what)?.trim().parse().ok()).unwrap_or(0);
        (name.to_string(), (count("ahead"), count("behind")))
    };
    out.lines().map(counts).collect()
}

pub fn merge_base(repo: &Repository, a: Oid, b: Oid) -> Result<Option<Oid>> {
    let found = match repo.merge_base(a, b) {
        Err(e) if e.code() == ErrorCode::NotFound && e.class() != ErrorClass::Odb => Ok(None),
        found => found.map(Some),
    };
    or_git(repo, found, || match run(repo, &["merge-base", &a.to_string(), &b.to_string()], "") {
        Ok(id) => Ok(Some(Oid::from_str(&id)?)),
        // It has nothing to say when there is none.
        Err(e) if e == "gitFailed" => Ok(None),
        Err(e) => Err(e),
    })
}

/// Whether `ancestor` is one of the commits before `id`.
pub fn descends(repo: &Repository, id: Oid, ancestor: Oid) -> Result<bool> {
    or_git(repo, repo.graph_descendant_of(id, ancestor), || Ok(id != ancestor && merge_base(repo, id, ancestor)? == Some(ancestor)))
}

// --- Partial clones -----------------------------------------------------------

/// In a partial clone, something that isn't here isn't missing: git downloads it the first
/// time it needs it. Reading must not go to the network on its own, so it is said as it is.
pub fn explained(dir: &str, e: Error) -> Error {
    let text = e.text().to_lowercase();
    let absent = |repo: &Repository| {
        let mut ids = text.split(|c: char| !c.is_ascii_hexdigit()).filter(|word| word.len() == 40).filter_map(|word| Oid::from_str(word).ok());
        repo.odb().is_ok_and(|odb| ids.any(|id| !odb.exists(id)))
    };
    let may_be = e.code == DAMAGED || (e.code.is_empty() && !text.is_empty());
    match Repository::open(dir) {
        Ok(repo) if may_be && is_partial(&repo) && absent(&repo) => Error { code: "notDownloaded", ..e },
        _ => e,
    }
}

pub fn is_partial(repo: &Repository) -> bool {
    let Ok(config) = repo.config().and_then(|mut c| c.snapshot()) else { return false };
    let mut found = config.get_string("extensions.partialclone").is_ok();
    if let Ok(entries) = config.entries(Some(r"^remote\..*\.promisor$")) {
        let _ = entries.for_each(|entry| found |= entry.name().is_ok_and(|name| config.get_bool(name).unwrap_or(false)));
    }
    found
}

// --- The state of the files ---------------------------------------------------

/// `Repository::statuses`, which needs to read the commit of HEAD. It fails if that one
/// or its tree is missing: without them, every file would look new.
pub fn statuses<'r>(repo: &'r Repository, opts: &mut StatusOptions) -> Result<Statuses<'r>> {
    let all = repo.statuses(Some(opts));
    let Some(id) = head_ref(repo)?.and_then(|h| h.target()) else { return Ok(all?) };
    if all.is_ok() {
        read(repo, id)?.tree(repo)?;
        return Ok(all?);
    }
    match read(repo, id)? {
        Commit::Whole(_) | Commit::Last(_) => Ok(all?),
        Commit::Broken(commit) => against(repo, opts, commit.tree),
    }
}

/// The state of the files if HEAD had this tree.
fn against<'r>(repo: &'r Repository, opts: &mut StatusOptions, tree: Oid) -> Result<Statuses<'r>> {
    // git2 has no way to say it, nor to hand over a tree of its own.
    let path = CString::new(plain(repo.path())).map_err(|e| Error::from(e.to_string()))?;
    let mut id = raw::git_oid { id: [0; raw::GIT_OID_SHA1_SIZE] };
    id.id.copy_from_slice(tree.as_bytes());
    let check = |code| if code < 0 { Err(git2::Error::last_error(code)) } else { Ok(()) };
    let (mut own, mut baseline) = (std::ptr::null_mut(), std::ptr::null_mut());
    // SAFETY: the tree lives until the statuses are read, which don't keep it, and the
    // options don't point to it any more when this ends.
    unsafe {
        let result = check(raw::git_repository_open(&mut own, path.as_ptr())).and_then(|_| check(raw::git_tree_lookup(&mut baseline, own, &id))).and_then(|_| {
            let options = opts.raw().cast_mut();
            (*options).baseline = baseline;
            let all = repo.statuses(Some(opts));
            (*opts.raw().cast_mut()).baseline = std::ptr::null_mut();
            all
        });
        raw::git_tree_free(baseline);
        raw::git_repository_free(own);
        Ok(result?)
    }
}

/// `Repository::status_file`.
pub fn status_file(repo: &Repository, file: &str) -> Result<Status> {
    let status = repo.status_file(Path::new(file));
    match head(repo) {
        Ok(Some(Commit::Broken(commit))) if status.is_err() => {
            let mut opts = StatusOptions::new();
            opts.pathspec(file).disable_pathspec_match(true).include_ignored(true).include_untracked(true).recurse_untracked_dirs(true).recurse_ignored_dirs(true).include_unmodified(true);
            let all = against(repo, &mut opts, commit.tree)?;
            all.iter().find(|e| e.path_bytes() == file.as_bytes()).map(|e| e.status()).ok_or("fileNotInHead".into())
        }
        _ => Ok(status?),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compare::{self, Mode};
    use crate::history::{self, CommitBrief};
    use crate::log::{CommitLog, RefFilter, commit_log, commit_places, refs_state};
    use crate::ops::tests::{repo, write};
    use crate::ops::{self, RebaseStep, git, git_stdin};
    use crate::preview::{self, Outcome};
    use crate::undo::{self, Action, recorded};
    use crate::worktree::{DiffOpts, DiffSource, file_changed, file_diff, head_message, stash_list, working_status};
    use crate::{git as reads, lfs, search, stash, trees};

    /// What comes after "author " and "committer ", or nothing if there isn't such a line…
    type Line = Option<&'static str>;
    /// …and the name, e-mail and date that can be read in it.
    type Known = (&'static str, &'static str, Option<i64>);

    const WELL: Line = Some("Ada <ada@example.com> 1700000000 +0000");
    const ADA: Known = ("Ada", "ada@example.com", Some(1_700_000_000));
    const UNDATED: Known = ("Ada", "ada@example.com", None);
    const NOBODY: Known = ("", "", None);

    const SHAPES: [(&str, Line, Line, Known, Known); 9] = [
        ("text-date", Some("Ada <ada@example.com> Mon Jan 1 2007"), Some("Ada <ada@example.com> Mon Jan 1 2007"), UNDATED, UNDATED),
        ("huge-date", Some("Ada <ada@example.com> 99999999999999999999999 +0000"), Some("Ada <ada@example.com> 99999999999999999999999 +0000"), UNDATED, UNDATED),
        ("no-email", Some("Ada 1700000000 +0000"), Some("Ada 1700000000 +0000"), ("Ada", "", Some(1_700_000_000)), ("Ada", "", Some(1_700_000_000))),
        ("open-email", Some("Ada <ada@example.com 1700000000 +0000"), Some("Ada ada@example.com> 1700000000 +0000"), ADA, ADA),
        ("no-author", None, WELL, NOBODY, ADA),
        ("no-committer", WELL, None, ADA, NOBODY),
        ("author-date", Some("Ada <ada@example.com> never"), WELL, UNDATED, ADA),
        // Libgit2 reads these two, with a date they don't have.
        ("only-zone", Some("Ada <ada@example.com> +0200"), Some("Ada <ada@example.com> +0200"), UNDATED, UNDATED),
        ("no-date", Some("Ada <ada@example.com>"), Some("Ada <ada@example.com>"), UNDATED, UNDATED),
    ];

    fn store(d: &str, tree: &str, parents: &[&str], (author, committer): (Line, Line), message: &str) -> String {
        let mut text = format!("tree {tree}\n");
        parents.iter().for_each(|p| text += &format!("parent {p}\n"));
        for (field, line) in [("author", author), ("committer", committer)] {
            text.extend(line.map(|line| format!("{field} {line}\n")));
        }
        text += &format!("\n{message}\n");
        git_stdin(d, &["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], text.as_bytes()).unwrap()
    }

    fn save(d: &str, file: &str, text: &str) -> String {
        write(d, file, text);
        ops::stage_all(d).unwrap();
        ops::commit(d, file, false).unwrap();
        git(d, &["rev-parse", "HEAD"]).unwrap()
    }

    struct Lab {
        d: String,
        /// The first commit, with "a.txt", and the badly written one, which adds "b.txt".
        first: String,
        bad: String,
    }

    /// first - bad ------ (last)   main; "tip" and the tags at the bad one
    ///      \- c                   side; "good" at the first one, following main
    fn lab(name: &str, lines: (Line, Line), at_head: bool) -> Lab {
        let d = repo(&format!("commits-{name}-{at_head}"));
        let first = save(&d, "a.txt", "1\n");
        write(&d, "b.txt", "b\n");
        git(&d, &["add", "b.txt"]).unwrap();
        let bad = store(&d, &git(&d, &["write-tree"]).unwrap(), &[&first], lines, "bad ñ\nsubject\n\nbody");
        // Not `git tag`: it refuses some of them.
        for name in ["refs/heads/main", "refs/heads/tip", "refs/tags/light"] {
            git(&d, &["update-ref", name, &bad]).unwrap();
        }
        let tag = format!("object {bad}\ntype commit\ntag v1\ntagger {}\n\nv1\n", lines.1.unwrap_or("Ada"));
        let tag = git_stdin(&d, &["hash-object", "-t", "tag", "-w", "--literally", "--stdin"], tag.as_bytes()).unwrap();
        git(&d, &["update-ref", "refs/tags/v1", &tag]).unwrap();
        if !at_head {
            save(&d, "a.txt", "1\n2\n");
        }
        git(&d, &["branch", "good", &first]).unwrap();
        for (key, value) in [("remote", "."), ("merge", "refs/heads/main")] {
            git(&d, &["config", &format!("branch.good.{key}"), value]).unwrap();
        }
        git(&d, &["checkout", "-q", "-b", "side", "good"]).unwrap();
        save(&d, "c.txt", "c\n");
        git(&d, &["checkout", "-q", "main"]).unwrap();
        Lab { d, first, bad }
    }

    fn whole(d: &str) -> CommitLog {
        commit_log(d, &RefFilter::default(), None, 0, usize::MAX).unwrap()
    }

    fn known(c: &CommitBrief) -> (&str, &str, Option<i64>) {
        (&c.author, &c.email, c.time)
    }

    #[test]
    fn a_badly_written_commit_is_one_more_in_every_view() {
        for ((name, author, committer, wrote, saved), at_head) in SHAPES.into_iter().flat_map(|s| [(s, false), (s, true)]) {
            let case = format!("{name}, at HEAD: {at_head}");
            let Lab { d, first, bad } = &lab(name, (author, committer), at_head);
            let expected = (wrote.0, wrote.1, saved.2);

            let log = whole(d);
            assert_eq!((log.total, log.broken.len()), (if at_head { 3 } else { 4 }, 0), "{case}");
            let row = log.commits.iter().find(|c| c.id == *bad).unwrap();
            assert_eq!((row.summary.as_str(), row.author.as_str(), row.email.as_str(), row.time), ("bad ñ subject", expected.0, expected.1, expected.2), "{case}");
            assert_eq!(row.parents, [first.clone()], "{case}");
            let mut labels: Vec<&str> = row.refs.iter().map(|r| r.name.as_str()).collect();
            labels.retain(|name| *name != "main");
            assert_eq!((labels, row.refs.iter().any(|r| r.kind == "head")), (vec!["tip", "light", "v1"], at_head), "{case}");
            let only = RefFilter { only: vec!["refs/heads/tip".into()], hidden: vec![] };
            assert_eq!(commit_log(d, &only, None, 0, 9).unwrap().total, 2, "{case}");
            let hidden = RefFilter { only: vec![], hidden: vec!["refs/heads/tip".into(), "refs/heads/side".into()] };
            assert_eq!(commit_log(d, &hidden, None, 0, 9).unwrap().total, if at_head { 2 } else { 3 }, "{case}");
            let targets = ["refs/heads/tip", "refs/tags/v1", bad, &bad[..9], if at_head { "HEAD~0" } else { "HEAD~1" }].map(String::from);
            assert!(commit_places(d, &RefFilter::default(), &log.refs, &targets).unwrap().iter().all(|p| p.as_ref().is_some_and(|p| p.id == *bad && p.index.is_some())), "{case}");

            let info = reads::repo_info(d).unwrap();
            let good = info.local_branches.iter().find(|b| b.name == "good").unwrap();
            assert_eq!((info.local_branches.len(), good.ahead, good.behind, info.changed_files), (4, 0, if at_head { 1 } else { 2 }, 0), "{case}");

            let detail = reads::commit_detail(d, bad).unwrap();
            assert_eq!((detail.message.as_str(), detail.files.len(), detail.files[0].path.as_str()), ("bad ñ\nsubject\n\nbody\n", 1, "b.txt"), "{case}");
            assert_eq!((detail.author.as_str(), detail.email.as_str(), detail.author_time), wrote, "{case}");
            assert_eq!((detail.committer.as_str(), detail.commit_time), (saved.0, saved.2), "{case}");
            assert_eq!(reads::commit_detail(d, &git(d, &["rev-parse", "main"]).unwrap()).unwrap().files.len(), 1, "{case}");
            let diff = |file: &str| file_diff(d, DiffSource::Commit, file, Some(bad), None, DiffOpts::default()).unwrap().additions;
            assert_eq!((diff("b.txt"), diff("a.txt")), (1, 0), "{case}");

            let blame = history::blame(d, "b.txt").unwrap();
            assert_eq!((blame.len(), blame[0].commit.id.as_str(), known(&blame[0].commit)), (1, bad.as_str(), expected), "{case}");
            let blame = history::blame(d, "a.txt").unwrap();
            assert_eq!(blame.iter().map(|h| (h.start, h.lines.join("|"))).collect::<Vec<_>>(), if at_head { vec![(1, "1".into())] } else { vec![(1, "1".into()), (2, "2".to_string())] }, "{case}");
            assert_eq!((history::file_history(d, "b.txt", 9).unwrap().len(), history::file_history(d, "a.txt", 9).unwrap().len()), (1, if at_head { 1 } else { 2 }), "{case}");
            assert_eq!(history::rebase_commits(d, "good").unwrap()[0].id, *bad, "{case}");
            assert_eq!(undo::reflog(d, 99).unwrap().iter().filter(|e| e.summary.is_none()).count(), 0, "{case}");

            let compared = compare::compare(d, "refs/heads/side", "refs/heads/tip", Mode::Contribution).unwrap();
            assert_eq!((compared.ancestor.as_ref(), compared.added.list.len(), compared.files.len()), (Some(first), 1, 1), "{case}");
            assert_eq!(compare::older_first(d, "tip", "good").unwrap(), [first.clone(), bad.clone()], "{case}");
            assert_eq!(preview::merge(d, "tip", "side").unwrap().outcome, Outcome::Clean, "{case}");
            assert_eq!(preview::merge(d, "main", "good").unwrap().outcome, Outcome::Forward, "{case}");
            assert_eq!(preview::movement(d, "tip", "side").unwrap(), preview::Move { gained: 1, left_out: 1, nowhere: 0 }, "{case}");

            let query = search::Query { message: "bad".into(), ..Default::default() };
            let id = search::start(d, &query).unwrap();
            let mut found = Vec::new();
            while { let next = search::next(id).unwrap(); found.extend(next.commits); !next.done } {}
            assert_eq!((found.len(), known(&found[0])), (1, expected), "{case}");
        }
    }

    #[test]
    fn the_files_are_compared_with_a_badly_written_head() {
        for (name, author, committer, ..) in SHAPES {
            let Lab { d, bad, .. } = &lab(&format!("files-{name}"), (author, committer), true);
            let status = working_status(d).unwrap();
            assert!(status.staged.is_empty() && status.unstaged.is_empty() && !status.unborn, "{name}");
            assert_eq!(head_message(d).unwrap(), "bad ñ\nsubject\n\nbody");

            git(d, &["mv", "b.txt", "new name.txt"]).unwrap();
            write(d, "a.txt", "1\nmore\n");
            write(d, "loose.txt", "loose\n");
            let status = working_status(d).unwrap();
            assert_eq!(status.staged.iter().map(|e| (e.status, e.path.as_str(), e.old_path.as_deref())).collect::<Vec<_>>(), [("renamed", "new name.txt", Some("b.txt"))], "{name}");
            assert_eq!(status.unstaged.iter().map(|e| (e.status, e.path.as_str())).collect::<Vec<_>>(), [("modified", "a.txt"), ("untracked", "loose.txt")], "{name}");
            assert_eq!(["a.txt", "loose.txt", "new name.txt"].map(|f| file_changed(d, f).unwrap()), [true; 3], "{name}");
            ops::stage_all(d).unwrap();
            let diff = file_diff(d, DiffSource::Staged, "a.txt", None, None, DiffOpts::default()).unwrap();
            assert_eq!((diff.additions, diff.deletions), (1, 0), "{name}");
            assert!(lfs::large_files(d, &[]).unwrap().files.is_empty());

            // A stash made on it, and one that is badly written itself.
            ops::stash_save(d, None, true).unwrap();
            assert!(!file_changed(d, "a.txt").unwrap(), "{name}");
            let made = &stash_list(d).unwrap()[0].id;
            let of = |what: &str| git(d, &["log", "-1", &format!("--format={what}"), made]).unwrap();
            let parents = of("%P");
            let own = store(d, &of("%T"), &parents.split(' ').collect::<Vec<_>>(), (author, committer), "my changes");
            git(d, &["stash", "store", "-m", "my changes", &own]).unwrap();
            let detail = stash::detail(d, &own).unwrap();
            assert_eq!((detail.base.as_ref(), detail.files.len(), detail.message.as_str()), (Some(bad), 3, "my changes"), "{name}");
            stash::act(d, "pop", &own).unwrap();
            assert!(file_changed(d, "a.txt").unwrap() && file_changed(d, "loose.txt").unwrap(), "{name}");
        }
    }

    fn undo_it(d: &str) {
        undo::undo(d, undo::last(d).unwrap().expect("something to undo").id).unwrap();
    }

    #[test]
    fn what_changes_the_repository_works_and_can_be_undone() {
        for (name, author, committer, ..) in [SHAPES[0], SHAPES[2], SHAPES[5]] {
            let Lab { d, bad, .. } = &lab(&format!("ops-{name}"), (author, committer), false);
            git(d, &["checkout", "-q", "side"]).unwrap();
            let before = refs_state(d).unwrap();
            let steps: [(Action, &dyn Fn() -> Result<()>); 5] = [
                (Action::Checkout { to: "tip".into() }, &|| ops::checkout(d, "tip", false)),
                (Action::Merge { target: "tip".into() }, &|| ops::merge(d, "tip", false).map(drop)),
                (Action::CherryPick { sha: bad.clone() }, &|| ops::cherry_pick(d, bad).map(drop)),
                (Action::Rebase { onto: "tip".into() }, &|| ops::rebase(d, "tip").map(drop)),
                (Action::Reset { mode: "keep".into(), sha: bad.clone() }, &|| ops::reset(d, bad, "keep")),
            ];
            for (action, work) in steps {
                recorded(d, action, work).unwrap();
                let shown = git(d, &["log", "--format=%h %s", "--stat"]).unwrap();
                assert!(std::path::Path::new(d).join("b.txt").exists(), "{name}: {shown}");
                assert!(whole(d).total >= 3, "{name}");
                undo_it(d);
                assert_eq!(refs_state(d).unwrap(), before, "{name}");
                assert!(!std::path::Path::new(d).join("b.txt").exists(), "{name}");
            }

            // A worktree that is on one that nobody else has: it says what would be lost.
            let folder = format!("{d}-tree");
            let _ = std::fs::remove_dir_all(&folder);
            git(d, &["worktree", "add", "-q", "--detach", &folder, "side"]).unwrap();
            let loose = store(d, &git(d, &["rev-parse", "side^{tree}"]).unwrap(), &["side", "tip"].map(|b| git(d, &["rev-parse", b]).unwrap()).each_ref().map(String::as_str), (author, committer), "loose");
            git(&folder, &["checkout", "-q", "--detach", &loose]).unwrap();
            let path = trees::list(d).unwrap().into_iter().find(|t| !t.main).unwrap().path;
            let loss = trees::loss(d, &[path]).unwrap();
            assert_eq!((loss.files.len(), loss.commits.list.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>()), (0, vec!["loose"]), "{name}");
        }
    }

    #[test]
    fn what_git_refuses_says_why() {
        let Lab { d, first, bad } = &lab("refused", (None, WELL), true);
        assert_eq!(ops::commit(d, "amended", true).unwrap_err(), "commitMalformed");
        let steps = [RebaseStep { sha: bad.clone(), action: "reword".into(), message: Some("new".into()) }];
        assert_eq!(ops::interactive_rebase(d, first, &steps).unwrap_err(), "commitMalformed");
        ops::sequence(d, "abort").unwrap();
        git(d, &["checkout", "-q", "side"]).unwrap();
        assert_eq!(ops::cherry_pick(d, bad).unwrap_err(), "commitMalformed");
        let Lab { d, bad, .. } = &lab("refused-date", (SHAPES[1].1, SHAPES[1].2), true);
        assert_eq!(ops::create_tag(d, "x", bad, None).unwrap_err(), "commitMalformed");
    }

    #[test]
    fn pages_with_badly_written_commits_give_the_same_as_all_at_once() {
        let d = repo("commits-pages");
        let tree = git(&d, &["write-tree"]).unwrap();
        let mut ids: Vec<String> = Vec::new();
        for i in 0..60usize {
            let parents: Vec<&str> = match i {
                0 => vec![],
                // Merges, with the badly written one on either side.
                _ if i % 7 == 0 => vec![&ids[i - 1], &ids[i - 4]],
                _ => vec![&ids[i - 1 - i % 3 % i]],
            };
            let (_, author, committer, ..) = SHAPES[i % SHAPES.len()];
            let lines = if i % 5 == 0 { (author, committer) } else { (WELL, WELL) };
            let id = store(&d, &tree, &parents, lines, &format!("c{i}"));
            ids.push(id);
        }
        for (i, id) in ids.iter().enumerate().skip(50) {
            git(&d, &["update-ref", &format!("refs/heads/b{i}"), id]).unwrap();
        }
        let json = |log: &CommitLog| log.commits.iter().map(|c| serde_json::to_string(c).unwrap()).collect::<Vec<_>>();
        let all = whole(&d);
        let ids = git(&d, &["rev-list", "--branches"]).unwrap();
        assert_eq!(all.total, ids.lines().count());
        for (at, commit) in all.commits.iter().enumerate() {
            assert!(commit.parents.iter().all(|p| all.commits[at + 1..].iter().any(|c| c.id == *p)), "children go first");
        }
        for size in [1, 7, 25] {
            let first = commit_log(&d, &RefFilter::default(), None, 0, size).unwrap();
            let mut rows = json(&first);
            while rows.len() < first.total {
                rows.extend(json(&commit_log(&d, &RefFilter::default(), Some(&first.refs), rows.len(), size).unwrap()));
            }
            assert_eq!(rows, json(&all), "{size} at a time");
        }
    }

    #[test]
    fn a_shallow_clone_ends_where_it_says() {
        let Lab { d, bad, .. } = &lab("shallow", (SHAPES[0].1, SHAPES[0].2), false);
        std::fs::write(Path::new(d).join(".git/shallow"), format!("{bad}\n")).unwrap();
        git(d, &["update-ref", "-d", "refs/heads/side"]).unwrap();
        git(d, &["update-ref", "-d", "refs/heads/good"]).unwrap();
        let log = whole(d);
        assert_eq!((log.total, log.commits[1].parents.len()), (2, 0));
        assert_eq!(reads::commit_detail(d, bad).unwrap().files.len(), 2);
    }

    fn object(d: &str, id: &str) -> std::path::PathBuf {
        Path::new(d).join(".git/objects").join(&id[..2]).join(&id[2..])
    }

    #[test]
    fn a_damaged_repository_says_so() {
        let sample = |name: &str| {
            let d = repo(&format!("commits-damaged-{name}"));
            let ids = ["1", "2", "3"].map(|text| save(&d, "a.txt", text));
            git(&d, &["branch", "old", "HEAD~1"]).unwrap();
            git(&d, &["checkout", "-q", "-b", "other", "HEAD~2"]).unwrap();
            let own = save(&d, "b.txt", "b");
            git(&d, &["checkout", "-q", "main"]).unwrap();
            (d, ids, own)
        };
        let failure = |d: &str| commit_log(d, &RefFilter::default(), None, 0, 9).map(|log| log.total).unwrap_err();

        // Missing in the middle.
        let (d, ids, _) = sample("middle");
        std::fs::remove_file(object(&d, &ids[1])).unwrap();
        assert_eq!(failure(&d), DAMAGED);
        assert!(failure(&d).text().contains(&ids[1]), "{}", failure(&d));
        // Its first parent is gone: it isn't a commit that adds everything.
        assert_eq!(reads::commit_detail(&d, &ids[2]).err().unwrap(), DAMAGED);
        assert!(file_diff(&d, DiffSource::Commit, "a.txt", Some(&ids[2]), None, DiffOpts::default()).is_err_and(|e| e == DAMAGED));
        assert_eq!(history::file_history(&d, "a.txt", 9).unwrap_err(), DAMAGED);
        assert_eq!(compare::compare(&d, "other", "main", Mode::Direct).err().unwrap(), DAMAGED);

        // The same next to one that is only badly written.
        let (d, ids, _) = sample("both");
        let bad = store(&d, &git(&d, &["rev-parse", "main^{tree}"]).unwrap(), &[&ids[2]], (SHAPES[0].1, SHAPES[0].2), "bad");
        git(&d, &["update-ref", "refs/heads/main", &bad]).unwrap();
        std::fs::remove_file(object(&d, &ids[0])).unwrap();
        assert_eq!(failure(&d), DAMAGED);

        // The tip of a branch that isn't the current one: the rest can be seen.
        let (d, _, own) = sample("tip");
        let kept = std::fs::read(object(&d, &own)).unwrap();
        std::fs::remove_file(object(&d, &own)).unwrap();
        let log = whole(&d);
        assert_eq!((log.total, log.broken.as_slice()), (3, ["refs/heads/other".to_string()].as_slice()));
        assert_eq!(compare::compare(&d, "main", "refs/heads/other", Mode::Direct).err().unwrap(), DAMAGED);
        // Once it is back, so is the branch.
        std::fs::write(object(&d, &own), kept).unwrap();
        assert_ne!(refs_state(&d).unwrap(), log.refs);
        assert_eq!((whole(&d).total, whole(&d).broken.len()), (4, 0));
        // A tag on a file leads to no commit, and nothing is wrong with it.
        git(&d, &["tag", "file", "HEAD:a.txt"]).unwrap();
        assert!(whole(&d).broken.is_empty());

        // The one of HEAD: it isn't a new repository with everything to be committed.
        let (d, ids, _) = sample("head");
        std::fs::remove_file(object(&d, &ids[2])).unwrap();
        assert_eq!(refs_state(&d).unwrap_err(), DAMAGED);
        assert_eq!(working_status(&d).err().unwrap(), DAMAGED);

        // Something else in its place.
        let (d, ids, own) = sample("swapped");
        std::fs::remove_file(object(&d, &ids[1])).unwrap();
        std::fs::copy(object(&d, &own), object(&d, &ids[1])).unwrap();
        assert_eq!(failure(&d), DAMAGED);
        let (d, ids, _) = sample("garbage");
        std::fs::remove_file(object(&d, &ids[1])).unwrap();
        std::fs::write(object(&d, &ids[1]), "nothing").unwrap();
        assert_eq!(failure(&d), DAMAGED);

        // References that a power cut left empty.
        let (d, ..) = sample("refs");
        std::fs::write(Path::new(&d).join(".git/refs/heads/other"), "").unwrap();
        std::fs::write(Path::new(&d).join(".git/refs/heads/.DS_Store"), "x").unwrap();
        let log = whole(&d);
        assert_eq!((log.total, log.broken), (3, vec!["refs/heads/other".to_string()]));
        // The current one: it doesn't look like a repository without commits.
        std::fs::write(Path::new(&d).join(".git/refs/heads/main"), "").unwrap();
        assert_eq!((refs_state(&d).unwrap_err(), working_status(&d).err().unwrap().code), (damaged(refs_state(&d).unwrap_err().text()), DAMAGED));
    }

    #[test]
    fn a_name_cant_pass_for_a_sha() {
        let Lab { d, first, bad } = &lab("shadow", (SHAPES[0].1, SHAPES[0].2), true);
        git(d, &["switch", "-q", "side"]).unwrap();
        for place in ["refs/tags", "refs/heads"] {
            git(d, &["update-ref", &format!("{place}/{bad}"), first]).unwrap();
        }
        let repo = Repository::open(d).unwrap();
        assert_eq!(find(&repo, bad).unwrap().to_string(), *bad);
        assert_eq!(find(&repo, &"1".repeat(40)).unwrap_err(), "badCommit");
        assert_eq!(compare::compare(d, "good", bad, Mode::Direct).unwrap().to.id, *bad);
        assert_eq!(preview::movement(d, "side", bad).unwrap().gained, 1);

        // The bad commit brings "b.txt", and here it is a file that git doesn't know.
        write(d, "b.txt", "mine\n");
        recorded(d, Action::Reset { mode: "hard".into(), sha: bad.clone() }, || ops::reset(d, bad, "hard")).unwrap();
        assert_eq!(std::fs::read_to_string(Path::new(d).join("b.txt")).unwrap(), "b\n");
        undo_it(d);
        assert_eq!(std::fs::read_to_string(Path::new(d).join("b.txt")).unwrap(), "mine\n");
        std::fs::remove_file(Path::new(d).join("b.txt")).unwrap();

        ops::restore_file(d, bad, "b.txt").unwrap();
        assert!(Path::new(d).join("b.txt").exists());
        std::fs::remove_file(Path::new(d).join("b.txt")).unwrap();
        ops::checkout_commit(d, bad).unwrap();
        assert_eq!(git(d, &["rev-parse", "HEAD"]).unwrap(), *bad);

        // New branches, and ones that move or come back.
        git(d, &["switch", "-q", "side"]).unwrap();
        let at = |name: &str| git(d, &["rev-parse", &format!("refs/heads/{name}")]).unwrap();
        ops::create_branch(d, "new", Some(bad), false).unwrap();
        ops::create_branch(d, "here", Some(bad), true).unwrap();
        let folder = format!("{d}-tree");
        let _ = std::fs::remove_dir_all(&folder);
        trees::create(d, &folder, &trees::Source::NewBranch { name: "there".into(), start: Some(bad.clone()) }).unwrap();
        assert_eq!(["new", "here", "there"].map(at), [bad, bad, bad].map(String::clone));
        recorded(d, Action::DeleteBranch { name: "new".into() }, || ops::delete_branch(d, "new", true)).unwrap();
        undo_it(d);
        assert_eq!(at("new"), *bad);
        recorded(d, Action::MoveBranch { name: "new".into(), to: first.clone() }, || ops::move_branch(d, "new", bad, first)).unwrap();
        undo_it(d);
        assert_eq!(at("new"), *bad);
        ops::move_branch(d, "good", first, bad).unwrap();
        assert_eq!(at("good"), *bad);
    }

    #[test]
    fn a_replaced_commit_promises_no_undo() {
        let Lab { d, first, bad } = &lab("replaced", (WELL, WELL), true);
        git(d, &["switch", "-q", "side"]).unwrap();
        // For git, the first commit is now the one that has "b.txt".
        git(d, &["replace", first, bad]).unwrap();
        assert_eq!(whole(d).total, 3);
        write(d, "b.txt", "mine\n");
        recorded(d, Action::Reset { mode: "hard".into(), sha: first.clone() }, || ops::reset(d, first, "hard")).unwrap();
        assert!(undo::last(d).unwrap().is_none());

        let can = |planned| undo::can_undo(d, planned).unwrap();
        use undo::Planned::{DeleteBranch, MoveBranch, Reset};
        assert!(!can(Reset { mode: "keep".into(), sha: bad.clone() }));
        assert!(!can(MoveBranch { name: "side".into(), to: bad.clone() }));
        // What moves no file goes on as ever.
        assert!(can(DeleteBranch { name: "tip".into() }) && can(MoveBranch { name: "tip".into(), to: first.clone() }));
        recorded(d, Action::DeleteBranch { name: "tip".into() }, || ops::delete_branch(d, "tip", true)).unwrap();
        undo_it(d);
        assert_eq!(git(d, &["rev-parse", "refs/heads/tip"]).unwrap(), *bad);
        write(d, "new.txt", "new\n");
        ops::stage_all(d).unwrap();
        recorded(d, Action::Commit, || ops::commit(d, "new", false)).unwrap();
        undo_it(d);
        assert!(working_status(d).unwrap().staged.iter().any(|e| e.path == "new.txt"));

        git(d, &["replace", "-d", first]).unwrap();
        assert!(can(MoveBranch { name: "side".into(), to: bad.clone() }));
    }

    /// A clone of a repository with three commits of "a.txt", with a folder in the first.
    fn clone_of(name: &str, options: &[&str]) -> (String, [String; 3]) {
        let source = repo(&format!("commits-source-{name}"));
        std::fs::create_dir(Path::new(&source).join("folder")).unwrap();
        write(&source, "folder/b.txt", "b\n");
        let ids = ["1\n", "1\n2\n", "1\n2\n3\n"].map(|text| save(&source, "a.txt", text));
        git(&source, &["config", "uploadpack.allowFilter", "true"]).unwrap();
        let d = format!("{source}-clone");
        let _ = std::fs::remove_dir_all(&d);
        let address = if options.contains(&"--shared") { source.clone() } else if cfg!(windows) { format!("file:///{}", source.replace('\\', "/")) } else { format!("file://{source}") };
        git(&source, &[&["clone", "-q"], options, &[&address, &d]].concat()).unwrap();
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false")] {
            git(&d, &["config", key, value]).unwrap();
        }
        (d, ids)
    }

    #[test]
    fn a_worktree_of_a_shallow_clone_ends_where_it_does() {
        let (d, ids) = clone_of("shallow", &["--depth=2"]);
        let folder = format!("{d}-tree");
        let _ = std::fs::remove_dir_all(&folder);
        git(&d, &["worktree", "add", "-q", "-b", "other", &folder]).unwrap();
        for dir in [&d, &folder] {
            let log = whole(dir);
            assert_eq!((log.total, log.commits[1].parents.len()), (2, 0), "{dir}");
            assert_eq!(reads::commit_detail(dir, &ids[1]).unwrap().files.len(), 2, "{dir}");
            assert_eq!(file_diff(dir, DiffSource::Commit, "a.txt", Some(&ids[1]), None, DiffOpts::default()).unwrap().additions, 2, "{dir}");
            assert_eq!(history::file_history(dir, "a.txt", 9).unwrap().len(), 2, "{dir}");
            assert_eq!(history::blame(dir, "a.txt").unwrap().len(), 2, "{dir}");
            assert_eq!(compare::compare(dir, &ids[1], "HEAD", Mode::Contribution).unwrap().added.list.len(), 1, "{dir}");
        }
        save(&folder, "c.txt", "c\n");
        assert_eq!(preview::merge(&folder, "other", "main").unwrap().outcome, Outcome::Forward);
        assert_eq!(whole(&folder).total, 3);

        // It is noticed when the clone goes deeper.
        git(&d, &["fetch", "-q", "--unshallow"]).unwrap();
        assert_eq!(whole(&folder).total, 4);
        assert_eq!(reads::commit_detail(&folder, &ids[1]).unwrap().files.len(), 1);
    }

    #[test]
    fn many_ends_of_a_shallow_clone_are_read_once() {
        let d = repo("commits-ends");
        let id = |i: usize| Oid::hash_object(ObjectType::Blob, i.to_string().as_bytes()).unwrap();
        let ends: String = (0..1000).map(|i| format!("{}\n", id(i))).collect();
        std::fs::write(Path::new(&d).join(".git/shallow"), ends).unwrap();
        let repo = Repository::open(&d).unwrap();
        let file = repo.commondir().join("shallow");
        let first = grafts(&file).unwrap();
        assert!(Arc::ptr_eq(&first, &grafts(&file).unwrap()));
        assert_eq!((own_parents(&repo, id(999)), own_parents(&repo, id(1000))), (Some(vec![]), None));
        std::fs::write(&file, format!("{}\n", id(1000))).unwrap();
        assert_eq!((own_parents(&repo, id(999)), own_parents(&repo, id(1000))), (None, Some(vec![])));
        std::fs::remove_file(&file).unwrap();
        assert_eq!(own_parents(&repo, id(1000)), None);
    }

    #[test]
    fn what_a_partial_clone_has_not_downloaded_is_not_damage() {
        let said = |d: &str, e: Error| {
            let e = explained(d, e);
            assert_eq!(e, "notDownloaded");
        };
        let diff = |d: &str, id: &str| file_diff(d, DiffSource::Commit, "a.txt", Some(id), None, DiffOpts::default());
        let (d, ids) = clone_of("blobs", &["--filter=blob:none"]);
        assert_eq!((whole(&d).total, history::file_history(&d, "a.txt", 9).unwrap().len()), (3, 3));
        assert!(working_status(&d).unwrap().staged.is_empty());
        assert_eq!(reads::commit_detail(&d, &ids[1]).unwrap().files.len(), 1);
        said(&d, diff(&d, &ids[1]).err().unwrap());
        said(&d, history::blame(&d, "a.txt").err().unwrap());
        // Nothing has gone to the network, and what git brings is seen.
        git(&d, &["show", &ids[1]]).unwrap();
        assert_eq!(diff(&d, &ids[1]).unwrap().additions, 1);

        let (d, ids) = clone_of("trees", &["--filter=tree:0"]);
        assert_eq!(whole(&d).total, 3);
        assert!(working_status(&d).unwrap().staged.is_empty());
        said(&d, reads::commit_detail(&d, &ids[2]).err().unwrap());
        said(&d, history::file_history(&d, "a.txt", 9).err().unwrap());

        // What is here and can't be read is damaged, also in one of these.
        assert_eq!(explained(&d, damaged(format!("bad commit object {}", ids[1]))), DAMAGED);
        // And in a whole repository nothing is left to download.
        let (d, ids) = clone_of("whole", &[]);
        assert_eq!(explained(&d, damaged(format!("no match for id ({})", ids[1].replace(['0', '1'], "2")))), DAMAGED);
    }

    #[test]
    fn without_the_tree_of_head_nothing_looks_new() {
        let d = repo("commits-tree");
        save(&d, "a.txt", "a\n");
        std::fs::remove_file(object(&d, &git(&d, &["rev-parse", "HEAD^{tree}"]).unwrap())).unwrap();
        assert_eq!(working_status(&d).err().unwrap(), DAMAGED);
    }

    #[test]
    fn counts_many_branches_at_once() {
        let Lab { d, bad, .. } = &lab("branches", (SHAPES[0].1, SHAPES[0].2), false);
        let mut config = String::new();
        for i in 0..250 {
            std::fs::write(Path::new(d).join(format!(".git/refs/heads/n{i}")), format!("{bad}\n")).unwrap();
            config += &format!("[branch \"n{i}\"]\n\tremote = .\n\tmerge = refs/heads/side\n");
        }
        let file = Path::new(d).join(".git/config");
        std::fs::write(&file, std::fs::read_to_string(&file).unwrap() + &config).unwrap();
        let before = std::time::Instant::now();
        let info = reads::repo_info(d).unwrap();
        println!("250 branches: {:?}", before.elapsed());
        assert!(info.local_branches.iter().filter(|b| b.name.starts_with('n')).all(|b| (b.ahead, b.behind) == (1, 1)));
        assert_eq!(info.local_branches.len(), 254);

        // Two that are damaged don't spoil the rest.
        let tree = git(d, &["rev-parse", "main^{tree}"]).unwrap();
        for name in ["n7", "n180"] {
            let gone = store(d, &tree, &[&"1".repeat(40)], (WELL, WELL), name);
            std::fs::write(Path::new(d).join(format!(".git/refs/heads/{name}")), format!("{gone}\n")).unwrap();
        }
        let info = reads::repo_info(d).unwrap();
        assert_eq!(info.local_branches.iter().filter(|b| b.name.starts_with('n') && (b.ahead, b.behind) == (1, 1)).count(), 248);
    }

    #[test]
    fn other_kinds_of_repositories() {
        // With the objects somewhere else.
        let (d, ids) = clone_of("shared", &["--shared"]);
        assert_eq!((whole(&d).total, reads::commit_detail(&d, &ids[0]).unwrap().files.len()), (3, 2));
        assert!(working_status(&d).unwrap().staged.is_empty());
        // With that place gone, it says so.
        let source = d.strip_suffix("-clone").unwrap();
        let _ = std::fs::remove_dir_all(format!("{source}-moved"));
        std::fs::rename(source, format!("{source}-moved")).unwrap();
        assert_eq!(refs_state(&d).unwrap_err(), DAMAGED);

        let d = repo("commits-sha256");
        std::fs::remove_dir_all(Path::new(&d).join(".git")).unwrap();
        git(&d, &["init", "-q", "--object-format=sha256"]).unwrap();
        for e in [refs_state(&d).unwrap_err(), reads::repo_info(&d).err().unwrap(), working_status(&d).err().unwrap()] {
            assert_eq!(e, "repoFormat");
        }
    }

    #[test]
    fn reads_what_there_is_in_a_signature() {
        for (line, name, email, time) in [
            ("Ada Lovelace <ada@example.com> 12 +0000", "Ada Lovelace", "ada@example.com", Some(12)),
            ("Ada <ada@example.com> -12 +0000", "Ada", "ada@example.com", Some(-12)),
            ("Ada <a<b@example.com>> 12", "Ada <a", "b@example.com>", Some(12)),
            ("Ada ada@example.com 12 +0000", "Ada", "ada@example.com", Some(12)),
            ("ada@example.com> 12 +0000", "", "ada@example.com", Some(12)),
            ("Ada 2", "Ada", "", Some(2)),
            ("<> 5 +0000", "", "", Some(5)),
            ("Ada Lovelace", "Ada Lovelace", "", None),
            ("Ada <ada@example.com> 12abc +0000", "Ada", "ada@example.com", None),
            ("> <", "", "", None),
            ("", "", "", None),
        ] {
            assert_eq!(signature(line.as_bytes()), Person { name: name.into(), email: email.into(), time }, "{line}");
        }
        let tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        let parsed = |text: String| parse(Oid::from_str(tree).unwrap(), text.as_bytes());
        assert!(parsed(format!("tree {tree}")).is_some_and(|c| c.message.is_empty() && c.author == Person::default()));
        for text in [String::new(), format!("parent {tree}\n"), format!("tree {}\n", &tree[..10]), format!("tree {tree}\nparent x\n\nmessage")] {
            assert!(parsed(text.clone()).is_none(), "{text}");
        }
    }
}
