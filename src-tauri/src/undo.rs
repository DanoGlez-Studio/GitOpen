//! Undo for the last actions, and the reflog.
//!
//! `recorded` looks at the repository before and after an action and keeps both.
//! `undo` goes back to the first only if the repository is still like the second,
//! so nothing done in between, here or in a terminal, is lost. The history is in
//! memory, one per repository, and goes away with the app.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use git2::{Delta, Diff, DiffOptions, FileMode, IndexEntryExtendedFlag, IndexEntryFlag, ObjectType, Oid, Repository, RepositoryState, Sort};
use serde::{Deserialize, Serialize};

use crate::commits::{self, Commit, Hidden};
use crate::error::{Error, Result};
use crate::ops::{self, git, git_stdin};
use crate::trees;
use crate::worktree;

/// There is no way back from this action. Nobody reads it: the action just isn't recorded.
const NOT_RECORDED: &str = "undoNotRecorded";
const CHANGED: &str = "undoChanged";
const NOT_LAST: &str = "undoNotLast";
const LOCAL_CHANGES: &str = "undoLocalChanges";

const MAX_ENTRIES: usize = 50;
/// Above this, copying the files would hold up the action for too long.
const MAX_BYTES: u64 = 50 * 1024 * 1024;
/// How much to read of the ignored files, which most times aren't touched.
const MAX_WATCHED: u64 = 8 * 1024 * 1024;

/// What is about to run, with what is needed to name it and to go back.
#[derive(Clone)]
pub enum Action {
    Commit,
    Amend,
    Merge { target: String },
    Rebase { onto: String },
    InteractiveRebase,
    CherryPick { sha: String },
    Revert { sha: String },
    Pull,
    /// `mode` is "soft" | "mixed" | "hard".
    Reset { mode: String, sha: String },
    Checkout { to: String },
    /// The branch of a pull request, whose commits aren't known until it is done.
    CheckoutPull { number: u64 },
    CreateBranch { name: String, switched: bool },
    RenameBranch { old: String, new: String },
    DeleteBranch { name: String },
    /// A branch pointed at another commit.
    MoveBranch { name: String, to: String },
    DeleteTag { name: String },
    CreateTag { name: String },
    DropStash { index: usize },
    Discard { files: Vec<String> },
    DiscardLines { file: String },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UndoInfo {
    pub id: u64,
    /// "commit" | "amend" | "merge" | "rebase" | "cherryPick" | "revert" | "pull" | "reset" | "checkout" |
    /// "createBranch" | "renameBranch" | "deleteBranch" | "moveBranch" | "deleteTag" | "createTag" | "dropStash" | "discard"
    pub kind: &'static str,
    /// A branch, tag, short SHA, stash message or file; for several files, how many.
    pub subject: Option<String>,
    /// The commits it made are already in the branch's remote, where undoing changes nothing.
    pub pushed: bool,
}

#[derive(Clone)]
struct Entry {
    info: UndoInfo,
    action: Action,
    before: State,
    after: State,
    /// Flags the action took from the index, and flags it added.
    flags_lost: Flags,
    flags_added: Flags,
    /// Set once an undo has started changing things. If it then fails, `after`
    /// is what it left, and undoing again goes on from there.
    halfway: Option<Halfway>,
}

#[derive(Clone)]
struct Halfway {
    /// What is left to do with the index: the user's own later changes to it, for
    /// `update-index --index-info`, and its flags. None when it is done.
    index: Option<(String, Flags)>,
    /// The branch the checkout created, to delete at the end.
    created: Option<String>,
}

/// Everything an action can change. `index` and `files` cost more, so they are
/// only filled in for the actions that need them.
#[derive(Clone)]
struct State {
    head: Head,
    /// Local branches by name.
    branches: BTreeMap<String, Oid>,
    /// Settings of the branch the action is about, such as its upstream.
    config: Vec<(String, String)>,
    /// What the action's tag points at: the tag object if it is annotated.
    tag: Option<Oid>,
    stashes: Vec<(Oid, String)>,
    index: Option<Index>,
    /// Only until the entry is made, which keeps just the differences: with a
    /// sparse checkout it may be most of the repository.
    flags: Flags,
    files: Vec<(String, File)>,
}

/// What the user told git about files in the index, which a tree can't hold.
#[derive(Clone, Default)]
struct Flags {
    /// Outside a sparse checkout.
    skip_worktree: BTreeSet<String>,
    assume_unchanged: BTreeSet<String>,
}

#[derive(Clone, PartialEq)]
struct Head {
    /// None when HEAD is detached.
    branch: Option<String>,
    /// None before the first commit.
    tip: Option<Oid>,
}

#[derive(Clone, PartialEq)]
struct Index {
    tree: Oid,
    /// Files marked with `git add -N`, which a tree can't hold.
    intents: Vec<String>,
}

/// A file of the working directory, byte by byte.
#[derive(Clone, PartialEq)]
enum File {
    Missing,
    Regular { blob: Oid, permissions: fs::Permissions },
    Link(PathBuf),
}

fn err(e: git2::Error) -> Error {
    e.into()
}

fn open(dir: &str) -> Result<Repository> {
    Repository::open(dir).map_err(err)
}

fn ensure(unchanged: bool) -> Result<()> {
    if unchanged { Ok(()) } else { Err(CHANGED.into()) }
}

fn short(id: &str) -> String {
    if id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit()) { id[..7].to_string() } else { id.to_string() }
}

/// Where git runs: file paths are relative to this folder.
fn root(repo: &Repository) -> PathBuf {
    repo.workdir().unwrap_or_else(|| repo.path()).to_path_buf()
}

// --- History -----------------------------------------------------------------

static HISTORY: Mutex<BTreeMap<PathBuf, Vec<Entry>>> = Mutex::new(BTreeMap::new());
static BUSY: Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn hold<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The repository's own git folder, so each worktree has its history.
fn key(dir: &str) -> Result<PathBuf> {
    fs::canonicalize(open(dir)?.path()).map_err(Error::from)
}

/// A worktree that is gone takes its history along: git may give its folder to a new one.
pub fn forget(git_dir: &str) {
    hold(&HISTORY).retain(|key, _| trees::plain(key) != git_dir);
}

/// Actions of one repository run one at a time: the state after one must not
/// include half of another.
fn turn(key: &Path) -> Arc<Mutex<()>> {
    hold(&BUSY).entry(key.to_path_buf()).or_default().clone()
}

/// Run `work` and remember how to undo it. The result is always `work`'s own: if
/// the repository can't be recorded, the action just can't be undone.
pub fn recorded<T>(dir: &str, action: Action, work: impl FnOnce() -> Result<T>) -> Result<T> {
    let Ok(key) = key(dir) else { return work() };
    let turn = turn(&key);
    let _turn = hold(&turn);

    let before = before(dir, &action);
    let out = work();
    // A discard that fails halfway has already thrown some changes away, and the
    // checkout of a pull request may have switched the branch before failing.
    let in_parts = matches!(action, Action::Discard { .. } | Action::DiscardLines { .. } | Action::CheckoutPull { .. });
    if (out.is_ok() || in_parts)
        && let Ok((before, watched)) = before
        && let Ok(Some(entry)) = compare(dir, action, before, watched)
    {
        let mut history = hold(&HISTORY);
        let entries = history.entry(key).or_default();
        entries.push(entry);
        if entries.len() > MAX_ENTRIES {
            entries.remove(0);
        }
    }
    out
}

/// Run something that can't be undone, but not in the middle of an action that can.
pub fn unrecorded<T>(dir: &str, work: impl FnOnce() -> Result<T>) -> Result<T> {
    let Ok(key) = key(dir) else { return work() };
    let turn = turn(&key);
    let _turn = hold(&turn);
    work()
}

fn before(dir: &str, action: &Action) -> Result<(State, Watched)> {
    let files = files_at_risk(dir, action)?;
    let watched = match action {
        Action::Pull | Action::CheckoutPull { .. } | Action::InteractiveRebase | Action::CreateBranch { switched: true, .. } => {
            not_replaced(&open(dir)?)?;
            watch(dir)?
        }
        _ => Watched::default(),
    };
    Ok((read(dir, action, files)?, watched))
}

/// The entry for an action that has just run; None if it changed nothing.
fn compare(dir: &str, action: Action, mut before: State, watched: Watched) -> Result<Option<Entry>> {
    let repo = open(dir)?;
    let root = root(&repo);
    let files = files_now(dir, before.files.iter().map(|(path, _)| path.clone()).collect())?;
    let mut after = read(dir, &action, files)?;
    if matches!(action, Action::Rebase { .. } | Action::InteractiveRebase) {
        // A rebase never moves the branch of another worktree: if it has moved, it was somebody there.
        for (name, tip) in trees::in_use_elsewhere(&repo).into_keys().filter_map(|name| after.branches.get(&name).map(|tip| (name, *tip))) {
            before.branches.insert(name, tip);
        }
    }

    let nothing_at_risk = before.files.is_empty() && watched.is_empty();
    let written = if nothing_at_risk { BTreeSet::new() } else { changed_paths(&repo, before.head.tip, after.head.tip)? };
    for (path, file, bytes) in watched.files {
        let now = file_at(&root, &path)?;
        if now != file || written.contains(&path) {
            git_stdin(&root.to_string_lossy(), &["hash-object", "-w", "--no-filters", "--stdin"], &bytes)?;
            before.files.push((path.clone(), file));
            after.files.push((path, now));
        }
    }
    let lost = watched.rest.iter().any(|(path, stamp)| written.contains(path) || Stamp::of(&root.join(path)) != *stamp)
        || watched.folders.iter().any(|folder| written.range(folder.clone()..).next().is_some_and(|path| path.starts_with(folder)));
    if lost {
        return Err(NOT_RECORDED.into());
    }

    if !changed(&action, &before, &after) {
        return Ok(None);
    }
    // The rest are the same on both sides, and the user is free to change them.
    let touched: Vec<bool> = before.files.iter().zip(&after.files).map(|(a, b)| a != b || written.contains(&a.0)).collect();
    for state in [&mut before, &mut after] {
        let mut touched = touched.iter();
        state.files.retain(|_| *touched.next().unwrap());
    }
    let (old, new) = (std::mem::take(&mut before.flags), std::mem::take(&mut after.flags));
    let info = describe(NEXT_ID.fetch_add(1, Ordering::Relaxed), &action, &before, &after);
    Ok(Some(Entry { info, action, before, after, flags_lost: old.minus(&new), flags_added: new.minus(&old), halfway: None }))
}

/// The action `undo` would go back on. None also while the repository is somewhere
/// else: the entry stays, in case the user comes back.
pub fn last(dir: &str) -> Result<Option<UndoInfo>> {
    let key = key(dir)?;
    let Some(entry) = hold(&HISTORY).get(&key).and_then(|entries| entries.last()).cloned() else { return Ok(None) };
    if !read_refs(dir, &entry.action).is_ok_and(|now| still_there(&entry, &now)) {
        return Ok(None);
    }
    Ok(Some(UndoInfo { pushed: is_pushed(dir, &entry).unwrap_or(false), ..entry.info }))
}

fn is_pushed(dir: &str, entry: &Entry) -> Option<bool> {
    use Action::*;
    if !matches!(entry.action, Commit | Amend | Merge { .. } | Rebase { .. } | InteractiveRebase | CherryPick { .. } | Revert { .. }) {
        return None;
    }
    let repo = open(dir).ok()?;
    let branch = repo.find_branch(entry.after.head.branch.as_deref()?, git2::BranchType::Local).ok()?;
    let (remote, tip) = (branch.upstream().ok()?.get().target()?, entry.after.head.tip?);
    Some(remote == tip || commits::descends(&repo, remote, tip).ok()?)
}

/// Undo the last action, if it is still `id` and nothing has changed since.
pub fn undo(dir: &str, id: u64) -> Result<()> {
    let key = key(dir)?;
    let turn = turn(&key);
    let _turn = hold(&turn);

    let entry = hold(&HISTORY).get(&key).and_then(|entries| entries.last()).filter(|e| e.info.id == id).cloned();
    let mut entry = entry.ok_or(NOT_LAST)?;
    let done = go_back(dir, &mut entry);
    if let Some(entries) = hold(&HISTORY).get_mut(&key) {
        entries.pop();
        if done.is_err() {
            entries.push(entry);
        }
    }
    done
}

fn describe(id: u64, action: &Action, before: &State, after: &State) -> UndoInfo {
    let tip = || after.head.tip.map(|t| short(&t.to_string()));
    let branch = || after.head.branch.clone();
    let (kind, subject) = match action {
        Action::Commit => ("commit", tip()),
        Action::Amend => ("amend", tip()),
        Action::Merge { target } => ("merge", Some(short(target))),
        Action::Rebase { onto } => ("rebase", Some(short(onto))),
        Action::InteractiveRebase => ("rebase", branch()),
        Action::CherryPick { sha } => ("cherryPick", Some(short(sha))),
        Action::Revert { sha } => ("revert", Some(short(sha))),
        Action::Pull => ("pull", branch()),
        Action::Reset { sha, .. } => ("reset", Some(short(sha))),
        Action::Checkout { to } => ("checkout", Some(short(to))),
        Action::CheckoutPull { number } => ("checkout", Some(format!("#{number}"))),
        Action::CreateBranch { name, .. } => ("createBranch", Some(name.clone())),
        Action::RenameBranch { new, .. } => ("renameBranch", Some(new.clone())),
        Action::DeleteBranch { name } => ("deleteBranch", Some(name.clone())),
        Action::MoveBranch { name, .. } => ("moveBranch", Some(name.clone())),
        Action::DeleteTag { name } => ("deleteTag", Some(name.clone())),
        Action::CreateTag { name } => ("createTag", Some(name.clone())),
        Action::DropStash { index } => ("dropStash", before.stashes.get(*index).map(|(_, message)| message.clone())),
        Action::Discard { .. } | Action::DiscardLines { .. } => match before.files.as_slice() {
            [(path, _)] => ("discard", Some(path.clone())),
            files => ("discard", Some(files.len().to_string())),
        },
    };
    UndoInfo { id, kind, subject, pushed: false }
}

// --- Reading the repository --------------------------------------------------

/// Whether the action leaves HEAD and the index alone, and throws something away.
/// Those can also be undone in the middle of a merge, rebase and so on.
fn only_deletes(action: &Action) -> bool {
    matches!(
        action,
        Action::Discard { .. } | Action::DiscardLines { .. } | Action::DeleteBranch { .. } | Action::DeleteTag { .. } | Action::DropStash { .. }
    )
}

fn read(dir: &str, action: &Action, files: Vec<(String, File)>) -> Result<State> {
    let mut state = read_refs(dir, action)?;
    let moves_index = matches!(
        action,
        Action::Merge { .. }
            | Action::Rebase { .. }
            | Action::InteractiveRebase
            | Action::CherryPick { .. }
            | Action::Revert { .. }
            | Action::Pull
            | Action::Reset { .. }
            | Action::MoveBranch { .. }
    );
    if moves_index || (state.head.tip.is_none() && !only_deletes(action)) {
        let repo = open(dir)?;
        state.index = Some(index(&repo)?);
        state.flags = flags(&repo)?;
    }
    state.files = files;
    Ok(state)
}

/// The cheap part of `read`. Fails in the middle of a merge, rebase and so on for
/// most actions: the way out of those is to abort.
fn read_refs(dir: &str, action: &Action) -> Result<State> {
    let mut repo = open(dir)?;
    if repo.state() != RepositoryState::Clean && !only_deletes(action) {
        return Err(NOT_RECORDED.into());
    }
    let mut stashes = Vec::new();
    repo.stash_foreach(|_, message, id| {
        stashes.push((*id, message.to_string()));
        true
    })
    .map_err(err)?;

    let head = head(&repo)?;
    let config = match action {
        Action::DeleteBranch { name } | Action::MoveBranch { name, .. } => branch_config(&repo, name)?,
        _ => Vec::new(),
    };
    let tag = match action {
        Action::CreateTag { name } | Action::DeleteTag { name } => repo.refname_to_id(&format!("refs/tags/{name}")).ok(),
        _ => None,
    };
    let branches = branches(&repo)?;
    Ok(State { head, branches, config, tag, stashes, index: None, flags: Flags::default(), files: Vec::new() })
}

fn head(repo: &Repository) -> Result<Head> {
    let head = repo.find_reference("HEAD").map_err(err)?;
    match head.symbolic_target().map_err(err)? {
        None => Ok(Head { branch: None, tip: head.target() }),
        Some(name) => {
            let branch = name.strip_prefix("refs/heads/").ok_or(NOT_RECORDED)?;
            Ok(Head { branch: Some(branch.to_string()), tip: repo.refname_to_id(name).ok() })
        }
    }
}

fn branches(repo: &Repository) -> Result<BTreeMap<String, Oid>> {
    let mut out = BTreeMap::new();
    for (branch, _) in repo.branches(Some(git2::BranchType::Local)).map_err(err)?.flatten() {
        if let (Ok(Some(name)), Some(tip)) = (branch.name(), branch.get().target()) {
            out.insert(name.to_string(), tip);
        }
    }
    Ok(out)
}

fn index(repo: &Repository) -> Result<Index> {
    let tree = git(&root(repo).to_string_lossy(), &["write-tree"])?;
    let entries = repo.index().map_err(err)?;
    let intents = entries
        .iter()
        .filter(|e| e.flags_extended & IndexEntryExtendedFlag::INTENT_TO_ADD.bits() != 0)
        .map(|e| String::from_utf8(e.path).map_err(|e| Error::from(e.to_string())))
        .collect::<Result<_>>()?;
    Ok(Index { tree: Oid::from_str(&tree).map_err(err)?, intents })
}

fn flags(repo: &Repository) -> Result<Flags> {
    let mut out = Flags::default();
    for entry in repo.index().map_err(err)?.iter() {
        let skip = entry.flags_extended & IndexEntryExtendedFlag::SKIP_WORKTREE.bits() != 0;
        let assume = entry.flags & IndexEntryFlag::VALID.bits() != 0;
        if skip || assume {
            let path = String::from_utf8(entry.path).map_err(|e| Error::from(e.to_string()))?;
            if assume {
                out.assume_unchanged.insert(path.clone());
            }
            if skip {
                out.skip_worktree.insert(path);
            }
        }
    }
    Ok(out)
}

impl Flags {
    fn minus(&self, other: &Flags) -> Flags {
        Flags {
            skip_worktree: &self.skip_worktree - &other.skip_worktree,
            assume_unchanged: &self.assume_unchanged - &other.assume_unchanged,
        }
    }

    fn plus(&self, other: &Flags) -> Flags {
        Flags {
            skip_worktree: &self.skip_worktree | &other.skip_worktree,
            assume_unchanged: &self.assume_unchanged | &other.assume_unchanged,
        }
    }
}

fn branch_config(repo: &Repository, branch: &str) -> Result<Vec<(String, String)>> {
    let local = repo.config().and_then(|c| c.open_level(git2::ConfigLevel::Local)).map_err(err)?;
    let prefix = format!("branch.{branch}.");
    let mut out = Vec::new();
    let mut entries = local.entries(None).map_err(err)?;
    while let Some(entry) = entries.next() {
        let entry = entry.map_err(err)?;
        let name = entry.name().map_err(err)?;
        // The dot check leaves out "branch.a.b.remote" when asked about "a".
        if entry.include_depth() == 0 && name.strip_prefix(&prefix).is_some_and(|key| !key.contains('.')) {
            let value = if entry.has_value() { entry.value().map_err(err)? } else { "true" };
            out.push((name.to_string(), value.to_string()));
        }
    }
    Ok(out)
}

/// Whether there is something to undo.
fn changed(action: &Action, before: &State, after: &State) -> bool {
    let same_branch = before.head.branch == after.head.branch && after.head.tip.is_some();
    match action {
        Action::Commit
        | Action::Amend
        | Action::Merge { .. }
        | Action::Rebase { .. }
        | Action::InteractiveRebase
        | Action::CherryPick { .. }
        | Action::Revert { .. }
        | Action::Pull => same_branch && before.head.tip != after.head.tip,
        Action::Reset { .. } => {
            same_branch && (before.head.tip != after.head.tip || before.index != after.index || before.files != after.files)
        }
        Action::Checkout { .. } | Action::CheckoutPull { .. } => before.head != after.head && after.head.tip.is_some(),
        Action::CreateBranch { name, switched } => {
            !before.branches.contains_key(name)
                && after.branches.contains_key(name)
                && (!switched || after.head.branch.as_ref() == Some(name))
        }
        Action::RenameBranch { .. } => before.branches != after.branches || before.head != after.head,
        Action::DeleteBranch { name } => before.branches.contains_key(name) && !after.branches.contains_key(name),
        Action::MoveBranch { name, .. } => {
            let (a, b) = (before.branches.get(name), after.branches.get(name));
            a.is_some() && b.is_some() && a != b && before.head.branch == after.head.branch
        }
        Action::CreateTag { .. } | Action::DeleteTag { .. } => before.tag != after.tag,
        Action::DropStash { index } => {
            let mut left = before.stashes.clone();
            *index < left.len() && {
                left.remove(*index);
                left == after.stashes
            }
        }
        Action::Discard { .. } | Action::DiscardLines { .. } => before.files != after.files,
    }
}

/// Whether HEAD and the refs the action touched are still as it left them. Doesn't
/// look at the index or the files.
fn still_there(entry: &Entry, now: &State) -> bool {
    let Entry { action, before, after, .. } = entry;
    let same_head = now.head == after.head;
    let same_branch = |name: &String| now.branches.get(name) == after.branches.get(name);
    // Where to go back to: another branch, which may have moved or be gone.
    let same_origin = before.head.branch.as_ref().is_none_or(|name| now.branches.get(name) == before.head.tip.as_ref());
    match action {
        Action::Commit
        | Action::Amend
        | Action::Merge { .. }
        | Action::CherryPick { .. }
        | Action::Revert { .. }
        | Action::Pull
        | Action::Reset { .. } => same_head,
        Action::Rebase { .. } | Action::InteractiveRebase => {
            same_head && moved_along(entry).all(|(name, old, new)| now.branches.get(name).is_some_and(|tip| [old, new].contains(tip)))
        }
        Action::Checkout { .. } | Action::CheckoutPull { .. } => {
            let created = entry.halfway.as_ref().and_then(|h| h.created.as_ref());
            same_head && same_origin && created.is_none_or(same_branch)
        }
        Action::CreateBranch { name, switched: true } => same_head && same_origin && same_branch(name),
        Action::CreateBranch { name, switched: false } => same_branch(name) && now.head.branch.as_ref() != Some(name),
        Action::RenameBranch { old, new } => {
            // Before the first commit only HEAD knows the branch's name.
            same_branch(new) && !now.branches.contains_key(old) && (now.branches.contains_key(new) || same_head)
        }
        Action::DeleteBranch { name } => !now.branches.contains_key(name) && now.config == after.config,
        Action::MoveBranch { name, .. } => {
            same_branch(name) && now.config == after.config && (after.head.branch.as_ref() != Some(name) || same_head)
        }
        Action::CreateTag { .. } | Action::DeleteTag { .. } => now.tag == after.tag,
        Action::DropStash { index } => !now.stashes.iter().any(|(id, _)| *id == before.stashes[*index].0),
        Action::Discard { .. } | Action::DiscardLines { .. } => true,
    }
}

/// With rebase.updateRefs, git also moves the branches along the way: their name,
/// and where they were and are.
fn moved_along(entry: &Entry) -> impl Iterator<Item = (&String, Oid, Oid)> {
    let Entry { before, after, .. } = entry;
    before
        .branches
        .iter()
        .filter(|(name, _)| before.head.branch.as_ref() != Some(*name))
        .filter_map(|(name, old)| after.branches.get(name).filter(|new| *new != old).map(|new| (name, *old, *new)))
}

// --- Files -------------------------------------------------------------------

/// Whether discarding these files can be undone, to warn first if not.
pub fn can_restore(dir: &str, files: &[String]) -> Result<bool> {
    let repo = open(dir)?;
    Ok(discarded(dir, files).and_then(|paths| look_at(&root(&repo), paths)).is_ok())
}

/// What the interface asks about before doing it, to promise only what is true.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Planned {
    DeleteBranch { name: String },
    MoveBranch { name: String, to: String },
    Reset { mode: String, sha: String },
}

/// Whether it can be undone once it is done, as far as can be known now.
pub fn can_undo(dir: &str, planned: Planned) -> Result<bool> {
    let action = match planned {
        Planned::DeleteBranch { name } => Action::DeleteBranch { name },
        Planned::MoveBranch { name, to } => Action::MoveBranch { name, to },
        Planned::Reset { mode, sha } => Action::Reset { mode, sha },
    };
    let files = paths_at_risk(dir, &action).and_then(|paths| look_at(&root(&open(dir)?), paths));
    Ok(files.and_then(|files| read(dir, &action, files)).is_ok())
}

/// The files the action is going to overwrite or delete.
fn paths_at_risk(dir: &str, action: &Action) -> Result<Vec<String>> {
    Ok(match action {
        Action::Discard { files } => discarded(dir, files)?,
        Action::DiscardLines { file } => {
            not_in_conflict(&open(dir)?, file)?;
            vec![file.clone()]
        }
        Action::Reset { mode, sha } if mode == "hard" => overwritten(dir, sha)?,
        _ => {
            let repo = open(dir)?;
            loose_obstacles(&repo, incoming(&repo, action)?)?
        }
    })
}

/// Those files, with a copy of them kept in the repository.
fn files_at_risk(dir: &str, action: &Action) -> Result<Vec<(String, File)>> {
    let paths = paths_at_risk(dir, action)?;
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let root = root(&open(dir)?);
    let files = look_at(&root, paths)?;

    let dir = root.to_string_lossy();
    let regular: Vec<(&str, Oid)> = files
        .iter()
        .filter_map(|(path, file)| match file {
            File::Regular { blob, .. } => Some((path.as_str(), *blob)),
            _ => None,
        })
        .collect();
    let mut rest = regular.as_slice();
    while !rest.is_empty() {
        // Windows allows 32K characters per command.
        let mut length = 0;
        let fit = rest.iter().take_while(|(path, _)| { length += path.len() + 3; length < 16_000 }).count().max(1);
        let (chunk, left) = rest.split_at(fit);
        let mut args = vec!["hash-object", "-w", "--no-filters", "--"];
        args.extend(chunk.iter().map(|(path, _)| *path));
        let saved = git(&dir, &args)?;
        if !saved.lines().eq(chunk.iter().map(|(_, blob)| blob.to_string())) {
            return Err(NOT_RECORDED.into());
        }
        rest = left;
    }
    Ok(files)
}

fn files_now(dir: &str, paths: Vec<String>) -> Result<Vec<(String, File)>> {
    files_at(&root(&open(dir)?), paths)
}

/// Like `files_now`, but refuses what is too big to copy.
fn look_at(root: &Path, paths: Vec<String>) -> Result<Vec<(String, File)>> {
    let mut size = 0;
    for path in &paths {
        size += fs::symlink_metadata(root.join(path)).map_or(0, |m| m.len());
        if size > MAX_BYTES {
            return Err(NOT_RECORDED.into());
        }
    }
    files_at(root, paths)
}

fn files_at(root: &Path, paths: Vec<String>) -> Result<Vec<(String, File)>> {
    let all: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let files = paths.iter().map(|path| file_among(root, path, &all)).collect::<Result<Vec<_>>>()?;
    Ok(paths.into_iter().zip(files).collect())
}

/// Like `file_at`, but a file is just missing if what is in its place (a folder, or
/// a file where it needs a folder) is made only of others of these, which are kept too.
fn file_among(root: &Path, path: &str, all: &HashSet<&str>) -> Result<File> {
    let replaced = obstacle(root, path).is_some_and(|found| found != path || is_folder(&root.join(found)));
    if replaced && in_the_way(root, path, all).is_none() { Ok(File::Missing) } else { file_at(root, path) }
}

/// Fails for what couldn't be put back as it was: folders, sockets, or anything
/// reached through a link or file that is now in place of one of its folders.
fn file_at(root: &Path, path: &str) -> Result<File> {
    let full = root.join(path);
    match obstacle(root, path) {
        None => return Ok(File::Missing),
        Some(found) if found != path => return Err(NOT_RECORDED.into()),
        Some(_) => {}
    }
    let meta = fs::symlink_metadata(&full).map_err(|e| Error::from(e.to_string()))?;
    if meta.is_symlink() {
        return fs::read_link(&full).map(File::Link).map_err(|e| Error::from(e.to_string()));
    }
    if !meta.is_file() {
        return Err(NOT_RECORDED.into());
    }
    let blob = Oid::hash_file(ObjectType::Blob, &full).map_err(err)?;
    Ok(File::Regular { blob, permissions: meta.permissions() })
}

/// What git would find in the way when writing `path`: something at that path, or
/// something other than a folder at one of its parents.
pub fn obstacle(root: &Path, path: &str) -> Option<String> {
    let parents = path.match_indices('/').map(|(i, _)| &path[..i]);
    for parent in parents {
        match fs::symlink_metadata(root.join(parent)) {
            Err(_) => return None,
            Ok(meta) if !meta.is_dir() => return Some(parent.to_string()),
            Ok(_) => {}
        }
    }
    fs::symlink_metadata(root.join(path)).is_ok().then(|| path.to_string())
}

/// Like `obstacle`, but only what writing `path` would lose: not the file itself, nor
/// something made only of `files`.
pub fn in_the_way(root: &Path, path: &str, files: &HashSet<&str>) -> Option<String> {
    let found = obstacle(root, path)?;
    let expected = if is_folder(&root.join(&found)) { only_has(root, &found, files) } else { found == path || files.contains(found.as_str()) };
    (!expected).then_some(found)
}

/// Not through a link.
fn is_folder(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

fn only_has(root: &Path, folder: &str, files: &HashSet<&str>) -> bool {
    let Ok(entries) = fs::read_dir(root.join(folder)) else { return false };
    entries.into_iter().all(|entry| {
        let Ok(entry) = entry else { return false };
        let path = format!("{folder}/{}", entry.file_name().to_string_lossy());
        files.contains(path.as_str()) || (is_folder(&entry.path()) && only_has(root, &path, files))
    })
}

/// The files `ops::discard` changes when asked to discard `files`.
fn discarded(dir: &str, files: &[String]) -> Result<Vec<String>> {
    let status = worktree::working_status(dir)?;
    let entries: HashMap<&str, _> = status.unstaged.iter().map(|e| (e.path.as_str(), e)).collect();
    let repo = open(dir)?;
    let mut out = BTreeSet::new();
    for file in files {
        let entry = entries.get(file.as_str());
        if entry.is_some_and(|e| e.submodule.is_some()) {
            // Another repository inside this one is left alone; what is discarded
            // inside a submodule is out of reach.
            if entry.is_some_and(|e| e.status == "untracked") {
                continue;
            }
            return Err(NOT_RECORDED.into());
        }
        not_in_conflict(&repo, file)?;
        out.insert(file.clone());
        out.extend(entry.and_then(|e| e.old_path.clone()));
    }
    Ok(out.into_iter().collect())
}

fn not_in_conflict(repo: &Repository, file: &str) -> Result<()> {
    let index = repo.index().map_err(err)?;
    let conflict = (1..=3).any(|stage| index.get_path(Path::new(file), stage).is_some());
    if conflict { Err(NOT_RECORDED.into()) } else { Ok(()) }
}

/// The files `git reset --hard sha` overwrites or deletes and no commit has:
/// changed ones, also if git was told not to look at them, and untracked or
/// ignored ones in the place of a file of `sha`.
fn overwritten(dir: &str, sha: &str) -> Result<Vec<String>> {
    let repo = open(dir)?;
    not_replaced(&repo)?;
    let root = root(&repo);
    let index = repo.index().map_err(err)?;
    let head = commits::head_tree(&repo)?;
    let target = commits::read(&repo, commits::find(&repo, sha)?)?.tree(&repo)?;

    let mut out = BTreeSet::new();
    let mut opts = DiffOptions::new();
    opts.ignore_submodules(true).include_typechange(true);
    let staged = repo.diff_tree_to_index(head.as_ref(), Some(&index), Some(&mut opts)).map_err(err)?;
    let unstaged = repo.diff_index_to_workdir(Some(&index), Some(&mut opts)).map_err(err)?;
    for diff in [&staged, &unstaged] {
        out.extend(paths_in(diff, |_| true)?);
    }
    for entry in index.iter().filter(|e| e.flags & IndexEntryFlag::VALID.bits() != 0 && e.mode != u32::from(FileMode::Commit)) {
        let path = String::from_utf8(entry.path).map_err(|e| Error::from(e.to_string()))?;
        // One that can't be read is as good as changed: `look_at` will say no.
        if !file_at(&root, &path).is_ok_and(|file| matches!(file, File::Regular { blob, .. } if blob == entry.id)) {
            out.insert(path);
        }
    }
    let coming = repo.diff_tree_to_index(Some(&target), Some(&index), Some(&mut opts)).map_err(err)?;
    out.extend(loose_obstacles(&repo, paths_in(&coming, |status| status == Delta::Deleted)?)?);
    Ok(out.into_iter().collect())
}

/// With `git replace`, git writes the files of other objects than the ones read here: there
/// is no telling which are at risk.
fn not_replaced(repo: &Repository) -> Result<()> {
    if repo.references_glob("refs/replace/*").map_err(err)?.next().is_some() { Err(NOT_RECORDED.into()) } else { Ok(()) }
}

/// The files git may write for an action whose commits are known beforehand.
fn incoming(repo: &Repository, action: &Action) -> Result<BTreeSet<String>> {
    let commit = |rev: &str| commits::find(repo, rev);
    let head = repo.head().ok().and_then(|h| h.target());
    let parent = |id: Oid| commits::read(repo, id).map(|c| c.parents().first().copied());
    match action {
        Action::Checkout { to } => {
            // A remote branch is checked out as the local one, if it already exists.
            let local = to.split_once('/').map_or("", |(_, name)| name);
            let names = [format!("refs/heads/{to}"), format!("refs/heads/{local}"), format!("refs/remotes/{to}"), to.clone()];
            let mut out = BTreeSet::new();
            let targets: BTreeSet<Oid> = names.iter().filter_map(|name| commit(name).ok()).collect();
            if targets.is_empty() {
                return Err(NOT_RECORDED.into());
            }
            for target in targets {
                out.extend(changed_paths(repo, head, Some(target))?);
            }
            Ok(out)
        }
        Action::Reset { mode, sha } if mode == "keep" => changed_paths(repo, head, Some(commit(sha)?)),
        // Only the current one takes the files along.
        Action::MoveBranch { name, to } if self::head(repo)?.branch.as_ref() == Some(name) => changed_paths(repo, head, Some(commit(to)?)),
        Action::Merge { target } => {
            // Only what is new in the other branch: it may also have old files that
            // this one took out of git long ago, such as dependencies.
            let target = commit(target)?;
            let base = head.map(|head| commits::merge_base(repo, head, target)).transpose()?.flatten();
            changed_paths(repo, base, Some(target))
        }
        Action::CherryPick { sha } | Action::Revert { sha } => {
            let id = commit(sha)?;
            changed_paths(repo, parent(id)?, Some(id))
        }
        Action::Rebase { onto } => {
            let onto = commit(onto)?;
            let mut out = changed_paths(repo, head, Some(onto))?;
            // Then each commit is applied again, and one may bring a file that a
            // later one takes away.
            let own = commits::walk(repo, head.as_slice(), Hidden { commits: &[onto], ..Default::default() }, Sort::NONE, usize::MAX)?;
            for id in own {
                out.extend(changed_paths(repo, parent(id)?, Some(id))?);
            }
            Ok(out)
        }
        _ => Ok(BTreeSet::new()),
    }
}

fn changed_paths(repo: &Repository, from: Option<Oid>, to: Option<Oid>) -> Result<BTreeSet<String>> {
    if from == to {
        return Ok(BTreeSet::new());
    }
    not_replaced(repo)?;
    let tree = |id: Option<Oid>| id.map(|id| commits::read(repo, id)?.tree(repo)).transpose();
    let diff = repo.diff_tree_to_tree(tree(from)?.as_ref(), tree(to)?.as_ref(), None).map_err(err)?;
    Ok(paths_in(&diff, |_| true)?.into_iter().collect())
}

/// Ignored files, for the actions that may bring any file: git overwrites an
/// ignored one without asking.
#[derive(Default)]
struct Watched {
    files: Vec<(String, File, Vec<u8>)>,
    /// Ones too big to keep in memory just in case.
    rest: Vec<(String, Stamp)>,
    /// Folders with nothing but ignored files, such as "node_modules/". Reading
    /// them would take too long.
    folders: Vec<String>,
}

impl Watched {
    fn is_empty(&self) -> bool {
        self.files.is_empty() && self.rest.is_empty() && self.folders.is_empty()
    }
}

#[derive(PartialEq)]
struct Stamp(Option<(u64, Option<std::time::SystemTime>)>);

impl Stamp {
    fn of(full: &Path) -> Stamp {
        Stamp(fs::symlink_metadata(full).ok().map(|m| (m.len(), m.modified().ok())))
    }
}

fn watch(dir: &str) -> Result<Watched> {
    let root = root(&open(dir)?);
    let list = git(&root.to_string_lossy(), &["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])?;
    let mut out = Watched::default();
    let mut left = MAX_WATCHED;
    for path in list.split('\0').filter(|path| !path.is_empty()) {
        let full = root.join(path);
        if path.ends_with('/') {
            out.folders.push(path.to_string());
            continue;
        }
        let size = fs::symlink_metadata(&full).map_or(0, |m| m.len());
        match Some(path).filter(|_| size <= left).and_then(|path| file_at(&root, path).ok()) {
            Some(file) => {
                let bytes = if matches!(file, File::Regular { .. }) { fs::read(&full).map_err(|e| Error::from(e.to_string()))? } else { Vec::new() };
                left -= size;
                out.files.push((path.to_string(), file, bytes));
            }
            None => out.rest.push((path.to_string(), Stamp::of(&full))),
        }
    }
    Ok(out)
}

/// The paths of a diff, without submodules.
fn paths_in(diff: &Diff, wanted: impl Fn(Delta) -> bool) -> Result<Vec<String>> {
    diff.deltas()
        .filter(|d| wanted(d.status()) && d.old_file().mode() != FileMode::Commit && d.new_file().mode() != FileMode::Commit)
        .map(|d| {
            let bytes = d.new_file().path_bytes().or(d.old_file().path_bytes()).unwrap_or_default();
            String::from_utf8(bytes.to_vec()).map_err(|e| Error::from(e.to_string()))
        })
        .collect()
}

/// The untracked files where git is about to write `paths`. Fails if one is a
/// folder: it can't be copied.
fn loose_obstacles(repo: &Repository, paths: impl IntoIterator<Item = String>) -> Result<Vec<String>> {
    let root = root(repo);
    let index = repo.index().map_err(err)?;
    let mut out = BTreeSet::new();
    for path in paths {
        if index.get_path(Path::new(&path), 0).is_some() {
            continue;
        }
        match loose_obstacle(repo, &root, &path)? {
            Some(found) if root.join(&found).is_dir() => return Err(NOT_RECORDED.into()),
            found => out.extend(found),
        }
    }
    Ok(out.into_iter().collect())
}

/// Something untracked where git is about to write `path`. Git itself refuses to
/// overwrite it, except if it is ignored.
fn loose_obstacle(repo: &Repository, root: &Path, path: &str) -> Result<Option<String>> {
    let Some(found) = obstacle(root, path) else { return Ok(None) };
    if repo.index().map_err(err)?.get_path(Path::new(&found), 0).is_some() {
        return Ok(None);
    }
    if fs::symlink_metadata(root.join(&found)).is_ok_and(|m| m.is_dir()) {
        let inside = git(&root.to_string_lossy(), &["ls-files", "--others", "--", &format!(":(literal){found}")])?;
        return Ok((!inside.is_empty()).then_some(found));
    }
    Ok(Some(found))
}

// --- Going back --------------------------------------------------------------

/// Every check comes before the first change. From then on `entry.halfway` is set,
/// and a failure leaves in `entry` what is needed to go on.
fn go_back(dir: &str, entry: &mut Entry) -> Result<()> {
    let now = state_like(dir, entry).map_err(|_| CHANGED)?;
    ensure(still_there(entry, &now))?;
    // Some may be back already, if it failed halfway.
    let known = now.files.iter().zip(entry.after.files.iter().zip(&entry.before.files));
    ensure(known.into_iter().all(|(now, (after, before))| now == after || now == before))?;
    let repo = open(dir)?;
    copies_exist(&repo, &entry.before.files)?;
    let root = root(&repo);
    let dir = &*root.to_string_lossy();

    match entry.action.clone() {
        Action::Commit | Action::Amend => move_branch(dir, &entry.before, &entry.after),
        Action::Reset { mode, .. } if mode != "hard" && mode != "keep" => {
            let (before, after) = (&entry.before, &entry.after);
            ensure(now.index == after.index)?;
            set_index(dir, before.index.as_ref(), "", &flags_before(entry, &now))?;
            move_branch(dir, before, after)
                // With the branch where it was, the index goes back to match it.
                .inspect_err(|_| drop(set_index(dir, after.index.as_ref(), "", &now.flags)))
        }
        Action::Reset { mode, .. } => {
            ensure(mode != "hard" || entry.halfway.is_some() || now.index == entry.after.index)?;
            keep_back(&repo, dir, entry, &now)?;
            put_back(&repo, &root, &entry.before.files)?;
            // Now that the files are there.
            entry.before.index.as_ref().map_or(Ok(()), |index| mark_intents(dir, index)).map_err(halfway)
        }
        Action::Merge { .. } | Action::CherryPick { .. } | Action::Revert { .. } | Action::Pull => {
            keep_back(&repo, dir, entry, &now)?;
            put_back(&repo, &root, &entry.before.files)
        }
        Action::Rebase { .. } | Action::InteractiveRebase => {
            // `update-ref` would move it under the feet of whoever is on it.
            let in_use = trees::in_use_elsewhere(&repo);
            if let Some((name, path)) = moved_along(entry).find_map(|(name, ..)| in_use.get_key_value(name)) {
                return Err(Error::new("branchInUse").with("branch", name).with("path", path));
            }
            keep_back(&repo, dir, entry, &now)?;
            moved_along(entry)
                .filter(|(name, old, _)| now.branches.get(*name) != Some(old))
                .try_for_each(|(name, old, new)| set_ref(dir, &format!("refs/heads/{name}"), Some(old), Some(new)))
                .map_err(halfway)?;
            put_back(&repo, &root, &entry.before.files)
        }
        Action::Checkout { .. } | Action::CheckoutPull { .. } => {
            switch_back(&repo, dir, entry, &now)?;
            put_back(&repo, &root, &entry.before.files)?;
            // Checking out a remote branch creates the local one.
            match entry.halfway.as_ref().and_then(|h| h.created.as_ref()) {
                Some(name) => git(dir, &["branch", "-D", name]).map(drop).map_err(halfway),
                None => Ok(()),
            }
        }
        Action::CreateBranch { name, switched } => {
            if switched {
                switch_back(&repo, dir, entry, &now)?;
                put_back(&repo, &root, &entry.before.files)?;
            }
            git(dir, &["branch", "-D", &name]).map(drop).map_err(|e| if switched { halfway(e) } else { e })
        }
        Action::RenameBranch { old, new } => git(dir, &["branch", "-m", &new, &old]).map(drop),
        Action::DeleteBranch { name } => {
            let tip = ops::start_at(&entry.before.branches[&name].to_string());
            git(dir, &["branch", "--no-track", &name, &tip])?;
            set_config(dir, &name, &entry.before, &entry.after).inspect_err(|_| drop(git(dir, &["branch", "-D", &name])))
        }
        Action::MoveBranch { name, .. } => {
            if entry.after.head.branch.as_ref() == Some(&name) {
                keep_back(&repo, dir, entry, &now)?;
                put_back(&repo, &root, &entry.before.files)?;
            } else {
                // Unlike update-ref, this refuses if another worktree is on the branch.
                git(dir, &["branch", "-f", "--no-track", &name, &ops::start_at(&entry.before.branches[&name].to_string())])?;
            }
            set_config(dir, &name, &entry.before, &entry.after)
        }
        Action::CreateTag { name } | Action::DeleteTag { name } => {
            set_ref(dir, &format!("refs/tags/{name}"), entry.before.tag, entry.after.tag)
        }
        Action::DropStash { index } => {
            let before = &entry.before;
            let (id, message) = &before.stashes[index];
            store_stash(dir, *id, message)?;
            if now.stashes != entry.after.stashes {
                return Ok(()); // New stashes since: it stays on top of them.
            }
            // `stash store` only adds on top. Adding the newer ones again before
            // removing them from below never leaves any of them out.
            for (id, message) in before.stashes[..index].iter().rev() {
                store_stash(dir, *id, message)?;
            }
            (0..index).try_for_each(|_| git(dir, &["stash", "drop", "-q", &format!("stash@{{{}}}", index + 1)]).map(drop))
        }
        Action::Discard { .. } | Action::DiscardLines { .. } => put_back(&repo, &root, &entry.before.files),
    }
}

/// The repository now, with the files the entry knows about.
fn state_like(dir: &str, entry: &Entry) -> Result<State> {
    let paths = entry.before.files.iter().map(|(path, _)| path.clone()).collect();
    read(dir, &entry.action, files_now(dir, paths)?)
}

fn halfway(e: Error) -> Error {
    Error::new("undoHalfway").detail(e.text())
}

fn flags_before(entry: &Entry, now: &State) -> Flags {
    now.flags.minus(&entry.flags_added).plus(&entry.flags_lost)
}

/// Point the branch at its previous commit, with the index and files left alone.
fn move_branch(dir: &str, before: &State, after: &State) -> Result<()> {
    match before.head.tip {
        Some(tip) => git(dir, &["reset", "-q", "--soft", &tip.to_string()]).map(drop),
        None => set_ref(dir, "HEAD", None, after.head.tip),
    }
}

/// Go back to the previous commit and its index, keeping what the user has
/// changed since or stopping if that would overwrite it.
fn keep_back(repo: &Repository, dir: &str, entry: &mut Entry, now: &State) -> Result<()> {
    if entry.halfway.is_none() {
        let (before, after) = (&entry.before, &entry.after);
        nothing_in_the_way(repo, before, now)?;
        let staged_since = staged_between(repo, after.index.as_ref(), now.index.as_ref())?;
        let flags = flags_before(entry, now);
        // Files whose date changed but not their content would count as changed.
        let _ = git(dir, &["update-index", "-q", "--refresh"]);
        match before.head.tip {
            Some(tip) => git(dir, &["reset", "-q", "--keep", &tip.to_string()]).map(drop).map_err(local_changes)?,
            None => {
                empty_out(dir, before)?;
                set_ref(dir, "HEAD", None, after.head.tip)?;
            }
        }
        entry.halfway = Some(Halfway { index: Some((staged_since, flags)), created: None });
        // This is where to go on from if something fails now.
        entry.after = state_like(dir, entry).map_err(halfway)?;
    }
    // `reset --keep` leaves nothing staged.
    if let Some(Halfway { index: Some((staged_since, flags)), .. }) = &entry.halfway {
        set_index(dir, entry.before.index.as_ref(), staged_since, flags).map_err(halfway)?;
        entry.halfway = Some(Halfway { index: None, created: None });
    }
    Ok(())
}

fn switch_back(repo: &Repository, dir: &str, entry: &mut Entry, now: &State) -> Result<()> {
    if entry.halfway.is_some() {
        return Ok(());
    }
    let before = &entry.before;
    nothing_in_the_way(repo, before, now)?;
    match (&before.head.branch, before.head.tip) {
        (Some(name), Some(_)) => ops::switch(dir, &[name], Some(name)).map_err(local_changes)?,
        (None, Some(tip)) => ops::switch(dir, &["--detach", &tip.to_string()], None).map_err(local_changes)?,
        (Some(name), None) => {
            empty_out(dir, before)?;
            git(dir, &["symbolic-ref", "HEAD", &format!("refs/heads/{name}")])?;
        }
        (None, None) => return Err(CHANGED.into()),
    }
    let created = entry.after.head.branch.clone().filter(|name| !before.branches.contains_key(name) && before.head.branch.as_ref() != Some(name));
    entry.halfway = Some(Halfway { index: None, created });
    entry.after = state_like(dir, entry).map_err(halfway)?;
    Ok(())
}

/// Take the files of HEAD's commit away, to go back to before the first commit.
fn empty_out(dir: &str, before: &State) -> Result<()> {
    let index = before.index.as_ref().ok_or(CHANGED)?;
    git(dir, &["read-tree", "-m", "-u", "HEAD", &index.tree.to_string()]).map(drop).map_err(local_changes)
}

fn local_changes(e: Error) -> Error {
    if ["not uptodate", "would be overwritten", "would be removed"].iter().any(|t| e.text().contains(t)) {
        return LOCAL_CHANGES.into();
    }
    e
}

/// Going back may bring files that aren't there now. Git protects an untracked
/// one in their place, but not if it is ignored.
fn nothing_in_the_way(repo: &Repository, before: &State, now: &State) -> Result<()> {
    let tree = |tip: Option<Oid>| tip.map(|id| commits::read(repo, id)?.tree(repo)).transpose();
    let (from, to) = (tree(now.head.tip)?, tree(before.head.tip)?);
    let diff = repo.diff_tree_to_tree(from.as_ref(), to.as_ref(), None).map_err(err)?;
    for path in paths_in(&diff, |status| status == Delta::Added)? {
        if let Some(found) = loose_obstacle(repo, &root(repo), &path)? {
            return Err(Error::new("undoInTheWay").with("path", found));
        }
    }
    Ok(())
}

/// What changed from one index to another, as input for `update-index --index-info`.
fn staged_between(repo: &Repository, from: Option<&Index>, to: Option<&Index>) -> Result<String> {
    let tree = |index: Option<&Index>| repo.find_tree(index.ok_or(CHANGED)?.tree).map_err(err);
    let diff = repo.diff_tree_to_tree(Some(&tree(from)?), Some(&tree(to)?), None).map_err(err)?;
    let mut out = String::new();
    for delta in diff.deltas() {
        // A removed file has mode 0, which is how `--index-info` removes it.
        let file = delta.new_file();
        let path = file.path_bytes().or(delta.old_file().path_bytes()).unwrap_or_default();
        let path = std::str::from_utf8(path).map_err(|e| Error::from(e.to_string()))?;
        out.push_str(&format!("{:o} {}\t{path}\0", u32::from(file.mode()), file.id()));
    }
    Ok(out)
}

fn set_index(dir: &str, index: Option<&Index>, then: &str, flags: &Flags) -> Result<()> {
    let index = index.ok_or(CHANGED)?;
    // -i: the working directory doesn't have to match, it stays as it is.
    git(dir, &["read-tree", "-i", "-m", &index.tree.to_string()])?;
    if !then.is_empty() {
        git_stdin(dir, &["update-index", "--replace", "-z", "--index-info"], then.as_bytes())?;
    }
    set_flags(dir, flags)?;
    mark_intents(dir, index)
}

/// Leave the index with these flags. `read-tree` only keeps them for the files
/// that didn't change, and without them a file outside a sparse checkout looks
/// deleted.
fn set_flags(dir: &str, flags: &Flags) -> Result<()> {
    let repo = open(dir)?;
    let index = repo.index().map_err(err)?;
    let found = self::flags(&repo)?;
    let (missing, extra) = (flags.minus(&found), found.minus(flags));
    for (option, paths) in [
        ("--skip-worktree", missing.skip_worktree),
        ("--no-skip-worktree", extra.skip_worktree),
        ("--assume-unchanged", missing.assume_unchanged),
        ("--no-assume-unchanged", extra.assume_unchanged),
    ] {
        let list: String = paths.iter().filter(|p| index.get_path(Path::new(p), 0).is_some()).map(|p| format!("{p}\0")).collect();
        if !list.is_empty() {
            git_stdin(dir, &["update-index", option, "-z", "--stdin"], list.as_bytes())?;
        }
    }
    Ok(())
}

fn mark_intents(dir: &str, index: &Index) -> Result<()> {
    let intents = index.intents.iter().filter(|path| Path::new(dir).join(path).exists());
    for path in intents {
        git(dir, &["add", "-f", "-N", "--", &format!(":(literal){path}")])?;
    }
    Ok(())
}

/// Move, create or delete a ref, only if it is still where we left it.
fn set_ref(dir: &str, name: &str, to: Option<Oid>, from: Option<Oid>) -> Result<()> {
    let from = from.unwrap_or(Oid::ZERO_SHA1).to_string();
    match to {
        Some(to) => git(dir, &["update-ref", name, &to.to_string(), &from]).map(drop),
        None => git(dir, &["update-ref", "-d", name, &from]).map(drop),
    }
}

fn set_config(dir: &str, branch: &str, before: &State, after: &State) -> Result<()> {
    if before.config == after.config {
        return Ok(());
    }
    if !after.config.is_empty() {
        git(dir, &["config", "--local", "--remove-section", &format!("branch.{branch}")])?;
    }
    before.config.iter().try_for_each(|(key, value)| git(dir, &["config", "--local", "--add", key, value]).map(drop))
}

fn store_stash(dir: &str, id: Oid, message: &str) -> Result<()> {
    git(dir, &["stash", "store", "-q", "-m", message, &id.to_string()]).map(drop)
}

fn copies_exist(repo: &Repository, files: &[(String, File)]) -> Result<()> {
    let odb = repo.odb().map_err(err)?;
    let lost = files.iter().any(|(_, file)| matches!(file, File::Regular { blob, .. } if !odb.exists(*blob)));
    if lost { Err("undoCopyGone".into()) } else { Ok(()) }
}

/// Leave the files exactly as they were. The caller has checked nothing new is
/// lost. One that fails doesn't stop the rest, and can be tried again.
fn put_back(repo: &Repository, root: &Path, files: &[(String, File)]) -> Result<()> {
    let mut failed = Vec::new();
    let all: HashSet<&str> = files.iter().map(|(path, _)| path.as_str()).collect();
    // Deleted ones first: a file may go where they had a folder.
    let (missing, kept): (Vec<_>, Vec<_>) = files.iter().partition(|(_, file)| *file == File::Missing);
    for (path, file) in missing.into_iter().chain(kept) {
        if !file_among(root, path, &all).is_ok_and(|now| now == *file)
            && let Err(e) = put_one_back(repo, root, path, file)
        {
            failed.push(format!("{path}: {}", e.text()));
        }
    }
    if failed.is_empty() {
        return Ok(());
    }
    let done = files.len() - failed.len();
    Err(Error::new("undoPartly").with("done", done).with("total", files.len()).detail(failed.join("\n")))
}

fn put_one_back(repo: &Repository, root: &Path, path: &str, file: &File) -> Result<()> {
    let fail = Error::from;
    let full = root.join(path);
    let folder = full.parent().ok_or(CHANGED)?;
    if *file == File::Missing {
        fs::remove_file(&full).map_err(fail)?;
        // Git doesn't keep empty folders either; removing one with files fails.
        for folder in full.ancestors().skip(1).take_while(|f| *f != root) {
            if fs::remove_dir(folder).is_err() {
                break;
            }
        }
        return Ok(());
    }
    fs::create_dir_all(folder).map_err(fail)?;
    // Written apart and then moved into place, so a full disk doesn't leave half a
    // file. This also replaces a link instead of writing to the file it points at.
    let draft = folder.join(format!(".gitopen-undo-{}", std::process::id()));
    let write = || match file {
        File::Missing => Ok(()),
        File::Link(target) => symlink(target, &draft).map_err(fail),
        File::Regular { blob, permissions } => {
            let blob = repo.find_blob(*blob).map_err(err)?;
            fs::write(&draft, blob.content()).map_err(fail)?;
            fs::set_permissions(&draft, permissions.clone()).map_err(fail)
        }
    };
    write().and_then(|_| fs::rename(&draft, &full).map_err(fail)).inspect_err(|_| drop(fs::remove_file(&draft)))
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(target, link)
}

// --- Reflog ------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    /// The N in HEAD@{N}.
    pub index: usize,
    pub id: String,
    pub short_id: String,
    pub previous: Option<String>,
    /// The text before the first ": ", such as "commit", "rebase (finish)" or "checkout".
    pub action: String,
    /// The text after it.
    pub message: String,
    pub time: i64,
    /// The commit's subject; None if the commit no longer exists.
    pub summary: Option<String>,
}

/// Where HEAD has been, newest first.
pub fn reflog(dir: &str, limit: usize) -> Result<Vec<ReflogEntry>> {
    let repo = open(dir)?;
    // Asking libgit2 for a reflog that doesn't exist creates the file.
    if !repo.path().join("logs").join("HEAD").is_file() {
        return Ok(Vec::new());
    }
    let log = repo.reflog("HEAD").map_err(err)?;
    let entries = log.iter().take(limit).enumerate().map(|(index, entry)| {
        let id = entry.id_new().to_string();
        let text = String::from_utf8_lossy(entry.message_bytes().unwrap_or_default()).into_owned();
        let (action, message) = text.split_once(": ").unwrap_or((&text, ""));
        let commit = commits::read(&repo, entry.id_new()).ok();
        ReflogEntry {
            index,
            short_id: short(&id),
            id,
            previous: Some(entry.id_old()).filter(|old| !old.is_zero()).map(|old| old.to_string()),
            action: action.to_string(),
            message: message.trim_end().to_string(),
            time: entry.committer().when().seconds(),
            summary: commit.map(|c| match c {
                Commit::Whole(c) | Commit::Last(c) => String::from_utf8_lossy(c.summary_bytes().unwrap_or_default()).into_owned(),
                broken => broken.summary(),
            }),
        }
    });
    Ok(entries.collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops;

    fn repo(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("gitopen-undo-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let d = dir.to_str().unwrap().to_string();
        git(&d, &["init", "-q", "-b", "main"]).unwrap();
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            git(&d, &["config", key, value]).unwrap();
        }
        d
    }

    fn write(dir: &str, file: &str, bytes: impl AsRef<[u8]>) {
        let full = Path::new(dir).join(file);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, bytes).unwrap();
    }

    fn read_bytes(dir: &str, file: &str) -> Option<Vec<u8>> {
        fs::read(Path::new(dir).join(file)).ok()
    }

    fn save(dir: &str, file: &str, text: &str) -> String {
        write(dir, file, text);
        git(dir, &["add", "-A"]).unwrap();
        ops::commit(dir, &format!("{file}: {}", text.trim()), false).unwrap()
    }

    fn sha(dir: &str, rev: &str) -> String {
        git(dir, &["rev-parse", rev]).unwrap()
    }

    /// Two commits on main, and "feature" with one more from the first. The last
    /// file of each is only theirs.
    fn diverged(name: &str) -> String {
        let d = repo(name);
        save(&d, "base.txt", "base\n");
        git(&d, &["switch", "-q", "-c", "feature"]).unwrap();
        save(&d, "feature.txt", "feature\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "main.txt", "main\n");
        d
    }

    /// Everything undo has to leave as it was: HEAD, refs, stashes, settings, the
    /// index, and the bytes and permissions of every file.
    #[derive(PartialEq, Debug)]
    struct Photo {
        head: String,
        refs: String,
        stashes: String,
        config: Vec<String>,
        index: String,
        files: BTreeMap<String, (String, Vec<u8>)>,
    }

    fn photo(d: &str) -> Photo {
        fn walk(root: &Path, folder: &Path, out: &mut BTreeMap<String, (String, Vec<u8>)>) {
            for entry in fs::read_dir(folder).unwrap().flatten() {
                let path = entry.path();
                let meta = fs::symlink_metadata(&path).unwrap();
                let name = path.strip_prefix(root).unwrap().to_string_lossy().into_owned();
                if name == ".git" {
                    continue;
                } else if meta.is_symlink() {
                    out.insert(name, ("link".into(), fs::read_link(&path).unwrap().to_string_lossy().into_owned().into_bytes()));
                } else if meta.is_dir() {
                    walk(root, &path, out);
                } else {
                    out.insert(name, (format!("{:?}", meta.permissions()), fs::read(&path).unwrap()));
                }
            }
        }
        let mut files = BTreeMap::new();
        walk(Path::new(d), Path::new(d), &mut files);
        let mut config: Vec<_> = git(d, &["config", "--local", "--list"]).unwrap().lines().map(str::to_string).collect();
        config.sort();
        let head = git(d, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_else(|_| "detached".into());
        Photo {
            head: format!("{head} {}", git(d, &["rev-parse", "--verify", "-q", "HEAD"]).unwrap_or_default()),
            refs: git(d, &["for-each-ref", "--format=%(objectname) %(refname)"]).unwrap(),
            stashes: git(d, &["stash", "list", "--format=%H %gd %gs"]).unwrap(),
            config,
            index: git(d, &["ls-files", "-s", "-v"]).unwrap() + &git(d, &["diff", "--name-status", "--no-renames"]).unwrap(),
            files,
        }
    }

    fn undo_last(d: &str) -> Result<()> {
        undo(d, last(d).unwrap().expect("something to undo").id)
    }

    /// Run the action, check it is offered as `kind`, undo it and compare.
    fn round_trip<T>(d: &str, kind: &str, subject: Option<&str>, action: Action, work: impl FnOnce() -> Result<T>) {
        let before = photo(d);
        recorded(d, action, work).unwrap();
        assert_ne!(photo(d), before, "{kind} did nothing");
        let info = last(d).unwrap().unwrap();
        assert_eq!(info.kind, kind);
        if subject.is_some() {
            assert_eq!(info.subject.as_deref(), subject);
        }
        undo(d, info.id).unwrap();
        assert_eq!(photo(d), before, "{kind}");
        assert!(last(d).unwrap().is_none_or(|e| e.id != info.id));
    }

    /// Staged, unstaged, both in one file, new, deleted, untracked and ignored.
    fn mess(d: &str) {
        for file in ["both.txt", "unstaged.txt", "gone.txt", "staged gone.txt"] {
            write(d, file, "committed\n");
        }
        write(d, ".gitignore", "*.log\n");
        git(d, &["add", "-A"]).unwrap();
        ops::commit(d, "more files", false).unwrap();
        write(d, "both.txt", "staged\n");
        write(d, "new.txt", "new\n");
        git(d, &["rm", "-q", "staged gone.txt"]).unwrap();
        git(d, &["add", "-A"]).unwrap();
        write(d, "both.txt", "unstaged\n");
        write(d, "unstaged.txt", b"caf\xe9\r\nno newline at the end");
        fs::remove_file(Path::new(d).join("gone.txt")).unwrap();
        write(d, "año nuevo/untracked 🎉.txt", "untracked\n");
        write(d, "debug.log", "ignored\n");
    }

    #[test]
    fn commit_and_amend() {
        let d = repo("commit");
        save(&d, "a.txt", "one\n");
        mess(&d);
        round_trip(&d, "commit", None, Action::Commit, || ops::commit(&d, "two", false));
        round_trip(&d, "amend", None, Action::Amend, || ops::commit(&d, "reworded", true));
        recorded(&d, Action::Commit, || ops::commit(&d, "two", false)).unwrap();
        assert_eq!(last(&d).unwrap().unwrap().subject.unwrap(), sha(&d, "HEAD")[..7]);
    }

    #[test]
    fn first_commit() {
        let d = repo("first");
        write(&d, "a.txt", "one\n");
        git(&d, &["add", "-A"]).unwrap();
        round_trip(&d, "commit", None, Action::Commit, || ops::commit(&d, "first", false));
        assert!(worktree::working_status(&d).unwrap().unborn);
        // HEAD's reflog stays, with a commit that only undo left behind.
        reflog(&d, 10).unwrap();
        ops::commit(&d, "first again", false).unwrap();
    }

    #[test]
    fn moves_of_the_branch() {
        let d = diverged("moves");
        mess(&d);
        git(&d, &["reset", "-q"]).unwrap(); // a merge commit needs nothing staged
        let feature = sha(&d, "feature");
        round_trip(&d, "merge", Some("feature"), Action::Merge { target: "feature".into() }, || ops::merge(&d, "feature", false));
        round_trip(&d, "cherryPick", Some(&feature[..7]), Action::CherryPick { sha: feature.clone() }, || ops::cherry_pick(&d, &feature));
        let picked = sha(&d, "HEAD~1"); // main.txt
        round_trip(&d, "revert", Some(&picked[..7]), Action::Revert { sha: picked.clone() }, || ops::revert(&d, &picked));
        round_trip(&d, "rebase", Some("feature"), Action::Rebase { onto: "feature".into() }, || ops::rebase(&d, "feature"));

        // --autostash brings everything back unstaged; undo stages it again.
        write(&d, "both.txt", "staged\n");
        write(&d, "new.txt", "new\n");
        git(&d, &["add", "both.txt", "new.txt"]).unwrap();
        write(&d, "both.txt", "unstaged\n");
        round_trip(&d, "rebase", Some("feature"), Action::Rebase { onto: "feature".into() }, || ops::rebase(&d, "feature"));
        let steps = || ["HEAD", "HEAD~1"].map(|rev| ops::RebaseStep { sha: sha(&d, rev), action: "pick".into(), message: None });
        let base = sha(&d, "HEAD~2");
        round_trip(&d, "rebase", Some("main"), Action::InteractiveRebase, || ops::interactive_rebase(&d, &base, &steps()));
    }

    #[test]
    fn fast_forward_with_staged_changes() {
        let d = repo("ff");
        save(&d, "a.txt", "one\n");
        git(&d, &["branch", "old"]).unwrap();
        save(&d, "b.txt", "two\n");
        git(&d, &["switch", "-q", "old"]).unwrap();
        write(&d, "a.txt", "staged\n");
        git(&d, &["add", "-A"]).unwrap();
        write(&d, "a.txt", "unstaged\n");
        round_trip(&d, "merge", None, Action::Merge { target: "main".into() }, || ops::merge(&d, "main", false));
    }

    #[test]
    fn pull_and_an_empty_repository() {
        let remote = diverged("remote");
        let d = repo("pull");
        git(&d, &["remote", "add", "origin", &remote]).unwrap();
        git(&d, &["config", "branch.main.remote", "origin"]).unwrap();
        git(&d, &["config", "branch.main.merge", "refs/heads/main"]).unwrap();
        ops::fetch(&d).unwrap();
        write(&d, "untracked.txt", "mine\n");
        // Into a repository without commits.
        round_trip(&d, "pull", Some("main"), Action::Pull, || ops::pull_unrecorded(&d, "ff"));
        let before = photo(&d);
        recorded(&d, Action::Checkout { to: "origin/feature".into() }, || ops::checkout(&d, "origin/feature", true)).unwrap();
        undo_last(&d).unwrap();
        assert_eq!(photo(&d), before);

        ops::pull_unrecorded(&d, "ff").unwrap();
        save(&remote, "later.txt", "later\n");
        ops::fetch(&d).unwrap();
        write(&d, "main.txt", "mine\n");
        for mode in ["ff", "merge", "rebase"] {
            round_trip(&d, "pull", Some("main"), Action::Pull, || ops::pull_unrecorded(&d, mode));
        }

        // --autostash mixes the local change with the remote one: nothing to go back to.
        let lines = |first: &str, last: &str| format!("{first}\n{}{last}\n", "same\n".repeat(20));
        save(&remote, "shared.txt", &lines("a", "z"));
        ops::pull_unrecorded(&d, "ff").unwrap();
        save(&remote, "shared.txt", &lines("remote", "z"));
        write(&d, "shared.txt", lines("a", "mine"));
        recorded(&d, Action::Pull, || ops::pull_unrecorded(&d, "ff")).unwrap();
        assert_eq!(read_bytes(&d, "shared.txt").unwrap(), lines("remote", "mine").as_bytes());
        refuses(&d, LOCAL_CHANGES);
    }

    #[test]
    fn a_folder_that_becomes_a_file() {
        let d = repo("folder");
        save(&d, "thing/inside.txt", "x\n");
        git(&d, &["rm", "-q", "-r", "thing"]).unwrap();
        save(&d, "thing", "a file\n");
        let (folder, file) = (sha(&d, "HEAD~1"), sha(&d, "HEAD"));
        round_trip(&d, "reset", None, Action::Reset { mode: "hard".into(), sha: folder.clone() }, || ops::reset(&d, &folder, "hard"));
        git(&d, &["switch", "-q", "--detach", &folder]).unwrap();
        round_trip(&d, "merge", None, Action::Merge { target: file.clone() }, || ops::merge(&d, &file, false));
        round_trip(&d, "reset", None, Action::Reset { mode: "hard".into(), sha: file.clone() }, || ops::reset(&d, &file, "hard"));
    }

    #[test]
    fn every_reset() {
        let d = repo("reset");
        save(&d, "a.txt", "one\n");
        save(&d, "debug.log", "tracked once\n");
        let first = sha(&d, "HEAD");
        git(&d, &["rm", "-q", "debug.log"]).unwrap();
        save(&d, "a.txt", "two\n");
        mess(&d);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(Path::new(&d).join("a.txt"), fs::Permissions::from_mode(0o755)).unwrap();
        }
        write(&d, "later.txt", "later\n");
        git(&d, &["add", "-N", "later.txt"]).unwrap();
        for mode in ["soft", "mixed", "hard"] {
            for to in [first.clone(), sha(&d, "HEAD")] {
                if mode == "soft" && to != first {
                    continue; // nothing to do
                }
                let action = Action::Reset { mode: mode.into(), sha: to.clone() };
                // A hard reset to `first` also overwrites debug.log, which is ignored.
                round_trip(&d, "reset", Some(&to[..7]), action, || ops::reset(&d, &to, mode));
            }
        }
        assert_eq!(read_bytes(&d, "debug.log").unwrap(), b"ignored\n");
    }

    #[test]
    fn hard_reset_without_a_way_back_is_not_offered() {
        let d = repo("no-way-back");
        save(&d, "a.txt", "one\n");
        save(&d, "thing", "a file\n");
        let first = sha(&d, "HEAD");
        git(&d, &["rm", "-q", "thing"]).unwrap();
        ops::commit(&d, "gone", false).unwrap();
        write(&d, "thing/untracked.txt", "git deletes this folder\n");
        recorded(&d, Action::Reset { mode: "hard".into(), sha: first.clone() }, || ops::reset(&d, &first, "hard")).unwrap();
        assert_eq!(sha(&d, "HEAD"), first);
        assert!(last(&d).unwrap().is_none());
    }

    #[test]
    fn checkout_and_detached_head() {
        let d = diverged("checkout");
        mess(&d);
        git(&d, &["switch", "-q", "-c", "side"]).unwrap();
        let (main, feature) = (sha(&d, "main"), sha(&d, "main~1"));
        round_trip(&d, "checkout", Some("main"), Action::Checkout { to: "main".into() }, || ops::checkout(&d, "main", false));
        round_trip(&d, "checkout", Some(&main[..7]), Action::Checkout { to: main.clone() }, || ops::checkout_commit(&d, &main));

        git(&d, &["stash", "-q", "-u"]).unwrap();
        git(&d, &["switch", "-q", "--detach", &feature]).unwrap();
        round_trip(&d, "checkout", None, Action::Checkout { to: "feature".into() }, || ops::checkout(&d, "feature", false));
        write(&d, "detached.txt", "x\n");
        git(&d, &["add", "-A"]).unwrap();
        round_trip(&d, "commit", None, Action::Commit, || ops::commit(&d, "no branch", false));
        git(&d, &["reset", "-q", "--hard"]).unwrap();
        round_trip(&d, "merge", None, Action::Merge { target: "feature".into() }, || ops::merge(&d, "feature", false));
        let first = sha(&d, "HEAD~1");
        round_trip(&d, "reset", None, Action::Reset { mode: "hard".into(), sha: first.clone() }, || ops::reset(&d, &first, "hard"));
    }

    #[test]
    fn branches_come_back_with_their_upstream() {
        let remote = diverged("branches-remote");
        let d = repo("branches");
        git(&d, &["remote", "add", "origin", &remote]).unwrap();
        ops::fetch(&d).unwrap();
        ops::checkout(&d, "origin/main", true).unwrap();
        ops::checkout(&d, "origin/feature", true).unwrap();
        git(&d, &["config", "branch.feature.description", "Con espacios y eñes"]).unwrap();
        git(&d, &["branch", "feature.x"]).unwrap();
        git(&d, &["config", "branch.feature.x.description", "other"]).unwrap();
        ops::checkout(&d, "main", false).unwrap();
        mess(&d);

        let create = |name: &str, switched| Action::CreateBranch { name: name.into(), switched };
        round_trip(&d, "createBranch", Some("ñu/🎉"), create("ñu/🎉", false), || ops::create_branch(&d, "ñu/🎉", None, false));
        round_trip(&d, "createBranch", Some("new"), create("new", true), || ops::create_branch(&d, "new", None, true));
        round_trip(&d, "createBranch", None, create("tracking", false), || ops::create_branch(&d, "tracking", Some("origin/main"), false));
        let delete = Action::DeleteBranch { name: "feature".into() };
        round_trip(&d, "deleteBranch", Some("feature"), delete, || ops::delete_branch(&d, "feature", true));
        assert_eq!(git(&d, &["rev-parse", "--abbrev-ref", "feature@{u}"]).unwrap(), "origin/feature");
        for old in ["feature", "main"] {
            let rename = Action::RenameBranch { old: old.into(), new: "renamed".into() };
            round_trip(&d, "renameBranch", Some("renamed"), rename, || ops::rename_branch(&d, old, "renamed"));
        }
        let tip = |name: &str| sha(&d, &format!("refs/heads/{name}"));
        let movement = |name: &str, to: &str| Action::MoveBranch { name: name.into(), to: to.into() };
        let (target, first) = (sha(&d, "origin/main"), sha(&d, "origin/main~1"));
        round_trip(&d, "moveBranch", Some("feature"), movement("feature", &target), || ops::move_branch(&d, "feature", &tip("feature"), &target));
        round_trip(&d, "moveBranch", None, movement("feature", &first), || ops::move_branch(&d, "feature", &tip("feature"), &first));
        // The current one needs the files this has changed.
        let (now, before) = (tip("main"), tip("main~1"));
        assert_eq!(ops::move_branch(&d, "main", &now, &before).unwrap_err(), "localChanges");
        git(&d, &["stash", "-q", "-u"]).unwrap();
        round_trip(&d, "moveBranch", Some("main"), movement("main", &before), || ops::move_branch(&d, "main", &now, &before));
    }

    #[test]
    fn a_current_branch_that_moves_takes_the_files_along() {
        let d = diverged("move-current");
        write(&d, "base.txt", "not committed\n");
        write(&d, "new.txt", "untracked\n");
        // The other branch has a file of this name, and git would write over it.
        write(&d, ".git/info/exclude", "feature.txt\n");
        write(&d, "feature.txt", "ignored and mine\n");
        let (main, feature) = (sha(&d, "main"), sha(&d, "feature"));
        // As if it were a name: the branch is the one that moves, not the tag.
        git(&d, &["tag", "main", "main~1"]).unwrap();
        let action = || Action::MoveBranch { name: "main".into(), to: feature.clone() };
        round_trip(&d, "moveBranch", Some("main"), action(), || ops::move_branch(&d, "main", &main, &feature));
        assert_eq!(read_bytes(&d, "feature.txt").unwrap(), b"ignored and mine\n");

        // It has moved since the user saw it, or it isn't there.
        assert_eq!(ops::move_branch(&d, "main", &feature, &main).unwrap_err(), "branchMoved");
        assert_eq!(ops::move_branch(&d, "gone", &feature, &main).unwrap_err(), "branchMoved");
        assert_eq!(ops::move_branch(&d, "main", &main, "--hard").unwrap_err(), "badCommit");

        // Nor one that is in use elsewhere.
        let tree = format!("{d}-linked");
        let _ = fs::remove_dir_all(&tree);
        git(&d, &["worktree", "add", "-q", &tree, "feature"]).unwrap();
        assert_eq!(ops::move_branch(&d, "feature", &feature, &main).unwrap_err(), "branchInUse");
        fs::remove_dir_all(&tree).unwrap();
        assert_eq!(ops::move_branch(&d, "feature", &feature, &main).unwrap_err(), "branchInUseGone");
    }

    /// What dropping a branch on another one does when neither is the current one.
    #[test]
    fn switching_and_joining_are_undone_one_after_the_other() {
        let d = diverged("switch-and-join");
        git(&d, &["switch", "-q", "-c", "elsewhere", "main~1"]).unwrap();
        // It only goes by its whole name.
        git(&d, &["tag", "feature", "main"]).unwrap();
        write(&d, "new.txt", "untracked\n");
        let before = photo(&d);
        let switch = |to: &str| recorded(&d, Action::Checkout { to: to.into() }, || ops::checkout(&d, to, false)).unwrap();

        switch("main");
        let target = ops::short_name(&d, "refs/heads/feature");
        recorded(&d, Action::Merge { target: target.clone() }, || ops::merge(&d, &target, false)).unwrap();
        assert!(read_bytes(&d, "feature.txt").is_some() && read_bytes(&d, "main.txt").is_some());
        undo_last(&d).unwrap();
        undo_last(&d).unwrap();
        assert_eq!(photo(&d), before);

        switch("feature");
        let onto = ops::short_name(&d, "refs/heads/main");
        recorded(&d, Action::Rebase { onto: onto.clone() }, || ops::rebase(&d, &onto)).unwrap();
        assert_eq!(sha(&d, "refs/heads/feature~1"), sha(&d, "main"));
        undo_last(&d).unwrap();
        undo_last(&d).unwrap();
        assert_eq!(photo(&d), before);

        // A file of the user's where the merge would write: git switches, and then refuses
        // to merge. Undoing the switch takes them back, file and all.
        write(&d, "feature.txt", "mine\n");
        let before = photo(&d);
        switch("main");
        let target = ops::short_name(&d, "refs/heads/feature");
        assert!(recorded(&d, Action::Merge { target: target.clone() }, || ops::merge(&d, &target, false)).is_err());
        assert_eq!(last(&d).unwrap().unwrap().kind, "checkout");
        undo_last(&d).unwrap();
        assert_eq!(photo(&d), before);
    }

    #[test]
    fn tags_and_stashes() {
        let d = repo("tags");
        save(&d, "a.txt", "one\n");
        for message in [None, Some("with a message")] {
            let (create, delete) = (Action::CreateTag { name: "v1".into() }, Action::DeleteTag { name: "v1".into() });
            round_trip(&d, "createTag", Some("v1"), create, || ops::create_tag(&d, "v1", "HEAD", message));
            ops::create_tag(&d, "v1", "HEAD", message).unwrap();
            round_trip(&d, "deleteTag", Some("v1"), delete, || ops::delete_tag(&d, "v1"));
            ops::delete_tag(&d, "v1").unwrap();
        }

        let stash = |text: &str| {
            write(&d, "a.txt", text);
            ops::stash_save(&d, Some(text), true).unwrap();
        };
        stash("uno: más");
        round_trip(&d, "dropStash", None, Action::DropStash { index: 0 }, || ops::stash_action(&d, "drop", 0));
        for text in ["two", "three", "four"] {
            stash(text);
        }
        for index in 0..4 {
            round_trip(&d, "dropStash", None, Action::DropStash { index }, || ops::stash_action(&d, "drop", index));
        }

        // With a newer stash it can still come back, on top.
        recorded(&d, Action::DropStash { index: 2 }, || ops::stash_action(&d, "drop", 2)).unwrap();
        stash("five");
        undo_last(&d).unwrap();
        let messages: Vec<_> = worktree::stash_list(&d).unwrap().into_iter().map(|s| s.message).collect();
        assert_eq!(messages, ["On main: two", "On main: five", "On main: four", "On main: three", "On main: uno: más"]);
    }

    #[test]
    fn discarded_files_come_back_byte_by_byte() {
        let d = repo("discard");
        write(&d, "binary.bin", [0, 159, 146, 150]);
        write(&d, "carpeta con espacios/canción.txt", "one\r\ntwo\r\n");
        // Windows doesn't allow quotes in a name.
        let quoted = if cfg!(windows) { "quoted.txt" } else { "\"quoted\".txt" };
        for file in ["deleted/only.txt", "run.sh", quoted, "same.txt"] {
            write(&d, file, "committed\n");
        }
        git(&d, &["add", "-A"]).unwrap();
        ops::commit(&d, "base", false).unwrap();

        write(&d, "binary.bin", [0, 255, 1, b'\r', b'\n', 2]);
        write(&d, "carpeta con espacios/canción.txt", b"uno\r\ndos\ncaf\xe9");
        write(&d, quoted, "");
        write(&d, "nueva 🎉/sin seguimiento.txt", "new\n");
        fs::remove_dir_all(Path::new(&d).join("deleted")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            fs::set_permissions(Path::new(&d).join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
            write(&d, "tool", "#!/bin/sh\n");
            fs::set_permissions(Path::new(&d).join("tool"), fs::Permissions::from_mode(0o700)).unwrap();
            symlink("nowhere/ñ", Path::new(&d).join("link")).unwrap();
            fs::remove_file(Path::new(&d).join("same.txt")).unwrap();
            symlink("binary.bin", Path::new(&d).join("same.txt")).unwrap();
        }
        let files: Vec<String> = worktree::working_status(&d).unwrap().unstaged.into_iter().map(|e| e.path).collect();
        assert!(files.len() >= 5);
        assert!(can_restore(&d, &files).unwrap());
        round_trip(&d, "discard", Some(&files.len().to_string()), Action::Discard { files: files.clone() }, || ops::discard(&d, &files));
        let one = vec!["nueva 🎉/sin seguimiento.txt".to_string()];
        round_trip(&d, "discard", Some(&one[0]), Action::Discard { files: one.clone() }, || ops::discard(&d, &one));

        let file = "carpeta con espacios/canción.txt".to_string();
        let lines = Action::DiscardLines { file: file.clone() };
        round_trip(&d, "discard", Some(&file), lines, || {
            write(&d, &file, "one\r\ndos\n");
            Ok(())
        });
    }

    #[test]
    fn a_discarded_rename_comes_back() {
        let d = repo("discard-rename");
        write(&d, "lib/b.txt", "base\n");
        save(&d, "src/a.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
        git(&d, &["mv", "src/a.txt", "lib/a.txt"]).unwrap();
        git(&d, &["reset", "-q"]).unwrap();
        // Also edited, and with bytes that aren't text.
        write(&d, "lib/a.txt", b"one\ntwo\nthree\nfour\nfive\nsix\r\ncaf\xe9");
        write(&d, "lib/b.txt", "edited\n");
        let status = worktree::working_status(&d).unwrap().unstaged;
        assert_eq!((status[0].status, status[0].old_path.as_deref()), ("renamed", Some("src/a.txt")));
        for files in [vec!["lib/a.txt".to_string()], vec!["lib/a.txt".to_string(), "lib/b.txt".to_string()]] {
            assert!(can_restore(&d, &files).unwrap());
            round_trip(&d, "discard", None, Action::Discard { files: files.clone() }, || ops::discard(&d, &files));
        }
    }

    /// What is discarded and what comes back can need the same place: one as a file
    /// and the other as a folder.
    #[test]
    fn discards_that_swap_a_file_and_a_folder_come_back() {
        let d = repo("discard-swap");
        let text = "one\ntwo\nthree\nfour\nfive\nsix\n";
        let root = Path::new(&d);
        let clean = || {
            git(&d, &["clean", "-f", "-d", "-q"]).unwrap();
            git(&d, &["checkout", "-q", "--", "."]).unwrap();
        };
        let swap = |renamed: Option<(&str, &str)>| {
            let files: Vec<String> = worktree::working_status(&d).unwrap().unstaged.into_iter().map(|e| e.path).collect();
            if let Some((old, new)) = renamed {
                let status = worktree::working_status(&d).unwrap().unstaged;
                assert_eq!((status[0].status, status[0].path.as_str(), status[0].old_path.as_deref()), ("renamed", new, Some(old)));
            }
            assert!(can_restore(&d, &files).unwrap(), "{files:?}");
            round_trip(&d, "discard", None, Action::Discard { files: files.clone() }, || ops::discard(&d, &files));
        };
        write(&d, "dir/file", text);
        save(&d, "name", text.replace("one", "uno").as_str());

        // Moved into a folder with its old name.
        fs::rename(root.join("name"), root.join("tmp")).unwrap();
        fs::create_dir(root.join("name")).unwrap();
        fs::rename(root.join("tmp"), root.join("name/name")).unwrap();
        swap(Some(("name", "name/name")));
        clean();
        // To the name of the folder it was in.
        fs::rename(root.join("dir/file"), root.join("tmp")).unwrap();
        fs::remove_dir(root.join("dir")).unwrap();
        fs::rename(root.join("tmp"), root.join("dir")).unwrap();
        swap(Some(("dir/file", "dir")));
        // And the same without a rename, with files that have nothing in common.
        write(&d, "dir", "mine\n");
        fs::remove_file(root.join("name")).unwrap();
        write(&d, "name/deep/mine.txt", "mine\n");
        swap(None);

        // What the user puts there afterwards is not lost: there is no undoing over it.
        let files: Vec<String> = worktree::working_status(&d).unwrap().unstaged.into_iter().map(|e| e.path).collect();
        recorded(&d, Action::Discard { files: files.clone() }, || ops::discard(&d, &files)).unwrap();
        write(&d, "dir/later.txt", "later\n");
        let before = photo(&d);
        assert_eq!(undo_last(&d).unwrap_err(), CHANGED);
        assert_eq!(photo(&d), before);
    }

    #[test]
    fn too_big_to_copy() {
        let d = repo("big");
        save(&d, "a.txt", "one\n");
        write(&d, "a.txt", "two\n");
        let big = fs::File::create(Path::new(&d).join("big.bin")).unwrap();
        big.set_len(MAX_BYTES + 1).unwrap();
        let files = vec!["a.txt".to_string(), "big.bin".to_string()];
        assert!(can_restore(&d, &files[..1]).unwrap());
        assert!(!can_restore(&d, &files).unwrap());
        recorded(&d, Action::Discard { files: files.clone() }, || ops::discard(&d, &files)).unwrap();
        assert!(read_bytes(&d, "big.bin").is_none());
        assert!(last(&d).unwrap().is_none());
    }

    #[test]
    fn several_in_a_row() {
        let d = diverged("several");
        let mut photos = Vec::new();
        let mut step = |action: Action, work: &dyn Fn() -> Result<()>| {
            photos.push(photo(&d));
            recorded(&d, action, work).unwrap();
        };
        step(Action::Merge { target: "feature".into() }, &|| ops::merge(&d, "feature", false).map(drop));
        step(Action::DeleteBranch { name: "feature".into() }, &|| ops::delete_branch(&d, "feature", false));
        step(Action::CreateBranch { name: "next".into(), switched: true }, &|| ops::create_branch(&d, "next", None, true));
        write(&d, "main.txt", "staged\n");
        git(&d, &["add", "-A"]).unwrap();
        step(Action::Commit, &|| ops::commit(&d, "more", false).map(drop));
        step(Action::Amend, &|| ops::commit(&d, "more, amended", true).map(drop));
        let first = last(&d).unwrap().unwrap().id;

        // Only the last one, and only once.
        assert_eq!(undo(&d, first - 1).unwrap_err(), NOT_LAST);
        while let Some(before) = photos.pop() {
            if photos.len() == 2 {
                git(&d, &["reset", "-q", "--hard"]).unwrap(); // what was staged by hand
            }
            undo_last(&d).unwrap();
            assert_eq!(photo(&d), before, "step {}", photos.len());
        }
        assert!(last(&d).unwrap().is_none());
        assert_eq!(undo(&d, first).unwrap_err(), NOT_LAST);
    }

    #[test]
    fn nothing_to_undo_after_a_failure_a_conflict_or_no_change() {
        let d = repo("nothing");
        save(&d, "f.txt", "base\n");
        git(&d, &["branch", "behind"]).unwrap();
        git(&d, &["switch", "-q", "-c", "feature"]).unwrap();
        save(&d, "f.txt", "feature\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "f.txt", "main\n");

        let merge = |target: &str| recorded(&d, Action::Merge { target: target.into() }, || ops::merge(&d, target, false));
        assert!(merge("missing").is_err());
        merge("behind").unwrap(); // already up to date
        recorded(&d, Action::Checkout { to: "main".into() }, || ops::checkout(&d, "main", false)).unwrap();
        assert_eq!(merge("feature").unwrap_err(), "conflicts");
        assert_eq!(worktree::working_status(&d).unwrap().state, "merge");

        // Committing a merge by hand would lose its second parent when undone.
        ops::resolve(&d, "f.txt", "ours").unwrap();
        recorded(&d, Action::Commit, || ops::commit(&d, "merged", false)).unwrap();
        assert!(last(&d).unwrap().is_none());

        // Not a repository: the action still runs.
        let plain = std::env::temp_dir();
        assert_eq!(recorded(plain.to_str().unwrap(), Action::Commit, || Ok(7)).unwrap(), 7);
    }

    /// The last entry, also if `last` hides it.
    fn top(d: &str) -> u64 {
        hold(&HISTORY)[&key(d).unwrap()].last().unwrap().info.id
    }

    /// Undo has to refuse, and leave everything as it finds it.
    fn refuses(d: &str, message: &str) {
        let (found, id) = (photo(d), top(d));
        assert_eq!(undo(d, id).unwrap_err(), message);
        assert_eq!(photo(d), found);
        assert_eq!(top(d), id);
    }

    #[test]
    fn refuses_when_the_repository_changed_outside() {
        let d = diverged("outside");
        write(&d, "main.txt", "two\n");
        recorded(&d, Action::Commit, || git(&d, &["commit", "-qam", "two"])).unwrap();
        save(&d, "outside.txt", "x\n");
        refuses(&d, CHANGED);

        recorded(&d, Action::Merge { target: "feature".into() }, || ops::merge(&d, "feature", false)).unwrap();
        git(&d, &["switch", "-q", "-c", "elsewhere"]).unwrap(); // same commit, another branch
        refuses(&d, CHANGED);
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "outside.txt", "y\n");
        refuses(&d, CHANGED);

        for mode in ["soft", "mixed", "hard"] {
            write(&d, "main.txt", format!("changed before {mode}\n"));
            recorded(&d, Action::Reset { mode: mode.into(), sha: "HEAD~1".into() }, || ops::reset(&d, "HEAD~1", mode)).unwrap();
            write(&d, "staged since.txt", mode);
            git(&d, &["add", "staged since.txt"]).unwrap();
            refuses(&d, CHANGED);
        }
        recorded(&d, Action::Reset { mode: "hard".into(), sha: "HEAD".into() }, || ops::reset(&d, "HEAD", "hard")).unwrap_or_default();

        let files = vec!["main.txt".to_string()];
        write(&d, "main.txt", "one\n");
        recorded(&d, Action::Discard { files: files.clone() }, || ops::discard(&d, &files)).unwrap();
        write(&d, "main.txt", "written since\n");
        refuses(&d, CHANGED);

        recorded(&d, Action::CreateBranch { name: "b".into(), switched: false }, || ops::create_branch(&d, "b", None, false)).unwrap();
        git(&d, &["branch", "-f", "b", "HEAD~1"]).unwrap();
        refuses(&d, CHANGED);
        recorded(&d, Action::DeleteTag { name: "t".into() }, || Ok(())).unwrap(); // no such tag: not recorded
        refuses(&d, CHANGED);
    }

    #[test]
    fn hard_reset_keeps_what_was_written_since() {
        let d = repo("hard-since");
        save(&d, "a.txt", "one\n");
        save(&d, "b.txt", "one\n");
        save(&d, "c.txt", "one\n");
        write(&d, "a.txt", "lost\n");
        let before = photo(&d);
        recorded(&d, Action::Reset { mode: "hard".into(), sha: "HEAD~1".into() }, || ops::reset(&d, "HEAD~1", "hard")).unwrap();
        write(&d, "a.txt", "new work\n");
        refuses(&d, CHANGED);
        git(&d, &["checkout", "-q", "--", "a.txt"]).unwrap();
        write(&d, "c.txt", "new work where c.txt goes\n");
        let id = last(&d).unwrap().unwrap().id;
        assert_eq!(undo(&d, id).unwrap_err().params["path"], "c.txt");
        fs::remove_file(Path::new(&d).join("c.txt")).unwrap();
        write(&d, "b.txt", "new work, unrelated\n");
        undo(&d, id).unwrap();
        assert_eq!(read_bytes(&d, "b.txt").unwrap(), b"new work, unrelated\n");
        write(&d, "b.txt", "one\n");
        assert_eq!(photo(&d), before);
    }

    #[test]
    fn new_changes_survive_undoing_a_merge() {
        let d = diverged("since");
        write(&d, ".gitignore", "feature.txt\n");
        git(&d, &["add", "-A"]).unwrap();
        ops::commit(&d, "ignore", false).unwrap();
        let tip = sha(&d, "HEAD");
        let merge = || recorded(&d, Action::Merge { target: "feature".into() }, || ops::merge(&d, "feature", false)).unwrap();

        merge();
        write(&d, "feature.txt", "edited since\n");
        refuses(&d, LOCAL_CHANGES);
        git(&d, &["checkout", "-q", "--", "feature.txt"]).unwrap();
        // Unrelated: one staged and edited again, one only edited, one new.
        write(&d, "base.txt", "staged since\n");
        write(&d, "brand new ñ.txt", "staged since\n");
        git(&d, &["add", "-A"]).unwrap();
        write(&d, "base.txt", "edited since\n");
        write(&d, "main.txt", "edited since\n");
        undo_last(&d).unwrap();
        assert_eq!(sha(&d, "HEAD"), tip);
        assert_eq!(git(&d, &["show", ":base.txt"]).unwrap(), "staged since");
        assert_eq!(git(&d, &["show", ":brand new ñ.txt"]).unwrap(), "staged since");
        assert_eq!(read_bytes(&d, "base.txt").unwrap(), b"edited since\n");
        assert_eq!(git(&d, &["status", "--porcelain", "main.txt"]).unwrap(), "M main.txt");
        assert!(read_bytes(&d, "feature.txt").is_none());
    }

    #[test]
    fn ignored_files_are_not_overwritten() {
        let d = repo("ignored");
        save(&d, "local.env", "committed by mistake\n");
        git(&d, &["switch", "-q", "-c", "fix"]).unwrap();
        git(&d, &["rm", "-q", "local.env"]).unwrap();
        save(&d, ".gitignore", "local.env\n");
        git(&d, &["switch", "-q", "main"]).unwrap();

        recorded(&d, Action::Merge { target: "fix".into() }, || ops::merge(&d, "fix", false)).unwrap();
        write(&d, "local.env", "mine\n");
        assert!(undo_last(&d).unwrap_err().params["path"].contains("local.env"));
        assert_eq!(read_bytes(&d, "local.env").unwrap(), b"mine\n");

        fs::remove_file(Path::new(&d).join("local.env")).unwrap();
        undo_last(&d).unwrap();
        recorded(&d, Action::Checkout { to: "fix".into() }, || ops::checkout(&d, "fix", false)).unwrap();
        write(&d, "local.env", "mine\n");
        assert!(undo_last(&d).unwrap_err().params["path"].contains("local.env"));
        assert_eq!(read_bytes(&d, "local.env").unwrap(), b"mine\n");
    }

    #[test]
    fn renames_that_only_change_case_and_stat_only_changes() {
        let d = repo("case");
        save(&d, "readme.md", "x\n");
        git(&d, &["switch", "-q", "-c", "upper"]).unwrap();
        git(&d, &["mv", "readme.md", "README.md"]).unwrap();
        save(&d, "b.txt", "x\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        let before = photo(&d);
        recorded(&d, Action::Merge { target: "upper".into() }, || ops::merge(&d, "upper", false)).unwrap();
        write(&d, "b.txt", "x\n"); // same content, new date
        undo_last(&d).unwrap();
        assert_eq!(photo(&d), before);
    }

    #[test]
    fn rebase_takes_back_the_branches_it_moved() {
        let d = diverged("update-refs");
        git(&d, &["config", "rebase.updateRefs", "true"]).unwrap();
        git(&d, &["branch", "middle"]).unwrap();
        save(&d, "top.txt", "top\n");
        let middle = sha(&d, "middle");
        let before = photo(&d);
        recorded(&d, Action::Rebase { onto: "feature".into() }, || ops::rebase(&d, "feature")).unwrap();
        assert_ne!(sha(&d, "middle"), middle);
        undo_last(&d).unwrap();
        assert_eq!(photo(&d), before);
    }

    #[test]
    fn submodules_follow_an_undo() {
        use crate::submodules::{self, following};
        let (lib, d) = (repo("sub-lib"), repo("sub-app"));
        save(&lib, "lib.txt", "one\n");
        save(&d, "a.txt", "one\n");
        submodules::add(&d, &lib, "lib", None).unwrap();
        ops::commit(&d, "Add lib", false).unwrap();
        git(&d, &["switch", "-q", "-c", "next"]).unwrap();
        save(&lib, "lib.txt", "two\n");
        submodules::latest(&d, "lib").unwrap();
        ops::stage_all(&d).unwrap();
        ops::commit(&d, "Bump lib", false).unwrap();
        following(&d, || ops::checkout(&d, "main", false)).unwrap();

        let next = sha(&d, "next");
        for (action, work) in [
            (Action::Merge { target: "next".into() }, &(|| ops::merge(&d, "next", false).map(drop)) as &dyn Fn() -> Result<()>),
            (Action::Checkout { to: "next".into() }, &|| ops::checkout(&d, "next", false)),
            (Action::Reset { mode: "hard".into(), sha: next.clone() }, &|| ops::reset(&d, &next, "hard")),
        ] {
            following(&d, || recorded(&d, action, work)).unwrap();
            assert_eq!(read_bytes(&d, "lib/lib.txt").unwrap(), b"two\n");
            following(&d, || undo_last(&d)).unwrap();
            assert_eq!(read_bytes(&d, "lib/lib.txt").unwrap(), b"one\n");
            assert_eq!(git(&d, &["status", "--porcelain"]).unwrap(), "");
        }
        write(&d, "lib/lib.txt", "dirty\n");
        assert!(!can_restore(&d, &["lib".into()]).unwrap());
    }

    #[test]
    fn each_worktree_has_its_history_and_it_has_a_limit() {
        let d = diverged("worktrees");
        let other = format!("{d}-other");
        let _ = fs::remove_dir_all(&other);
        git(&d, &["worktree", "add", "-q", &other, "feature"]).unwrap();
        write(&other, "feature.txt", "two\n");
        git(&other, &["add", "-A"]).unwrap();
        round_trip(&other, "commit", None, Action::Commit, || ops::commit(&other, "two", false));
        recorded(&other, Action::Commit, || ops::commit(&other, "two", false)).unwrap();
        assert!(last(&d).unwrap().is_none());

        // Two threads at once, and more than fit.
        std::thread::scope(|s| {
            for thread in 0..2 {
                let d = &d;
                s.spawn(move || {
                    for n in 0..30 {
                        let name = format!("t{thread}-{n}");
                        recorded(d, Action::CreateTag { name: name.clone() }, || ops::create_tag(d, &name, "HEAD", None)).unwrap();
                    }
                });
            }
        });
        let mut undone = 0;
        while last(&d).unwrap().is_some() {
            undo_last(&d).unwrap();
            undone += 1;
        }
        assert_eq!(undone, MAX_ENTRIES);
        assert_eq!(git(&d, &["tag"]).unwrap().lines().count(), 60 - MAX_ENTRIES);
    }

    #[test]
    fn reads_the_reflog() {
        let d = repo("reflog");
        assert!(reflog(&d, 10).unwrap().is_empty());
        assert!(!Path::new(&d).join(".git/logs/HEAD").exists());
        let first = save(&d, "a.txt", "one\n");
        let second = save(&d, "a.txt", "two: ñ 🎉\n");
        ops::commit(&d, "amended", true).unwrap();
        ops::create_branch(&d, "b", None, true).unwrap();

        let log = reflog(&d, 10).unwrap();
        let actions: Vec<_> = log.iter().map(|e| (e.index, e.action.as_str(), e.message.as_str())).collect();
        assert_eq!(actions, [
            (0, "checkout", "moving from main to b"),
            (1, "commit (amend)", "amended"),
            (2, "commit", "a.txt: two: ñ 🎉"),
            (3, "commit (initial)", "a.txt: one"),
        ]);
        assert_eq!(log[2].id, second);
        assert_eq!(log[2].short_id, second[..7]);
        assert_eq!(log[2].previous.as_ref(), Some(&first));
        assert_eq!(log[3].previous, None);
        assert_eq!(log[2].summary.as_deref(), Some("a.txt: two: ñ 🎉"));
        assert!(log[0].time > 1_600_000_000);
        assert_eq!(reflog(&d, 2).unwrap().len(), 2);

        // The amended commit stops existing.
        #[cfg(unix)] // Windows doesn't delete git's read-only files this way.
        fs::remove_file(Path::new(&d).join(".git/objects").join(&second[..2]).join(&second[2..])).unwrap();
        #[cfg(unix)]
        assert_eq!(reflog(&d, 10).unwrap()[2].summary, None);
    }

    #[test]
    fn returning_to_a_point_keeps_local_changes_both_ways() {
        let d = repo("keep");
        for n in ["one", "two"] {
            write(&d, "f.txt", format!("{n}\n"));
            write(&d, "other.txt", "base\n");
            ops::stage_all(&d).unwrap();
            ops::commit(&d, n, false).unwrap();
        }
        let (first, second) = (git(&d, &["rev-parse", "HEAD~1"]).unwrap(), git(&d, &["rev-parse", "HEAD"]).unwrap());
        write(&d, "other.txt", "mine\n");
        let to = |sha: &str| recorded(&d, Action::Reset { mode: "keep".into(), sha: sha.into() }, || ops::reset(&d, sha, "keep"));
        to(&first).unwrap();
        let text = |f: &str| std::fs::read_to_string(Path::new(&d).join(f)).unwrap();
        assert_eq!((text("f.txt").as_str(), text("other.txt").as_str()), ("one\n", "mine\n"));
        undo(&d, last(&d).unwrap().unwrap().id).unwrap();
        assert_eq!(git(&d, &["rev-parse", "HEAD"]).unwrap(), second);
        assert_eq!((text("f.txt").as_str(), text("other.txt").as_str()), ("two\n", "mine\n"));
        // In the way: git stops and nothing is recorded.
        write(&d, "f.txt", "mine\n");
        to(&first).unwrap_err();
        assert!(last(&d).unwrap().is_none());
    }

    /// main and feature change f.txt, and the merge stops there.
    fn in_conflict(name: &str) -> String {
        let d = repo(name);
        save(&d, "a.txt", "one\n");
        save(&d, "f.txt", "base\n");
        git(&d, &["branch", "spare"]).unwrap();
        git(&d, &["switch", "-q", "-c", "feature"]).unwrap();
        save(&d, "from feature.txt", "feature\n");
        save(&d, "f.txt", "feature\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "f.txt", "main\n");
        d
    }

    #[test]
    fn what_is_deleted_in_the_middle_of_an_operation_comes_back() {
        type Start = (&'static str, fn(&str) -> Result<String>);
        let operations: [Start; 5] = [
            ("merge", |d| ops::merge(d, "feature", false)),
            ("rebase", |d| ops::rebase(d, "feature")),
            ("cherry-pick", |d| ops::cherry_pick(d, "feature")),
            ("revert", |d| ops::revert(d, "HEAD~1")),
            ("bisect", |d| git(d, &["bisect", "start"])),
        ];
        for (state, start) in operations {
            let d = in_conflict(&format!("middle-{state}"));
            if state == "revert" {
                save(&d, "f.txt", "main again\n");
            }
            assert_eq!(start(&d).is_ok(), state == "bisect");
            assert_eq!(worktree::working_status(&d).unwrap().state, state);
            git(&d, &["tag", "v1"]).unwrap();
            write(&d, "a.txt", "mine\n");
            write(&d, "new.txt", "new\n");
            let operation = || ["MERGE_HEAD", "MERGE_MSG", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START"].map(|f| read_bytes(&d, &format!(".git/{f}")));
            let before = operation();

            let files = vec!["a.txt".to_string(), "new.txt".to_string()];
            assert!(can_restore(&d, &files).unwrap());
            round_trip(&d, "discard", Some("2"), Action::Discard { files: files.clone() }, || ops::discard(&d, &files));
            round_trip(&d, "discard", Some("a.txt"), Action::DiscardLines { file: "a.txt".into() }, || ops::discard(&d, &files[..1]));
            round_trip(&d, "deleteBranch", Some("spare"), Action::DeleteBranch { name: "spare".into() }, || ops::delete_branch(&d, "spare", true));
            round_trip(&d, "deleteTag", Some("v1"), Action::DeleteTag { name: "v1".into() }, || ops::delete_tag(&d, "v1"));
            assert_eq!(operation(), before);
            assert_eq!(worktree::working_status(&d).unwrap().state, state);
            if state == "bisect" {
                continue;
            }
            assert!(!can_restore(&d, &["f.txt".into()]).unwrap());

            // Discarded in the middle and undone after finishing.
            recorded(&d, Action::Discard { files: files.clone() }, || ops::discard(&d, &files)).unwrap();
            ops::resolve(&d, "f.txt", "theirs").unwrap();
            ops::sequence(&d, "continue").unwrap();
            undo_last(&d).unwrap();
            assert_eq!(read_bytes(&d, "a.txt").unwrap(), b"mine\n");
            assert_eq!(read_bytes(&d, "new.txt").unwrap(), b"new\n");
        }
    }

    #[cfg(unix)]
    fn read_only(d: &str, folder: &str, yes: bool) {
        use std::os::unix::fs::PermissionsExt;
        let mode = if yes { 0o555 } else { 0o755 };
        fs::set_permissions(Path::new(d).join(folder), fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_discard_that_fails_halfway_can_be_undone() {
        let d = repo("half-discard");
        save(&d, "a.txt", "one\n");
        write(&d, "a.txt", "mine\n");
        write(&d, "locked/new.txt", "new\n");
        let before = photo(&d);
        let files = vec!["a.txt".to_string(), "locked/new.txt".to_string()];
        read_only(&d, "locked", true);
        let error = recorded(&d, Action::Discard { files: files.clone() }, || ops::discard(&d, &files)).unwrap_err();
        assert!(error.text().contains("locked/new.txt"), "{error}");
        assert_eq!(read_bytes(&d, "a.txt").unwrap(), b"one\n");
        assert_eq!(last(&d).unwrap().unwrap().subject.as_deref(), Some("a.txt"));
        undo_last(&d).unwrap();
        read_only(&d, "locked", false);
        assert_eq!(photo(&d), before);

        // Nothing thrown away, nothing to undo.
        recorded(&d, Action::Discard { files: files.clone() }, || Err::<(), _>("no".into())).unwrap_err();
        assert!(last(&d).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn an_undo_that_fails_halfway_can_be_finished() {
        let d = repo("half-undo");
        write(&d, "a.txt", "one\n");
        write(&d, "z/c.txt", "one\n");
        save(&d, "z/b.txt", "one\n");
        save(&d, "a.txt", "two\n");
        for discard in [true, false] {
            write(&d, "a.txt", "mine\n");
            git(&d, &["add", "a.txt"]).unwrap();
            write(&d, "a.txt", "mine too\n");
            write(&d, "z/b.txt", "mine\n");
            let before = photo(&d);
            if discard {
                let files = vec!["a.txt".to_string(), "z/b.txt".to_string()];
                recorded(&d, Action::Discard { files: files.clone() }, || ops::discard(&d, &files)).unwrap();
            } else {
                recorded(&d, Action::Reset { mode: "hard".into(), sha: "HEAD~1".into() }, || ops::reset(&d, "HEAD~1", "hard")).unwrap();
            }
            let id = top(&d);
            read_only(&d, "z", true);
            for _ in 0..2 {
                let error = undo(&d, id).unwrap_err();
                assert!(error == "undoPartly" && error.params["done"] == "1" && error.params["total"] == "2" && error.text().contains("z/b.txt"), "{error}");
                assert_eq!(read_bytes(&d, "a.txt").unwrap(), b"mine too\n");
                assert_eq!(last(&d).unwrap().unwrap().id, id);
            }
            read_only(&d, "z", false);
            // What the user does meanwhile is still safe.
            write(&d, "z/b.txt", "newer\n");
            refuses(&d, CHANGED);
            git(&d, &["checkout", "-q", "--", "z/b.txt"]).unwrap();
            undo(&d, id).unwrap();
            assert_eq!(photo(&d), before);
            assert!(last(&d).unwrap().is_none());
        }
    }

    /// main ignores local.env; "other" has it, and "both" adds it and takes it away.
    fn ignored_here(name: &str) -> String {
        let d = repo(name);
        save(&d, "base.txt", "base\n");
        git(&d, &["switch", "-q", "-c", "other"]).unwrap();
        save(&d, "local.env", "theirs\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, ".gitignore", "*.env\ncache/\n");
        write(&d, "local.env", "mine\n");
        write(&d, "unrelated.env", "mine\n");
        d
    }

    #[test]
    fn ignored_files_the_action_overwrote_come_back() {
        let d = ignored_here("overwritten");
        let other = sha(&d, "other");
        let to = || "other".to_string();
        round_trip(&d, "checkout", None, Action::Checkout { to: to() }, || ops::checkout(&d, "other", false));
        round_trip(&d, "checkout", None, Action::Checkout { to: other.clone() }, || ops::checkout_commit(&d, &other));
        round_trip(&d, "merge", None, Action::Merge { target: to() }, || ops::merge(&d, "other", false));
        round_trip(&d, "rebase", None, Action::Rebase { onto: to() }, || ops::rebase(&d, "other"));
        round_trip(&d, "cherryPick", None, Action::CherryPick { sha: other.clone() }, || ops::cherry_pick(&d, &other));
        round_trip(&d, "reset", None, Action::Reset { mode: "keep".into(), sha: other.clone() }, || ops::reset(&d, &other, "keep"));
        let create = Action::CreateBranch { name: "new".into(), switched: true };
        round_trip(&d, "createBranch", None, create, || ops::create_branch(&d, "new", Some("other"), true));
        // The same content: the action doesn't change it, but undoing deletes it.
        write(&d, "local.env", "theirs\n");
        round_trip(&d, "checkout", None, Action::Checkout { to: to() }, || ops::checkout(&d, "other", false));
        write(&d, "local.env", "mine\n");

        // Files git didn't touch can change meanwhile.
        recorded(&d, Action::Merge { target: to() }, || ops::merge(&d, "other", false)).unwrap();
        write(&d, "unrelated.env", "newer\n");
        undo_last(&d).unwrap();
        assert_eq!(read_bytes(&d, "local.env").unwrap(), b"mine\n");
        assert_eq!(read_bytes(&d, "unrelated.env").unwrap(), b"newer\n");

        // A revert that brings the file back, and a rebase that writes it on the way.
        save(&d, "base.txt", "more\n");
        git(&d, &["rm", "-q", ".gitignore"]).unwrap();
        ops::commit(&d, "no ignore", false).unwrap();
        fs::remove_file(Path::new(&d).join("unrelated.env")).unwrap();
        save(&d, "local.env", "committed\n");
        git(&d, &["rm", "-q", "local.env"]).unwrap();
        ops::commit(&d, "gone", false).unwrap();
        let gone = sha(&d, "HEAD");
        save(&d, ".gitignore", "*.env\n");
        write(&d, "local.env", "mine\n");
        round_trip(&d, "revert", None, Action::Revert { sha: gone.clone() }, || ops::revert(&d, &gone));
        let base = sha(&d, "HEAD");
        write(&d, "local.env", "committed\n");
        git(&d, &["add", "-f", "local.env"]).unwrap();
        ops::commit(&d, "by mistake", false).unwrap();
        git(&d, &["rm", "-q", "local.env"]).unwrap();
        ops::commit(&d, "gone again", false).unwrap();
        git(&d, &["switch", "-q", "-c", "onto", &base]).unwrap();
        save(&d, "onto.txt", "x\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        write(&d, "local.env", "mine\n");
        let interactive = || ["HEAD~1", "HEAD"].map(|rev| ops::RebaseStep { sha: sha(&d, rev), action: "pick".into(), message: None });
        round_trip(&d, "rebase", None, Action::InteractiveRebase, || ops::interactive_rebase(&d, "onto", &interactive()));
        round_trip(&d, "rebase", None, Action::Rebase { onto: "onto".into() }, || ops::rebase(&d, "onto"));
    }

    /// What the user does while a pull downloads is theirs: undoing it leaves it there.
    #[test]
    fn undoing_a_pull_keeps_what_was_done_while_it_downloaded() {
        let remote = repo("meanwhile-remote");
        save(&remote, ".gitignore", "*.env\n");
        save(&remote, "a.txt", "one\n");
        for mode in ["ff", "merge", "rebase"] {
            let script = "echo later > local.env; echo staged > staged.txt; git add staged.txt; echo later > untracked.txt";
            let d = ops::tests::busy_clone(&remote, &format!("meanwhile-{mode}"), script);
            write(&d, "local.env", "before\n");
            save(&remote, "a.txt", &format!("{mode}\n"));
            let before = git(&d, &["rev-parse", "HEAD"]).unwrap();
            ops::pull(&d, mode).unwrap();
            assert_ne!(git(&d, &["rev-parse", "HEAD"]).unwrap(), before);
            undo_last(&d).unwrap();
            assert_eq!(git(&d, &["rev-parse", "HEAD"]).unwrap(), before);
            for (file, text) in [("local.env", "later\n"), ("untracked.txt", "later\n"), ("staged.txt", "staged\n")] {
                assert_eq!(read_bytes(&d, file).unwrap(), text.as_bytes(), "{mode} {file}");
            }
            assert_eq!(git(&d, &["diff", "--cached", "--name-only"]).unwrap(), "staged.txt", "{mode}");
        }

        // In one go with the download there is no telling them apart: nothing to undo.
        let d = ops::tests::busy_clone(&remote, "meanwhile-whole", "echo later > local.env");
        write(&d, "local.env", "before\n");
        git(&d, &["config", "submodule.recurse", "true"]).unwrap();
        save(&remote, "a.txt", "whole\n");
        ops::pull(&d, "ff").unwrap();
        assert_eq!(read_bytes(&d, "a.txt").unwrap(), b"whole\n");
        assert!(last(&d).unwrap().is_none());
    }

    #[test]
    fn ignored_files_a_pull_overwrote_come_back_or_there_is_no_undo() {
        let remote = repo("overwritten-remote");
        save(&remote, ".gitignore", "*.env\ncache/\n");
        let d = repo("overwritten-pull");
        git(&d, &["remote", "add", "origin", &remote]).unwrap();
        ops::fetch(&d).unwrap();
        ops::checkout(&d, "origin/main", true).unwrap();
        write(&d, "local.env", "mine\n");
        write(&d, "cache/x.txt", "mine\n");
        write(&d, "big.env", vec![b'x'; MAX_WATCHED as usize + 1]);
        git(&remote, &["commit", "-q", "--allow-empty", "-m", "empty"]).unwrap();
        let force = |file: &str| {
            write(&remote, file, "theirs\n");
            git(&remote, &["add", "-f", file]).unwrap();
            ops::commit(&remote, file, false).unwrap();
            ops::fetch(&d).unwrap();
        };
        force("local.env");
        for mode in ["ff", "rebase"] {
            round_trip(&d, "pull", None, Action::Pull, || ops::pull_unrecorded(&d, mode));
        }
        assert_eq!(read_bytes(&d, "local.env").unwrap(), b"mine\n");

        // No copy of these: nothing to offer.
        for file in ["big.env", "cache/x.txt"] {
            force(file);
            recorded(&d, Action::Pull, || ops::pull_unrecorded(&d, "ff")).unwrap();
            assert_eq!(read_bytes(&d, file).unwrap(), b"theirs\n");
            assert!(last(&d).unwrap().is_none());
        }
    }

    #[test]
    fn hard_reset_copies_files_marked_as_unchanged() {
        let d = repo("assume");
        save(&d, "b.txt", "one\n");
        save(&d, "a.txt", "one\n");
        save(&d, "a.txt", "two\n");
        git(&d, &["update-index", "--assume-unchanged", "a.txt", "b.txt"]).unwrap();
        // Git only refuses for a file that is different in the other commit.
        for (to, file) in [("HEAD~1", "b.txt"), ("HEAD", "a.txt")] {
            write(&d, file, "mine\n");
            round_trip(&d, "reset", None, Action::Reset { mode: "hard".into(), sha: to.into() }, || ops::reset(&d, to, "hard"));
        }
        assert_eq!(git(&d, &["ls-files", "-v"]).unwrap(), "h a.txt\nh b.txt");
    }

    #[test]
    fn sparse_checkouts_stay_sparse() {
        let d = repo("sparse");
        write(&d, "in/a.txt", "one\n");
        write(&d, "out/gone.txt", "one\n");
        save(&d, "out/b.txt", "one\n");
        write(&d, "in/a.txt", "two\n");
        write(&d, "out/new.txt", "two\n");
        fs::remove_file(Path::new(&d).join("out/gone.txt")).unwrap();
        save(&d, "out/b.txt", "two\n");
        git(&d, &["switch", "-q", "-c", "side", "HEAD~1"]).unwrap();
        save(&d, "in/side.txt", "side\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        git(&d, &["sparse-checkout", "set", "in"]).unwrap();
        assert!(!Path::new(&d).join("out").exists());
        for mode in ["soft", "mixed", "hard", "keep"] {
            round_trip(&d, "reset", None, Action::Reset { mode: mode.into(), sha: "HEAD~1".into() }, || ops::reset(&d, "HEAD~1", mode));
            assert_eq!(git(&d, &["status", "--porcelain"]).unwrap(), "");
        }
        round_trip(&d, "merge", None, Action::Merge { target: "side".into() }, || ops::merge(&d, "side", false));
        round_trip(&d, "rebase", None, Action::Rebase { onto: "side".into() }, || ops::rebase(&d, "side"));
    }

    #[test]
    fn last_hides_what_can_no_longer_be_undone() {
        let d = in_conflict("hides");
        save(&d, "a.txt", "two\n");
        recorded(&d, Action::Commit, || git(&d, &["commit", "-q", "--allow-empty", "-m", "x"])).unwrap();
        let (id, tip) = (last(&d).unwrap().unwrap().id, sha(&d, "HEAD"));

        recorded(&d, Action::Merge { target: "feature".into() }, || ops::merge(&d, "feature", false)).unwrap_err();
        assert!(last(&d).unwrap().is_none());
        ops::resolve(&d, "f.txt", "ours").unwrap();
        ops::sequence(&d, "continue").unwrap();
        assert!(last(&d).unwrap().is_none());
        // Back where it was, it can be undone again.
        git(&d, &["reset", "-q", "--keep", &tip]).unwrap();
        assert_eq!(last(&d).unwrap().unwrap().id, id);
        undo(&d, id).unwrap();

        recorded(&d, Action::DeleteBranch { name: "spare".into() }, || ops::delete_branch(&d, "spare", true)).unwrap();
        git(&d, &["branch", "spare"]).unwrap();
        assert!(last(&d).unwrap().is_none());
        recorded(&d, Action::CreateTag { name: "t".into() }, || ops::create_tag(&d, "t", "HEAD", None)).unwrap();
        git(&d, &["tag", "-d", "t"]).unwrap();
        assert!(last(&d).unwrap().is_none());
        write(&d, "a.txt", "stashed\n");
        ops::stash_save(&d, None, false).unwrap();
        let stash = sha(&d, "stash@{0}");
        recorded(&d, Action::DropStash { index: 0 }, || ops::stash_action(&d, "drop", 0)).unwrap();
        assert!(last(&d).unwrap().is_some());
        git(&d, &["stash", "store", &stash]).unwrap();
        assert!(last(&d).unwrap().is_none());
    }
}
