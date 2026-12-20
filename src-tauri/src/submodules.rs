//! Submodules: what state each one is in, the operations on them, and keeping
//! them in step when the repository around them moves to another commit.
//!
//! `git switch`, `git merge` and friends change the commit a repository records
//! for a submodule but leave the submodule's folder where it was, so the next
//! `git add -A` would quietly commit the old version back. `following` closes that
//! gap, and only for submodules where moving loses nothing.

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use git2::{Delta, DiffDelta, DiffFile, FileMode, Index, Oid, Repository, Sort, StatusOptions};
use serde::Serialize;

use crate::commits::{self, Hidden};
use crate::error::{Error, Result};
use crate::history::{self, CommitBrief};
use crate::lfs::{self, Left};
use crate::ops::{self, git};
use crate::progress;

/// Mode git gives a submodule in its trees and index.
const GITLINK: u32 = 0o160000;
const MAX_COMMITS: usize = 100;

fn err(e: git2::Error) -> Error {
    e.into()
}

fn workdir(repo: &Repository) -> Result<PathBuf> {
    Ok(repo.workdir().ok_or("noWorkdir")?.to_path_buf())
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// Not downloaded.
    Missing,
    /// At the commit this repository records.
    Current,
    /// At another commit.
    Moved,
    /// A merge left two candidate commits.
    Conflicted,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleInfo {
    pub name: String,
    pub path: String,
    /// `None` when `.gitmodules` has no entry for it.
    pub url: Option<String>,
    /// The commit this repository records for it (in the index).
    pub recorded: Option<String>,
    pub checked_out: Option<String>,
    /// The branch checked out inside it, or `None` when its HEAD is detached.
    pub branch: Option<String>,
    pub state: State,
    /// Uncommitted changes inside it, new files included.
    pub dirty: bool,
    /// Commits inside it that no branch, remote branch or tag holds.
    pub loose_commits: usize,
}

/// Uncommitted changes in a repository, new files and nested submodules included.
pub fn is_dirty(repo: &Repository) -> bool {
    let mut opts = StatusOptions::new();
    opts.include_untracked(true).include_ignored(false);
    // If there is no telling, what is in it must not be taken for disposable.
    commits::statuses(repo, &mut opts).map(|s| !s.is_empty()).unwrap_or(!repo.is_bare())
}

pub fn head_id(repo: &Repository) -> Option<Oid> {
    repo.head().ok()?.target()
}

/// Commits that only a detached HEAD holds: moving away from them loses track of them.
fn loose_commits(repo: &Repository) -> usize {
    if !repo.head_detached().unwrap_or(false) {
        return 0;
    }
    let Some(head) = head_id(repo) else { return 0 };
    let held = Hidden { refs: &["refs/heads", "refs/remotes", "refs/tags"], ..Default::default() };
    // If there is no telling, better to keep it.
    commits::walk(repo, &[head], held, Sort::NONE, MAX_COMMITS).map_or(1, |ids| ids.len())
}

/// How to settle a submodule in conflict, until the app can do it by itself.
pub const CONFLICT_HELP: &str = "submoduleConflict";

/// The submodules in conflict: each side of the merge leaves them at another commit.
fn conflicts(index: &Index) -> Vec<String> {
    let Ok(all) = index.conflicts() else { return Vec::new() };
    all.flatten()
        .filter_map(|c| [c.our, c.their, c.ancestor].into_iter().flatten().find(|e| e.mode == GITLINK))
        .map(|e| String::from_utf8_lossy(&e.path).into_owned())
        .collect()
}

pub fn in_conflict(repo: &Repository, path: &str) -> bool {
    repo.index().is_ok_and(|i| conflicts(&i).iter().any(|p| p == path))
}

pub fn list(dir: &str) -> Result<Vec<SubmoduleInfo>> {
    let repo = Repository::open(dir).map_err(err)?;
    if repo.is_bare() {
        return Ok(Vec::new());
    }
    let root = workdir(&repo)?;
    let index = repo.index().map_err(err)?;

    // path → recorded commit, or None while it is in conflict.
    let mut links: Vec<(String, Option<Oid>)> = index
        .iter()
        .filter(|e| e.mode == GITLINK && (e.flags >> 12) & 3 == 0)
        .map(|e| (String::from_utf8_lossy(&e.path).into_owned(), Some(e.id)))
        .collect();
    links.extend(conflicts(&index).into_iter().map(|path| (path, None)));
    if links.is_empty() {
        return Ok(Vec::new());
    }
    links.sort();

    let configured = repo.submodules().unwrap_or_default();
    let mut out = Vec::with_capacity(links.len());
    for (path, recorded) in links {
        let config = configured.iter().find(|s| s.path() == Path::new(&path));
        let sub = Repository::open(root.join(&path)).ok();
        let checked_out = sub.as_ref().and_then(head_id);
        let state = match (recorded, checked_out) {
            (None, _) => State::Conflicted,
            (_, None) => State::Missing,
            (Some(r), Some(c)) if r == c => State::Current,
            _ => State::Moved,
        };
        let branch = sub
            .as_ref()
            .and_then(|s| s.head().ok())
            .filter(|h| h.is_branch())
            .and_then(|h| h.shorthand().ok().map(str::to_string));
        out.push(SubmoduleInfo {
            name: config.and_then(|s| s.name().ok()).unwrap_or(&path).to_string(),
            url: config.and_then(|s| s.url().ok().flatten()).map(str::to_string),
            recorded: recorded.map(|o| o.to_string()),
            checked_out: checked_out.map(|o| o.to_string()),
            branch,
            state,
            dirty: checked_out.is_some() && sub.as_ref().is_some_and(is_dirty),
            loose_commits: sub.as_ref().map(loose_commits).unwrap_or(0),
            path,
        });
    }
    Ok(out)
}

// --- What changed ------------------------------------------------------------

/// The change of a submodule as it shows in a list of changed files.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleChange {
    pub from: Option<String>,
    pub to: Option<String>,
    pub dirty: bool,
    /// Another repository that `.gitmodules` doesn't list: staging it would
    /// record a commit nobody else can find.
    pub foreign: bool,
}

/// Whether `.gitmodules` has an entry with a URL for `path`.
fn is_listed(repo: &Repository, path: &str) -> bool {
    repo.submodules()
        .map(|all| all.iter().any(|s| s.path() == Path::new(path) && s.url().ok().flatten().is_some()))
        .unwrap_or(false)
}

/// The submodule change behind a delta, or `None` if it is about a file.
/// `in_workdir`: the new side is the working directory, not the index or a commit.
pub fn change(repo: &Repository, delta: &DiffDelta, in_workdir: bool) -> Option<SubmoduleChange> {
    let id = |f: &DiffFile| (f.mode() == FileMode::Commit && !f.id().is_zero()).then(|| f.id().to_string());
    let (old, new) = (delta.old_file(), delta.new_file());
    let side = if delta.status() == Delta::Deleted { &old } else { &new };
    let path = side.path()?.to_string_lossy().into_owned();
    // libgit2 reports an untracked repository as a plain folder, "vendor/lib/".
    let untracked_repo = delta.status() == Delta::Untracked && path.ends_with('/');
    if side.mode() != FileMode::Commit && !untracked_repo {
        return None;
    }
    if !in_workdir {
        return Some(SubmoduleChange { from: id(&old), to: id(&new), dirty: false, foreign: false });
    }
    let path = path.trim_end_matches('/').to_string();
    let sub = repo.workdir().and_then(|w| Repository::open(w.join(&path)).ok());
    if untracked_repo && sub.is_none() {
        return None;
    }
    Some(SubmoduleChange {
        from: id(&old),
        to: sub.as_ref().and_then(head_id).map(|o| o.to_string()),
        dirty: sub.as_ref().is_some_and(is_dirty),
        foreign: delta.status() == Delta::Untracked && !is_listed(repo, &path),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleDiff {
    #[serde(flatten)]
    pub change: SubmoduleChange,
    /// Commits that `to` has and `from` doesn't, newest first.
    pub added: Vec<CommitBrief>,
    /// Commits that `from` has and `to` doesn't, newest first.
    pub removed: Vec<CommitBrief>,
    /// False when the commits can't be read: not downloaded, or some are missing.
    pub known: bool,
}

/// Commits reachable from `to` but not from `from`.
fn commits_between(repo: &Repository, from: Oid, to: Oid) -> Option<Vec<CommitBrief>> {
    let ids = commits::walk(repo, &[to], Hidden { commits: &[from], ..Default::default() }, Sort::TOPOLOGICAL | Sort::TIME, MAX_COMMITS).ok()?;
    ids.into_iter().map(|id| Some(history::brief(&commits::read(repo, id).ok()?))).collect()
}

/// `change` with the commits behind it, read from the submodule at `path`.
pub fn diff(root: &Path, path: &str, change: SubmoduleChange) -> SubmoduleDiff {
    let oid = |s: &Option<String>| s.as_deref().and_then(|s| Oid::from_str(s).ok());
    let commits = match (oid(&change.from), oid(&change.to)) {
        (Some(from), Some(to)) if from != to => Repository::open(root.join(path))
            .ok()
            .and_then(|sub| Some((commits_between(&sub, from, to)?, commits_between(&sub, to, from)?))),
        _ => Some((Vec::new(), Vec::new())),
    };
    let known = commits.is_some();
    let (added, removed) = commits.unwrap_or_default();
    SubmoduleDiff { change, added, removed, known }
}

// --- Operations --------------------------------------------------------------

/// Paths in `list` are relative to the repository's root, so git has to run there.
fn root_of(dir: &str) -> Result<String> {
    let repo = Repository::open(dir).map_err(err)?;
    Ok(workdir(&repo)?.to_string_lossy().into_owned())
}

fn sub_dir(root: &str, path: &str) -> String {
    Path::new(root).join(path).to_string_lossy().into_owned()
}

pub fn add(dir: &str, url: &str, path: &str, branch: Option<&str>) -> Result<()> {
    let (url, path) = (url.trim(), path.trim().trim_matches('/'));
    if url.is_empty() || path.is_empty() {
        return Err("submoduleEmpty".into());
    }
    let mut args = vec!["submodule", "add", "--progress"];
    if let Some(b) = branch.map(str::trim).filter(|b| !b.is_empty()) {
        args.extend(["-b", b]);
    }
    args.extend(["--", url, path]);
    // Cancelled, it could leave the submodule listed but not added.
    progress::no_way_back()?;
    progress::git(&root_of(dir)?, &args).map(drop)
}

/// Download the given submodules (all of them if `paths` is empty), with the
/// submodules inside them, and check out the commits this repository records.
pub fn update(dir: &str, paths: &[String]) -> Result<()> {
    let root = root_of(dir)?;
    let targets = list(dir)?
        .into_iter()
        .filter(|s| s.state != State::Conflicted && if paths.is_empty() { s.url.is_some() } else { paths.contains(&s.path) });
    // One at a time: given them all, git stops at the first it can't download.
    let failed: Vec<(String, Error)> = targets
        .filter_map(|s| {
            let e = download(dir, &root, &s).err()?;
            Some((s.path, e))
        })
        .collect();
    if let Some((_, e)) = failed.iter().find(|(_, e)| *e == progress::CANCELLED || *e == "cancelledLeftovers") {
        return Err(e.clone());
    }
    // They usually fail for the same reason, such as the credentials.
    let Some((_, first)) = failed.first() else { return Ok(()) };
    let all: Vec<String> = failed.iter().map(|(path, e)| format!("{path}: {}", e.text())).collect();
    Err(Error::new(first.code).detail(all.join("\n\n")))
}

/// Bring one submodule to its recorded commit. What can be cancelled is the download,
/// and not moving one that is already here to another commit.
fn download(dir: &str, root: &str, s: &SubmoduleInfo) -> Result<()> {
    let args = ["submodule", "update", "--progress", "--init", "--recursive", "--", &s.path];
    let folder = Path::new(root).join(&s.path);
    if s.state != State::Missing {
        let recorded = s.recorded.as_deref().and_then(|id| Oid::from_str(id).ok());
        if recorded.is_some_and(|id| Repository::open(&folder).is_ok_and(|r| !commits::exists(&r, id))) {
            fetch(&folder)?;
        }
        return progress::in_one_go(|| progress::git(root, &args)).map(drop);
    }
    // Git keeps its repository here, also from an earlier download.
    let stored = Repository::open(dir)?.path().join("modules").join(&s.name);
    let is_empty = !folder.exists() || std::fs::read_dir(&folder).is_ok_and(|mut d| d.next().is_none());
    if stored.exists() || !is_empty {
        return progress::in_one_go(|| progress::git(root, &args)).map(drop);
    }
    let settings = ["url", "active"].map(|key| format!("submodule.{}.{key}", s.name));
    let new_settings: Vec<&String> = settings.iter().filter(|key| git(root, &["config", "--local", "--get", key]).is_err()).collect();
    let result = progress::git(root, &args);
    if result.as_ref().is_err_and(|e| *e == progress::CANCELLED) {
        // As it was: with its URL in the settings, it would be downloaded by itself later on.
        for key in new_settings {
            let _ = git(root, &["config", "--local", "--unset", key]);
        }
        if !(ops::clear(&folder, false) & ops::clear(&stored, true)) {
            return Err(Error::new("cancelledLeftovers").with("path", &s.path));
        }
    }
    result.map(drop)
}

/// Ahead of `git submodule update`, which then finds everything here. If it fails, that
/// command has another way to get the commit, and explains the error better.
fn fetch(sub: &Path) -> Result<()> {
    match progress::git(&sub.to_string_lossy(), &["fetch", "--progress"]) {
        Err(e) if e == progress::CANCELLED => Err(e),
        _ => Ok(()),
    }
}

/// Move a submodule to the latest commit of its remote branch.
pub fn latest(dir: &str, path: &str) -> Result<()> {
    let root = root_of(dir)?;
    let sub = sub_dir(&root, path);
    if Repository::open(&sub).is_ok() {
        fetch(Path::new(&sub))?;
    }
    progress::no_way_back()?;
    progress::git(&root, &["submodule", "update", "--progress", "--init", "--remote", "--", path])?;
    // The submodules inside it go where its new commit says, not to their own latest.
    progress::git(&sub, &["submodule", "update", "--progress", "--init", "--recursive"]).map(drop)
}

/// Take a submodule out of the repository, leaving the removal staged. Its own
/// repository stays under `.git/modules`, so older commits can still bring it back.
pub fn remove(dir: &str, path: &str, force: bool) -> Result<()> {
    let mut args = vec!["rm", "-q"];
    if force {
        args.push("-f");
    }
    args.extend(["--", path]);
    git(&root_of(dir)?, &args).map(drop)
}

/// Put a submodule back at its recorded commit, throwing away what is inside:
/// changes, new files, and the same in the submodules it contains.
pub fn discard(dir: &str, path: &str) -> Result<()> {
    let root = root_of(dir)?;
    git(&root, &["submodule", "update", "--init", "--checkout", "--force", "--", path])?;
    let sub = sub_dir(&root, path);
    git(&sub, &["clean", "-f", "-d", "-q"])?;
    for nested in list(&sub)?.iter().filter(|n| n.state != State::Missing) {
        discard(&sub, &nested.path)?;
    }
    Ok(())
}

// --- Following the repository ------------------------------------------------

thread_local! {
    static NOTES: RefCell<Vec<Error>> = const { RefCell::new(Vec::new()) };
}

/// Something to say about an operation that has gone well all the same. For `following`.
pub fn note(note: Error) {
    NOTES.with_borrow_mut(|notes| notes.push(note));
}

pub fn take_notes() -> Vec<Error> {
    NOTES.take()
}

/// What happened to the submodules, and to what is in Git LFS, after an operation that moved the repository.
#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Follow {
    pub updated: Vec<String>,
    /// Submodules left as they were, and why.
    pub warnings: Vec<Error>,
    /// What went wrong once the operation was done, such as a hook.
    pub notes: Vec<Error>,
    /// Files that are only their pointer now.
    pub lfs: Option<Left>,
}

/// Run `op`, then take along the submodules that were at their recorded commit
/// with nothing to lose. The rest stay as they are, with a warning if the commit
/// recorded for them changed.
///
/// This also happens when `op` fails: a merge that stops on conflicts has already
/// changed the recorded commit of the submodules that merged cleanly.
pub fn following<T>(dir: &str, op: impl FnOnce() -> Result<T>) -> Result<Follow> {
    let before = list(dir).unwrap_or_default();
    let waiting = lfs::waiting(dir);
    take_notes();
    let result = lfs::moving(dir, op);
    let notes = take_notes();
    let follow = Follow { notes, lfs: lfs::left(dir, &waiting), ..follow(dir, &before) };
    match result {
        Ok(_) => Ok(follow),
        // The operation stopped, and that is what matters now: the state of each
        // submodule is in the sidebar.
        Err(e) => Err(e),
    }
}

enum Keep {
    Dirty,
    Loose,
    Moved,
}

/// Why a submodule can't be moved without losing something, if that is so.
fn keep_reason(s: &SubmoduleInfo) -> Option<Keep> {
    if s.dirty {
        Some(Keep::Dirty)
    } else if s.loose_commits > 0 {
        Some(Keep::Loose)
    } else if s.state == State::Moved {
        Some(Keep::Moved)
    } else {
        None
    }
}

fn follow(dir: &str, before: &[SubmoduleInfo]) -> Follow {
    let mut out = Follow::default();
    let (Ok(after), Ok(repo), Ok(root)) = (list(dir), Repository::open(dir), root_of(dir)) else { return out };

    // Gone from this commit: git leaves their folder behind, as if it were new files.
    for old in before.iter().filter(|b| b.checked_out.is_some() && !after.iter().any(|a| a.path == b.path)) {
        let folder = Path::new(&root).join(&old.path);
        if !folder.join(".git").exists() || tracks_files_in(&repo, &old.path) {
            continue;
        }
        let path = &old.path;
        match keep_reason(old) {
            Some(why) => {
                let code = match why {
                    Keep::Dirty => "submoduleStaysDirty",
                    Keep::Loose => "submoduleStaysLoose",
                    Keep::Moved => "submoduleStaysMoved",
                };
                out.warnings.push(Error::new(code).with("path", path));
            }
            None if !is_disposable(&folder) => {
                out.warnings.push(Error::new("submoduleStaysIgnored").with("path", path))
            }
            None => remove_folder(Path::new(&root), &folder),
        }
    }

    let config = repo.config().and_then(|mut c| c.snapshot()).ok();
    for now in &after {
        let path = &now.path;
        let old = before.iter().find(|b| b.path == *path);
        let update = match (old, now.state) {
            (Some(b), State::Moved) if b.recorded != now.recorded => match keep_reason(b) {
                None => true,
                Some(why) => {
                    let code = match why {
                        Keep::Dirty => "submoduleKeptDirty",
                        Keep::Loose => "submoduleKeptLoose",
                        Keep::Moved => "submoduleKeptMoved",
                    };
                    out.warnings.push(Error::new(code).with("path", path));
                    false
                }
            },
            // New in this commit. Downloading one for the first time is the user's call.
            (None, State::Missing) => {
                let known = config.as_ref().is_some_and(|c| c.get_str(&format!("submodule.{}.url", now.name)).is_ok());
                if !known {
                    out.warnings.push(Error::new("submoduleMissing").with("path", path));
                }
                known
            }
            _ => false,
        };
        if update {
            match git(&root, &["submodule", "update", "--recursive", "--", path]) {
                Ok(_) => out.updated.push(path.clone()),
                Err(e) => out.warnings.push(Error::new("submoduleNotUpdated").with("path", path).detail(e.text())),
            }
        }
    }
    out
}

/// Whether the repository tracks something at `path` or inside it.
fn tracks_files_in(repo: &Repository, path: &str) -> bool {
    let inside = format!("{path}/");
    repo.index()
        .map(|i| i.iter().any(|e| e.path == path.as_bytes() || e.path.starts_with(inside.as_bytes())))
        .unwrap_or(true)
}

/// Whether everything in a submodule's folder can be brought back: its repository
/// lives under `.git/modules` and it holds no changes, new files or ignored files.
fn is_disposable(folder: &Path) -> bool {
    if !folder.join(".git").is_file() {
        return false;
    }
    let Ok(repo) = Repository::open(folder) else { return false };
    let mut opts = StatusOptions::new();
    opts.include_untracked(true).include_ignored(true);
    let clean = commits::statuses(&repo, &mut opts).map(|s| s.is_empty()).unwrap_or(false);
    // Files marked assume-unchanged or skip-worktree may differ without git saying so.
    let nothing_hidden = repo.index().is_ok_and(|i| i.iter().all(|e| e.flags & 0x8000 == 0 && e.flags_extended & 0x4000 == 0));
    clean
        && nothing_hidden
        && list(&folder.to_string_lossy()).is_ok_and(|nested| {
            nested.iter().all(|n| n.state == State::Missing || (keep_reason(n).is_none() && is_disposable(&folder.join(&n.path))))
        })
}

/// Delete a submodule's folder and the parents it leaves empty, as git does with files.
fn remove_folder(root: &Path, folder: &Path) {
    if std::fs::remove_dir_all(folder).is_err() {
        return;
    }
    let mut parent = folder.parent();
    while let Some(p) = parent.filter(|p| *p != root && p.starts_with(root)) {
        if std::fs::remove_dir(p).is_err() {
            break;
        }
        parent = p.parent();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops;
    use crate::worktree::{DiffOpts, DiffSource, file_diff, working_status};

    fn identity(d: &str) {
        for (key, value) in [
            ("user.name", "Ada"),
            ("user.email", "ada@example.com"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
        ] {
            git(d, &["config", key, value]).unwrap();
        }
    }

    fn write(dir: &str, file: &str, text: &str) {
        std::fs::write(Path::new(dir).join(file), text).unwrap();
    }

    fn save(dir: &str, file: &str, text: &str) -> String {
        write(dir, file, text);
        ops::stage_all(dir).unwrap();
        ops::commit(dir, &format!("{file}: {}", text.trim()), false).unwrap()
    }

    struct Setup {
        app: String,
        /// The submodule's folder inside `app`.
        sub: String,
        /// The submodule's remote.
        lib: String,
        v1: String,
        v2: String,
    }

    /// `app` with `lib` at "vendor/my lib": `main` records v1, `next` records v2 and
    /// `bare` doesn't have the submodule. Starts on `main`.
    fn setup(name: &str) -> Setup {
        let base = std::env::temp_dir().join(format!("gitopen-sub-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = |n: &str| {
            let d = base.join(n);
            std::fs::create_dir_all(&d).unwrap();
            let d = d.to_str().unwrap().to_string();
            git(&d, &["init", "-q", "-b", "main"]).unwrap();
            identity(&d);
            d
        };
        let (lib, app) = (dir("lib"), dir("app"));
        let v1 = save(&lib, "a.txt", "one\n");
        save(&app, "readme.txt", "app\n");
        git(&app, &["branch", "bare"]).unwrap();
        add(&app, &lib, "vendor/my lib", None).unwrap();
        ops::commit(&app, "Add lib", false).unwrap();

        let sub = sub_dir(&app, "vendor/my lib");
        identity(&sub);
        let v2 = save(&lib, "a.txt", "two\n");
        git(&app, &["switch", "-q", "-c", "next"]).unwrap();
        latest(&app, "vendor/my lib").unwrap();
        ops::stage_all(&app).unwrap();
        ops::commit(&app, "Bump lib", false).unwrap();
        following(&app, || ops::checkout(&app, "main", false)).unwrap();
        Setup { app, sub, lib, v1, v2 }
    }

    fn only(dir: &str) -> SubmoduleInfo {
        let mut all = list(dir).unwrap();
        assert_eq!(all.len(), 1);
        all.remove(0)
    }

    fn go(s: &Setup, branch: &str) -> Follow {
        following(&s.app, || ops::checkout(&s.app, branch, false)).unwrap()
    }

    fn is_clean(dir: &str) -> bool {
        let st = working_status(dir).unwrap();
        st.staged.is_empty() && st.unstaged.is_empty()
    }

    #[test]
    fn follows_the_branch_when_nothing_is_lost() {
        let s = setup("follow");
        let info = only(&s.app);
        assert_eq!((info.state, info.checked_out.as_ref()), (State::Current, Some(&s.v1)));
        assert_eq!(info.path, "vendor/my lib");
        assert_eq!(info.url.as_deref(), Some(s.lib.as_str()));
        assert_eq!((info.dirty, info.loose_commits, info.branch), (false, 0, None));

        let f = go(&s, "next");
        assert_eq!(f.updated, ["vendor/my lib"]);
        assert!(f.warnings.is_empty(), "{f:?}");
        assert_eq!(only(&s.app).checked_out, Some(s.v2.clone()));
        assert!(is_clean(&s.app));

        // A branch without the submodule: its folder goes, and comes back with it.
        let f = go(&s, "bare");
        assert!(f.warnings.is_empty(), "{f:?}");
        assert!(list(&s.app).unwrap().is_empty());
        assert!(!Path::new(&s.app).join("vendor").exists());
        assert!(is_clean(&s.app));
        let f = go(&s, "main");
        assert_eq!(f.updated, ["vendor/my lib"], "{f:?}");
        assert_eq!(only(&s.app).checked_out, Some(s.v1.clone()));
        assert!(is_clean(&s.app));

        // A hard reset moves it too.
        following(&s.app, || ops::reset(&s.app, "next", "hard")).unwrap();
        assert_eq!(only(&s.app).checked_out, Some(s.v2));
    }

    #[test]
    fn keeps_changes_made_inside() {
        let s = setup("dirty");
        write(&s.sub, "a.txt", "mine\n");
        write(&s.sub, "new.txt", "mine too\n");
        let f = go(&s, "next");
        assert!(f.updated.is_empty());
        assert_eq!(f.warnings[0], "submoduleKeptDirty");
        assert_eq!(std::fs::read_to_string(Path::new(&s.sub).join("a.txt")).unwrap(), "mine\n");

        let f = go(&s, "bare");
        assert_eq!(f.warnings[0], "submoduleStaysDirty");
        assert!(Path::new(&s.sub).join("new.txt").exists());

        // The folder left behind is not swept into the next commit, nor deleted.
        let st = working_status(&s.app).unwrap();
        assert_eq!((st.unstaged[0].path.as_str(), st.unstaged[0].status), ("vendor/my lib", "untracked"));
        assert!(st.unstaged[0].submodule.as_ref().unwrap().foreign);
        write(&s.app, "other.txt", "x\n");
        ops::stage_all(&s.app).unwrap();
        let staged: Vec<_> = working_status(&s.app).unwrap().staged.into_iter().map(|e| e.path).collect();
        assert_eq!(staged, ["other.txt"]);
        ops::discard(&s.app, &["vendor/my lib".into()]).unwrap();
        assert!(Path::new(&s.sub).join("new.txt").exists());
    }

    #[test]
    fn keeps_commits_without_a_branch_and_ignored_files() {
        let s = setup("loose");
        save(&s.sub, "a.txt", "local work\n");
        let info = only(&s.app);
        assert_eq!((info.state, info.loose_commits), (State::Moved, 1));
        let f = go(&s, "next");
        assert!(f.updated.is_empty());
        assert_eq!(f.warnings[0], "submoduleKeptLoose");
        assert_eq!(only(&s.app).checked_out, info.checked_out);

        // Same when that commit is the recorded one: it would be left without a name.
        ops::stage_all(&s.app).unwrap();
        ops::commit(&s.app, "Use local work", false).unwrap();
        assert_eq!(only(&s.app).state, State::Current);
        let f = go(&s, "main");
        assert_eq!(f.warnings[0], "submoduleKeptLoose");

        // On a branch, the commits are safe and it moves.
        git(&s.sub, &["switch", "-q", "-c", "work"]).unwrap();
        discard(&s.app, "vendor/my lib").unwrap();
        assert_eq!(only(&s.app).checked_out, Some(s.v1.clone()));

        write(&s.sub, ".gitignore", "secret.env\n");
        git(&s.sub, &["switch", "-q", "work"]).unwrap();
        save(&s.sub, ".gitignore", "secret.env\n");
        write(&s.sub, "secret.env", "x\n");
        ops::stage_all(&s.app).unwrap();
        ops::commit(&s.app, "Ignore a file", false).unwrap();
        assert!(!only(&s.app).dirty);
        let f = go(&s, "bare");
        assert_eq!(f.warnings[0], "submoduleStaysIgnored");
        assert!(Path::new(&s.sub).join("secret.env").exists());
    }

    #[test]
    fn keeps_a_folder_with_hidden_changes() {
        let s = setup("hidden");
        git(&s.sub, &["update-index", "--skip-worktree", "a.txt"]).unwrap();
        write(&s.sub, "a.txt", "my local settings\n");
        assert!(!only(&s.app).dirty);
        let f = go(&s, "bare");
        assert_eq!(f.warnings.len(), 1, "{f:?}");
        assert_eq!(std::fs::read_to_string(Path::new(&s.sub).join("a.txt")).unwrap(), "my local settings\n");
    }

    #[test]
    fn status_diff_and_discard() {
        let s = setup("diff");
        git(&s.sub, &["checkout", "-q", &s.v2]).unwrap();
        write(&s.sub, "a.txt", "dirty\n");
        write(&s.sub, "new.txt", "new\n");
        let st = working_status(&s.app).unwrap();
        let change = SubmoduleChange { from: Some(s.v1.clone()), to: Some(s.v2.clone()), dirty: true, foreign: false };
        assert_eq!(st.unstaged.len(), 1);
        assert_eq!(st.unstaged[0].submodule, Some(change));

        let d = file_diff(&s.app, DiffSource::Unstaged, "vendor/my lib", None, None, DiffOpts::default()).unwrap().submodule.unwrap();
        assert!(d.known && d.change.dirty && d.removed.is_empty());
        assert_eq!(d.added.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(), ["a.txt: two"]);

        ops::stage(&s.app, &["vendor/my lib".into()]).unwrap();
        let d = file_diff(&s.app, DiffSource::Staged, "vendor/my lib", None, None, DiffOpts::default()).unwrap().submodule.unwrap();
        assert_eq!((d.change.to.as_ref(), d.change.dirty), (Some(&s.v2), false));
        ops::unstage(&s.app, &["vendor/my lib".into()]).unwrap();

        let next = git(&s.app, &["rev-parse", "next"]).unwrap();
        let d = file_diff(&s.app, DiffSource::Commit, "vendor/my lib", Some(&next), None, DiffOpts::default()).unwrap().submodule.unwrap();
        assert_eq!((d.change.from, d.change.to), (Some(s.v1.clone()), Some(s.v2.clone())));
        let files = crate::git::commit_detail(&s.app, &next).unwrap().files;
        assert!(files[0].submodule && files[0].additions == 0);

        ops::discard(&s.app, &["vendor/my lib".into()]).unwrap();
        assert!(is_clean(&s.app));
        assert_eq!(only(&s.app).checked_out, Some(s.v1));
    }

    #[test]
    fn unstaged_new_submodule_can_be_staged_again() {
        let s = setup("restage");
        ops::checkout(&s.app, "bare", false).unwrap();
        add(&s.app, &s.lib, "other", None).unwrap();
        ops::unstage_all(&s.app).unwrap();
        let st = working_status(&s.app).unwrap();
        assert!(!st.unstaged.iter().find(|e| e.path == "other").unwrap().submodule.as_ref().unwrap().foreign);
        ops::stage_all(&s.app).unwrap();
        let staged: Vec<_> = working_status(&s.app).unwrap().staged.into_iter().map(|e| e.path).collect();
        assert_eq!(staged, [".gitmodules", "other"]);
    }

    #[test]
    fn one_that_fails_does_not_stop_the_rest() {
        let s = setup("partial");
        let private = Path::new(&s.app).with_file_name("a-private").to_str().unwrap().to_string();
        ops::clone(&s.lib, &private).unwrap();
        add(&s.app, &private, "a-private", None).unwrap();
        ops::commit(&s.app, "Add another", false).unwrap();
        std::fs::rename(&private, format!("{private}-gone")).unwrap();

        let copy = Path::new(&s.app).with_file_name("copy").to_str().unwrap().to_string();
        ops::clone(&s.app, &copy).unwrap();
        let e = update(&copy, &[]).unwrap_err();
        assert!(e.text().starts_with("a-private: "), "{e}");
        let states: Vec<_> = list(&copy).unwrap().into_iter().map(|s| (s.path, s.state)).collect();
        assert_eq!(states, [("a-private".into(), State::Missing), ("vendor/my lib".into(), State::Current)]);
    }

    #[test]
    fn stage_all_with_only_another_repository_inside() {
        let s = setup("foreign");
        let outer = Path::new(&s.app).with_file_name("outer").to_str().unwrap().to_string();
        std::fs::create_dir_all(&outer).unwrap();
        git(&outer, &["init", "-q", "-b", "main"]).unwrap();
        ops::clone(&s.lib, &sub_dir(&outer, "inner")).unwrap();
        ops::stage_all(&outer).unwrap();
        assert!(working_status(&outer).unwrap().staged.is_empty());
    }

    #[test]
    fn clones_updates_and_removes_nested_submodules() {
        let s = setup("nested");
        // `outer` contains `app`, which contains `lib`.
        let outer = Path::new(&s.app).with_file_name("outer").to_str().unwrap().to_string();
        std::fs::create_dir_all(&outer).unwrap();
        git(&outer, &["init", "-q", "-b", "main"]).unwrap();
        identity(&outer);
        save(&outer, "o.txt", "o\n");
        add(&outer, &s.app, "app", Some("main")).unwrap();
        ops::commit(&outer, "Add app", false).unwrap();

        let copy = Path::new(&s.app).with_file_name("copy").to_str().unwrap().to_string();
        ops::clone(&outer, &copy).unwrap();
        assert_eq!(only(&copy).state, State::Missing);
        assert!(is_clean(&copy));
        update(&copy, &[]).unwrap();
        let app = sub_dir(&copy, "app");
        assert_eq!(only(&copy).state, State::Current);
        assert_eq!(only(&app).checked_out, Some(s.v1));

        // Changes two levels down show at the top, and discarding reaches them.
        write(&sub_dir(&app, "vendor/my lib"), "a.txt", "deep\n");
        assert!(only(&copy).dirty);
        discard(&copy, "app").unwrap();
        assert!(!only(&copy).dirty);

        write(&app, "readme.txt", "changed\n");
        assert!(remove(&copy, "app", false).is_err());
        remove(&copy, "app", true).unwrap();
        assert!(list(&copy).unwrap().is_empty());
        assert!(!Path::new(&app).exists());
        assert_eq!(update(&copy, &[]), Ok(()));
    }

    #[test]
    fn follows_after_a_merge_with_conflicts() {
        let s = setup("merge");
        // `next` also changes a file that `main` changes: the merge stops, with lib already at v2.
        go(&s, "next");
        save(&s.app, "readme.txt", "next\n");
        go(&s, "main");
        save(&s.app, "readme.txt", "main\n");
        let e = following(&s.app, || ops::merge(&s.app, "next", false)).unwrap_err();
        assert_eq!(e, "conflicts");
        assert_eq!(only(&s.app).checked_out, Some(s.v2.clone()));
        following(&s.app, || ops::sequence(&s.app, "abort")).unwrap();
        assert_eq!(only(&s.app).checked_out, Some(s.v1.clone()));

        // The submodule itself in conflict: explained, and settled by staging a commit.
        let v3 = {
            git(&s.sub, &["switch", "-q", "-c", "fork", &s.v1]).unwrap();
            save(&s.sub, "b.txt", "fork\n")
        };
        ops::stage_all(&s.app).unwrap();
        ops::commit(&s.app, "Use the fork", false).unwrap();
        following(&s.app, || ops::merge(&s.app, "next", false)).unwrap_err();
        let info = only(&s.app);
        assert_eq!((info.state, info.checked_out), (State::Conflicted, Some(v3.clone())));
        let conflicted: Vec<_> = working_status(&s.app).unwrap().conflicted.into_iter().map(|e| e.path).collect();
        assert_eq!(conflicted, ["readme.txt", "vendor/my lib"]);
        assert_eq!(file_diff(&s.app, DiffSource::Unstaged, "vendor/my lib", None, None, DiffOpts::default()).err().unwrap(), CONFLICT_HELP);
        assert_eq!(ops::resolve(&s.app, "vendor/my lib", "ours").unwrap_err(), CONFLICT_HELP);
        ops::resolve(&s.app, "readme.txt", "ours").unwrap();
        ops::stage(&s.app, &["vendor/my lib".into()]).unwrap();
        ops::sequence(&s.app, "continue").unwrap();
        assert_eq!((only(&s.app).state, only(&s.app).recorded), (State::Current, Some(v3)));
    }

    /// Cancelling a download leaves the submodule as it was, so it can be tried again.
    #[test]
    fn a_cancelled_download_can_be_tried_again() {
        let s = setup("cancel");
        let copy = format!("{}-copy", s.app);
        ops::clone(&s.app, &copy).unwrap();
        let state = || list(&copy).unwrap()[0].state;
        let settings = || git(&copy, &["config", "--local", "--list"]).unwrap();
        let silent = crate::progress::tests::Silent::new();
        let listed = std::fs::read_to_string(Path::new(&copy).join(".gitmodules")).unwrap();
        git(&copy, &["config", "-f", ".gitmodules", "submodule.vendor/my lib.url", &silent.url]).unwrap();
        let before = settings();

        let dir = copy.clone();
        assert_eq!(silent.cancels("submodule", move || update(&dir, &[])).unwrap_err(), progress::CANCELLED);
        assert_eq!(state(), State::Missing);
        assert_eq!(settings(), before);
        assert!(!Path::new(&copy).join(".git/modules/vendor/my lib").exists());

        write(&copy, ".gitmodules", &listed);
        update(&copy, &[]).unwrap();
        assert_eq!(state(), State::Current);

        // One that is here: what is cancelled is the download of its new commit.
        let sub = sub_dir(&copy, "vendor/my lib");
        let before = head_id(&Repository::open(&sub).unwrap());
        save(&s.lib, "a.txt", "three\n");
        let v3 = git(&s.lib, &["rev-parse", "HEAD"]).unwrap();
        git(&copy, &["update-index", "--cacheinfo", &format!("160000,{v3},vendor/my lib")]).unwrap();
        git(&sub, &["remote", "set-url", "origin", &silent.url]).unwrap();
        for latest_too in [false, true] {
            let dir = copy.clone();
            let work = move || if latest_too { latest(&dir, "vendor/my lib") } else { update(&dir, &[]) };
            assert_eq!(silent.cancels("submodule", work).unwrap_err(), progress::CANCELLED);
            assert_eq!(head_id(&Repository::open(&sub).unwrap()), before);
        }
        git(&sub, &["remote", "set-url", "origin", &s.lib]).unwrap();
        update(&copy, &[]).unwrap();
        assert_eq!(state(), State::Current);
    }
}
