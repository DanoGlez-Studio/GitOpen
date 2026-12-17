//! Working directory reads: what changed, and the diff of a single file.

use std::path::Path;

use git2::{Delta, Diff, DiffOptions, FileMode, Oid, Repository, Status, StatusOptions};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::lfs;
use crate::ops;
use crate::patch;
use crate::submodules::{self, SubmoduleChange, SubmoduleDiff};

pub fn err(e: git2::Error) -> Error {
    e.into()
}

pub fn open(path: &str) -> Result<Repository> {
    Repository::open(path).map_err(err)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StatusEntry {
    pub path: String,
    pub old_path: Option<String>,
    /// "added" | "deleted" | "modified" | "renamed" | "typechange" | "untracked" | "conflicted"
    pub status: &'static str,
    /// Set when the entry is a submodule, or (if untracked) another repository inside this one.
    pub submodule: Option<SubmoduleChange>,
    /// For a conflicted file: the side that doesn't have it, if any.
    pub gone: Option<Gone>,
}

/// The sides of a conflict as git names them. In a rebase "ours" is the branch
/// being rebased onto and "theirs" the user's own commit, so the interface must
/// never call them "mine" and "the other one".
#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Gone {
    Ours,
    Theirs,
    Both,
}

/// Which side of the conflict over `file` doesn't have it. `None` if both do,
/// or if the file isn't in conflict.
pub fn gone_side(repo: &Repository, file: &str) -> Option<Gone> {
    let index = repo.index().ok()?;
    let conflict = index
        .conflicts()
        .ok()?
        .flatten()
        .find(|c| [&c.our, &c.their, &c.ancestor].into_iter().flatten().any(|e| e.path == file.as_bytes()))?;
    match (conflict.our, conflict.their) {
        (Some(_), Some(_)) => None,
        (None, Some(_)) => Some(Gone::Ours),
        (Some(_), None) => Some(Gone::Theirs),
        (None, None) => Some(Gone::Both),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingStatus {
    pub staged: Vec<StatusEntry>,
    pub unstaged: Vec<StatusEntry>,
    pub conflicted: Vec<StatusEntry>,
    /// "clean" | "merge" | "rebase" | "cherry-pick" | "revert" | "bisect" | "apply"
    pub state: &'static str,
    /// Message git prepared for the operation in progress (MERGE_MSG), if any.
    pub prepared_message: Option<String>,
    /// HEAD has no commits yet.
    pub unborn: bool,
}

fn state_name(repo: &Repository) -> &'static str {
    use git2::RepositoryState::*;
    match repo.state() {
        Clean => "clean",
        Merge => "merge",
        Revert | RevertSequence => "revert",
        CherryPick | CherryPickSequence => "cherry-pick",
        Bisect => "bisect",
        Rebase | RebaseInteractive | RebaseMerge => "rebase",
        ApplyMailbox | ApplyMailboxOrRebase => "apply",
    }
}

pub fn working_status(path: &str) -> Result<WorkingStatus> {
    read_status(path).map(|(status, _)| status)
}

/// With the files left out because only their date has changed, which git may still store.
pub fn read_status(path: &str) -> Result<(WorkingStatus, Vec<String>)> {
    let repo = open(path)?;
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .renames_head_to_index(true)
        .renames_index_to_workdir(true)
        .include_ignored(false);

    let (mut staged, mut unstaged, mut conflicted) = (Vec::new(), Vec::new(), Vec::new());
    let mut same = Vec::new();
    for e in repo.statuses(Some(&mut opts)).map_err(err)?.iter() {
        let s = e.status();
        let path = e.path().unwrap_or("").to_string();
        if s.contains(Status::CONFLICTED) {
            let gone = gone_side(&repo, &path);
            conflicted.push(StatusEntry { path, old_path: None, status: "conflicted", submodule: None, gone });
            continue;
        }

        let index = if s.contains(Status::INDEX_NEW) {
            Some("added")
        } else if s.contains(Status::INDEX_DELETED) {
            Some("deleted")
        } else if s.contains(Status::INDEX_RENAMED) {
            Some("renamed")
        } else if s.contains(Status::INDEX_TYPECHANGE) {
            Some("typechange")
        } else if s.contains(Status::INDEX_MODIFIED) {
            Some("modified")
        } else {
            None
        };
        if let Some(status) = index {
            let old_path = e
                .head_to_index()
                .filter(|d| d.status() == Delta::Renamed)
                .and_then(|d| d.old_file().path().map(|p| p.to_string_lossy().into_owned()));
            let new_path = e
                .head_to_index()
                .and_then(|d| d.new_file().path().map(|p| p.to_string_lossy().into_owned()))
                .unwrap_or_else(|| path.clone());
            let submodule = e.head_to_index().and_then(|d| submodules::change(&repo, &d, false));
            staged.push(StatusEntry { path: new_path, old_path, status, submodule, gone: None });
        }

        let work = if lfs::only_looks_changed(&repo, &e) {
            same.push(path.clone());
            None
        } else if s.contains(Status::WT_NEW) {
            Some("untracked")
        } else if s.contains(Status::WT_DELETED) {
            Some("deleted")
        } else if s.contains(Status::WT_RENAMED) {
            Some("renamed")
        } else if s.contains(Status::WT_TYPECHANGE) {
            Some("typechange")
        } else if s.contains(Status::WT_MODIFIED) {
            Some("modified")
        } else {
            None
        };
        if let Some(status) = work {
            let old_path = e
                .index_to_workdir()
                .filter(|d| d.status() == Delta::Renamed)
                .and_then(|d| d.old_file().path().map(|p| p.to_string_lossy().into_owned()));
            let new_path = e
                .index_to_workdir()
                .and_then(|d| d.new_file().path().map(|p| p.to_string_lossy().into_owned()))
                .unwrap_or_else(|| path.clone());
            let submodule = e.index_to_workdir().and_then(|d| submodules::change(&repo, &d, true));
            // Git writes a repository inside this one as a folder, "vendor/lib/".
            let path = if submodule.is_some() { new_path.trim_end_matches('/').to_string() } else { new_path };
            unstaged.push(StatusEntry { path, old_path, status, submodule, gone: None });
        }
    }

    for list in [&mut staged, &mut unstaged, &mut conflicted] {
        list.sort_by(|a, b| a.path.cmp(&b.path));
    }

    let prepared_message = std::fs::read_to_string(repo.path().join("MERGE_MSG"))
        .ok()
        .map(|m| m.lines().filter(|l| !l.starts_with('#')).collect::<Vec<_>>().join("\n").trim().to_string())
        .filter(|m| !m.is_empty());

    let status = WorkingStatus {
        staged,
        unstaged,
        conflicted,
        state: state_name(&repo),
        prepared_message,
        unborn: repo.head().is_err(),
    };
    Ok((status, same))
}

/// Which two versions of a file to compare.
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum DiffSource {
    /// Index → working directory (what `git add` would stage).
    Unstaged,
    /// HEAD → index (what the next commit contains).
    Staged,
    /// A commit against its first parent.
    Commit,
    /// Any commit against another, the `base`.
    Compare,
}

impl DiffSource {
    /// Between commits: nothing in it depends on the index or the working directory.
    pub fn in_history(self) -> bool {
        matches!(self, DiffSource::Commit | DiffSource::Compare)
    }
}

/// How to compare them.
#[derive(Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct DiffOpts {
    /// Unchanged lines around each change. A large number gives the whole file.
    pub context: u32,
    pub ignore_whitespace: bool,
}

impl Default for DiffOpts {
    fn default() -> Self {
        DiffOpts { context: 3, ignore_whitespace: false }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    /// "+" | "-" | " " | "\\" (no newline at end of file)
    pub kind: String,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
    pub text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub header: String,
    /// Changes when the hunk does. Applying it sends this back, so that nobody
    /// stages or discards something other than what they saw.
    pub fingerprint: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    /// Set when the path is a submodule; then there are no hunks.
    pub submodule: Option<SubmoduleDiff>,
    /// The file has merge conflicts: `hunks` holds the working file with its
    /// sections marked "<" (ours), ">" (theirs) and "=" (marker lines).
    pub conflict: bool,
    /// For a conflict: the side that doesn't have the file, if any.
    pub gone: Option<Gone>,
    pub old_path: Option<String>,
    pub binary: bool,
    /// Too big to show; the hunks are left out.
    pub too_large: bool,
    /// Git filters the file on its way into the repository, so it can only be
    /// staged, unstaged or discarded whole. Always false in a commit.
    pub filtered: bool,
    /// Set when a side is in Git LFS. The hunks are then those of the real files, if
    /// they are here and are text.
    pub lfs: Option<lfs::Versions>,
    pub hunks: Vec<DiffHunk>,
    pub additions: usize,
    pub deletions: usize,
}

const MAX_DIFF_LINES: usize = 20_000;

/// Enough for the whole of any file worth reading, and far from overflowing
/// libgit2's arithmetic, which doubles it in 32 bits on Windows.
const MAX_CONTEXT: u32 = 1_000_000;

fn diff_options(opts: DiffOpts) -> DiffOptions {
    let mut o = DiffOptions::new();
    o.context_lines(opts.context.min(MAX_CONTEXT)).ignore_whitespace(opts.ignore_whitespace);
    o
}

fn with_untracked(o: &mut DiffOptions) -> &mut DiffOptions {
    o.include_untracked(true).recurse_untracked_dirs(true).show_untracked_content(true)
}

pub fn build_diff<'r>(
    repo: &'r Repository,
    source: DiffSource,
    file: &str,
    commit: Option<&str>,
    base: Option<&str>,
    opts: DiffOpts,
) -> Result<Diff<'r>> {
    if source.in_history() {
        let find = |id: Option<&str>| repo.find_commit(Oid::from_str(id.ok_or("badCommit")?).map_err(err)?).map_err(err);
        let commit = find(commit)?;
        let tree = commit.tree().map_err(err)?;
        let parent = match source {
            DiffSource::Compare => Some(find(base)?.tree().map_err(err)?),
            _ => commit.parent(0).ok().and_then(|p| p.tree().ok()),
        };
        // A rename has two paths: diff the whole commit and find the file in it.
        let mut d = repo.diff_tree_to_tree(parent.as_ref(), Some(&tree), Some(&mut diff_options(opts))).map_err(err)?;
        d.find_similar(None).map_err(err)?;
        return Ok(d);
    }

    let compare = |o: &mut DiffOptions| {
        if source == DiffSource::Unstaged {
            return repo.diff_index_to_workdir(None, Some(o)).map_err(err);
        }
        let head = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
        repo.diff_tree_to_index(head.as_ref(), None, Some(o)).map_err(err)
    };
    let mut one = diff_options(opts);
    let diff = compare(with_untracked(&mut one).pathspec(file).disable_pathspec_match(true))?;

    // On its own, a renamed file looks like a new one. Only then is it worth
    // comparing everything, and only if some file is gone.
    let new = diff.deltas().any(|d| matches!(d.status(), Delta::Added | Delta::Untracked));
    if !new || !compare(&mut diff_options(opts))?.deltas().any(|d| d.status() == Delta::Deleted) {
        return Ok(diff);
    }
    let mut all = compare(with_untracked(&mut diff_options(opts)))?;
    // Same search as `working_status`, so both agree on what is a rename.
    let mut find = git2::DiffFindOptions::new();
    find.renames(true).for_untracked(true);
    all.find_similar(Some(&mut find)).map_err(err)?;
    Ok(all)
}

/// The paths of a change: two if it is a rename.
pub fn delta_paths(delta: &git2::DiffDelta) -> Vec<String> {
    let mut paths: Vec<String> =
        [delta.old_file(), delta.new_file()].iter().filter_map(|f| f.path()).map(|p| p.to_string_lossy().into_owned()).collect();
    paths.dedup();
    paths
}

pub fn delta_index(diff: &Diff, file: &str) -> Option<usize> {
    let file = Some(Path::new(file));
    // A commit may rename a file and create another with its old name.
    let new = diff.deltas().position(|d| d.new_file().path() == file);
    new.or_else(|| diff.deltas().position(|d| d.old_file().path() == file))
}

pub fn in_conflict(repo: &Repository, file: &str) -> bool {
    repo.status_file(Path::new(file)).is_ok_and(|s| s.contains(Status::CONFLICTED))
}

/// Whether the file on disk is not the one of the last commit, so writing over it
/// may lose something. Also true if git ignores it. Not for a folder: nothing
/// writes over one (see `ops::restore_file`).
pub fn file_changed(path: &str, file: &str) -> Result<bool> {
    let repo = open(path)?;
    let workdir = repo.workdir().ok_or("noWorkdir")?;
    if std::fs::symlink_metadata(workdir.join(file)).map_or(true, |m| m.is_dir()) {
        return Ok(false);
    }
    Ok(repo.status_file(Path::new(file)).map_or(true, |s| !s.is_empty()))
}

/// The working copy of a conflicted file, with the conflict sections marked.
fn conflict_view(repo: &Repository, file: &str) -> Result<FileDiff> {
    let workdir = repo.workdir().ok_or("noWorkdir")?;
    let gone = gone_side(repo, file);
    let full = workdir.join(file);
    if gone.is_some() && !full.exists() {
        return Ok(FileDiff { path: file.into(), conflict: true, gone, ..Default::default() });
    }
    if let Some(versions) = lfs::in_conflict(repo, file) {
        return Ok(FileDiff { path: file.into(), conflict: true, gone, lfs: Some(versions), ..Default::default() });
    }
    let bytes = std::fs::read(full).map_err(Error::from)?;
    if bytes.contains(&0) {
        return Ok(FileDiff { path: file.into(), conflict: true, gone, binary: true, ..Default::default() });
    }
    let text = String::from_utf8_lossy(&bytes);
    let (mut lines, mut side) = (Vec::new(), ' ');
    for (i, line) in text.lines().enumerate() {
        let kind = if line.starts_with("<<<<<<<") {
            side = '<';
            '='
        } else if line.starts_with("|||||||") {
            side = '|';
            '='
        } else if line.starts_with("=======") && side != ' ' {
            side = '>';
            '='
        } else if line.starts_with(">>>>>>>") && side != ' ' {
            side = ' ';
            '='
        } else {
            side
        };
        let n = Some(i as u32 + 1);
        lines.push(DiffLine { kind: kind.to_string(), old_no: None, new_no: n, text: line.to_string() });
    }
    let too_large = lines.len() > MAX_DIFF_LINES;
    Ok(FileDiff {
        path: file.into(),
        conflict: true,
        gone,
        too_large,
        hunks: if too_large { vec![] } else { vec![DiffHunk { header: String::new(), fingerprint: patch::hash(&bytes)?, lines }] },
        ..Default::default()
    })
}

pub fn file_diff(
    path: &str,
    source: DiffSource,
    file: &str,
    commit: Option<&str>,
    base: Option<&str>,
    opts: DiffOpts,
) -> Result<FileDiff> {
    let repo = open(path)?;
    if !source.in_history() && submodules::in_conflict(&repo, file) {
        return Err(submodules::CONFLICT_HELP.into());
    }
    if !source.in_history() && in_conflict(&repo, file) {
        return conflict_view(&repo, file);
    }
    let diff = build_diff(&repo, source, file, commit, base, opts)?;
    let Some(i) = delta_index(&diff, file) else {
        return Ok(FileDiff { path: file.into(), ..Default::default() });
    };
    let delta = diff.get_delta(i).unwrap();
    if let Some(change) = submodules::change(&repo, &delta, source == DiffSource::Unstaged) {
        let root = repo.workdir().unwrap_or_else(|| repo.path());
        return Ok(FileDiff { path: file.into(), submodule: Some(submodules::diff(root, file, change)), ..Default::default() });
    }
    let old_path = (delta.status() == Delta::Renamed)
        .then(|| delta.old_file().path().map(|p| p.to_string_lossy().into_owned()))
        .flatten();

    if let Some(sides) = lfs::sides(&repo, source, &delta)? {
        // Line by line nothing could be staged: what is stored is the pointer.
        let filtered = !source.in_history();
        let found = FileDiff { path: file.into(), old_path, filtered, lfs: Some(sides.versions()), ..Default::default() };
        let read = |side: &Option<lfs::Side>| side.as_ref().map_or(Some(Vec::new()), |s| s.read(&repo, MAX_SIDE_BYTES.into()));
        let (Some(old), Some(new)) = (read(&sides.old), read(&sides.new)) else { return Ok(found) };
        let patch = git2::Patch::from_buffers(&old, None, &new, None, Some(&mut diff_options(opts))).map_err(err)?;
        return Ok(FileDiff { filtered, lfs: found.lfs, ..patch_view(&patch, file, found.old_path)? });
    }

    let Some(patch) = git2::Patch::from_diff(&diff, i).map_err(err)? else {
        return Ok(FileDiff { path: file.into(), old_path, binary: true, ..Default::default() });
    };
    let view = patch_view(&patch, file, old_path)?;
    // If this fails the diff is still worth showing: applying part of it asks again.
    let filtered = !source.in_history() && !view.hunks.is_empty() && ops::filtered(path, &delta_paths(&delta)).unwrap_or(false);
    Ok(FileDiff { filtered, ..view })
}

fn patch_view(patch: &git2::Patch, file: &str, old_path: Option<String>) -> Result<FileDiff> {
    let binary = patch.delta().flags().is_binary();
    let (_, additions, deletions) = patch.line_stats().map_err(err)?;
    let too_large = additions + deletions > MAX_DIFF_LINES;

    let mut hunks = Vec::new();
    if !binary && !too_large {
        for h in 0..patch.num_hunks() {
            let hunk = patch::read_hunk(patch, h)?;
            let lines = hunk
                .lines
                .iter()
                .map(|l| {
                    let text = l.content.strip_suffix(b"\n").map(|t| t.strip_suffix(b"\r").unwrap_or(t)).unwrap_or(l.content);
                    DiffLine {
                        kind: (l.kind as char).to_string(),
                        old_no: l.old_no,
                        new_no: l.new_no,
                        text: String::from_utf8_lossy(text).into_owned(),
                    }
                })
                .collect();
            hunks.push(DiffHunk { header: hunk.header.clone(), fingerprint: hunk.fingerprint()?, lines });
        }
    }
    Ok(FileDiff { path: file.into(), old_path, binary, too_large, hunks, additions, deletions, ..Default::default() })
}

/// The full text of the two versions a diff compares, to give its lines the
/// context a hunk lacks. A side is `None` when it doesn't exist or can't be
/// shown as text: binary, not UTF-8 or larger than `MAX_SIDE_BYTES`.
#[derive(Serialize, Default)]
pub struct FileSides {
    pub old: Option<String>,
    pub new: Option<String>,
}

const MAX_SIDE_BYTES: u32 = 2 * 1024 * 1024;

fn side_text(bytes: Vec<u8>) -> Option<String> {
    if bytes.len() > MAX_SIDE_BYTES as usize || bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn blob_text(repo: &Repository, id: Oid) -> Option<String> {
    let blob = repo.find_blob(id).ok()?;
    if blob.size() > MAX_SIDE_BYTES as usize { None } else { side_text(blob.content().to_vec()) }
}

/// A file on disk as the diff sees it: after the filters git runs to store it,
/// such as the one for line endings. libgit2 only shows that through a diff, so
/// this reads the new side of one that spans the whole file.
fn worktree_text(repo: &Repository, file: &str, indexed: &Option<String>) -> Result<Option<String>> {
    let on_disk = repo.workdir().and_then(|w| std::fs::symlink_metadata(w.join(file)).ok());
    if on_disk.is_none_or(|m| m.len() > MAX_SIDE_BYTES as u64) {
        return Ok(None);
    }
    let mut o = DiffOptions::new();
    with_untracked(&mut o).pathspec(file).disable_pathspec_match(true).force_text(true).context_lines(MAX_SIDE_BYTES);
    let diff = repo.diff_index_to_workdir(None, Some(&mut o)).map_err(err)?;
    let patch = match delta_index(&diff, file) {
        Some(i) => git2::Patch::from_diff(&diff, i).map_err(err)?,
        None => None,
    };
    let Some(patch) = patch.filter(|p| p.num_hunks() > 0) else {
        let new = diff.deltas().any(|d| d.status() == Delta::Untracked);
        return Ok(if new { Some(String::new()) } else { indexed.clone() });
    };
    let mut bytes = Vec::new();
    for h in 0..patch.num_hunks() {
        for line in patch::read_hunk(&patch, h)?.lines.iter().filter(|l| matches!(l.kind, b' ' | b'+')) {
            bytes.extend_from_slice(line.content);
        }
    }
    Ok(side_text(bytes))
}

pub fn file_sides(path: &str, source: DiffSource, file: &str, commit: Option<&str>, base: Option<&str>) -> Result<FileSides> {
    let repo = open(path)?;
    if !source.in_history() && in_conflict(&repo, file) {
        // `conflict_view` shows the file on disk as it is.
        let disk = repo.workdir().and_then(|w| std::fs::read(w.join(file)).ok());
        return Ok(FileSides { old: None, new: disk.and_then(side_text) });
    }
    let diff = build_diff(&repo, source, file, commit, base, DiffOpts::default())?;
    let Some(delta) = delta_index(&diff, file).and_then(|i| diff.get_delta(i)) else {
        return Ok(FileSides::default());
    };
    let repository = |f: git2::DiffFile| matches!(f.mode(), FileMode::Commit | FileMode::Tree);
    if repository(delta.old_file()) || repository(delta.new_file()) {
        return Ok(FileSides::default());
    }
    if let Some(sides) = lfs::sides(&repo, source, &delta)? {
        let text = |side: Option<lfs::Side>| side.and_then(|s| s.read(&repo, MAX_SIDE_BYTES.into())).and_then(side_text);
        return Ok(FileSides { old: text(sides.old), new: text(sides.new) });
    }
    let old = blob_text(&repo, delta.old_file().id());
    let new = match source {
        _ if delta.status() == Delta::Deleted => None,
        DiffSource::Unstaged => worktree_text(&repo, file, &old)?,
        _ => blob_text(&repo, delta.new_file().id()),
    };
    Ok(FileSides { old, new })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: usize,
    pub message: String,
    pub id: String,
}

pub fn stash_list(path: &str) -> Result<Vec<StashEntry>> {
    let mut repo = open(path)?;
    let mut out = Vec::new();
    repo.stash_foreach(|index, message, id| {
        out.push(StashEntry { index, message: message.to_string(), id: id.to_string() });
        true
    })
    .map_err(err)?;
    Ok(out)
}

/// The last commit's full message, to prefill "amend".
pub fn head_message(path: &str) -> Result<String> {
    let repo = open(path)?;
    let commit = repo.head().map_err(err)?.peel_to_commit().map_err(err)?;
    Ok(commit.message().unwrap_or("").trim_end().to_string())
}
