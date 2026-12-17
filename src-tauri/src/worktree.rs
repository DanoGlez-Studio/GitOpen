//! Working directory reads: what changed, and the diff of a single file.

use std::path::Path;

use git2::{Delta, Diff, DiffOptions, Oid, Repository, Status, StatusOptions};
use serde::{Deserialize, Serialize};

use crate::git::Result;
use crate::submodules::{self, SubmoduleChange, SubmoduleDiff};

fn err(e: git2::Error) -> String {
    e.message().to_string()
}

fn open(path: &str) -> Result<Repository> {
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
    let repo = open(path)?;
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .renames_head_to_index(true)
        .renames_index_to_workdir(true)
        .include_ignored(false);

    let (mut staged, mut unstaged, mut conflicted) = (Vec::new(), Vec::new(), Vec::new());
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

        let work = if s.contains(Status::WT_NEW) {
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

    Ok(WorkingStatus {
        staged,
        unstaged,
        conflicted,
        state: state_name(&repo),
        prepared_message,
        unborn: repo.head().is_err(),
    })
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
    pub hunks: Vec<DiffHunk>,
    pub additions: usize,
    pub deletions: usize,
}

const MAX_DIFF_LINES: usize = 20_000;

fn build_diff<'r>(repo: &'r Repository, source: DiffSource, file: &str, commit: Option<&str>) -> Result<Diff<'r>> {
    let mut opts = DiffOptions::new();
    opts.pathspec(file).disable_pathspec_match(true).context_lines(3);

    let mut diff = match source {
        DiffSource::Unstaged => {
            opts.include_untracked(true).recurse_untracked_dirs(true).show_untracked_content(true);
            repo.diff_index_to_workdir(None, Some(&mut opts)).map_err(err)?
        }
        DiffSource::Staged => {
            let head = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
            repo.diff_tree_to_index(head.as_ref(), None, Some(&mut opts)).map_err(err)?
        }
        DiffSource::Commit => {
            let id = commit.ok_or("Falta el commit")?;
            let commit = repo.find_commit(Oid::from_str(id).map_err(err)?).map_err(err)?;
            let tree = commit.tree().map_err(err)?;
            let parent = commit.parent(0).ok().and_then(|p| p.tree().ok());
            // A rename has two paths: diff the whole commit and keep the match below.
            let mut all = DiffOptions::new();
            all.context_lines(3);
            let mut d = repo.diff_tree_to_tree(parent.as_ref(), Some(&tree), Some(&mut all)).map_err(err)?;
            d.find_similar(None).map_err(err)?;
            return Ok(d);
        }
    };
    let mut find = git2::DiffFindOptions::new();
    find.renames(true);
    diff.find_similar(Some(&mut find)).map_err(err)?;
    Ok(diff)
}

fn delta_index(diff: &Diff, file: &str) -> Option<usize> {
    diff.deltas().position(|d| {
        let new = d.new_file().path().map(|p| p == Path::new(file)).unwrap_or(false);
        let old = d.old_file().path().map(|p| p == Path::new(file)).unwrap_or(false);
        new || old
    })
}

/// The working copy of a conflicted file, with the conflict sections marked.
fn conflict_view(repo: &Repository, file: &str) -> Result<FileDiff> {
    let workdir = repo.workdir().ok_or("Repositorio sin directorio de trabajo")?;
    let gone = gone_side(repo, file);
    let full = workdir.join(file);
    if gone.is_some() && !full.exists() {
        return Ok(FileDiff { path: file.into(), conflict: true, gone, ..Default::default() });
    }
    let bytes = std::fs::read(full).map_err(|e| e.to_string())?;
    if bytes.contains(&0) {
        return Ok(FileDiff { path: file.into(), conflict: true, gone, binary: true, ..Default::default() });
    }
    let text = String::from_utf8_lossy(&bytes);
    let (mut lines, mut side, mut conflicts) = (Vec::new(), ' ', 0);
    for (i, line) in text.lines().enumerate() {
        let kind = if line.starts_with("<<<<<<<") {
            conflicts += 1;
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
    let header = match conflicts {
        // Nothing to compare: one side deleted the file and the other changed it.
        0 if gone.is_some() => "Contenido actual del archivo".to_string(),
        1 => "1 conflicto".to_string(),
        n => format!("{n} conflictos"),
    };
    Ok(FileDiff {
        path: file.into(),
        conflict: true,
        gone,
        too_large,
        hunks: if too_large { vec![] } else { vec![DiffHunk { header, lines }] },
        ..Default::default()
    })
}

pub fn file_diff(path: &str, source: DiffSource, file: &str, commit: Option<&str>) -> Result<FileDiff> {
    let repo = open(path)?;
    if source != DiffSource::Commit && submodules::in_conflict(&repo, file) {
        return Err(submodules::CONFLICT_HELP.into());
    }
    if source != DiffSource::Commit && repo.status_file(Path::new(file)).map(|s| s.contains(Status::CONFLICTED)).unwrap_or(false) {
        return conflict_view(&repo, file);
    }
    let diff = build_diff(&repo, source, file, commit)?;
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

    let Some(mut patch) = git2::Patch::from_diff(&diff, i).map_err(err)? else {
        return Ok(FileDiff { path: file.into(), old_path, binary: true, ..Default::default() });
    };
    let binary = patch.delta().flags().is_binary();
    let (_, additions, deletions) = patch.line_stats().map_err(err)?;
    let too_large = additions + deletions > MAX_DIFF_LINES;

    let mut hunks = Vec::new();
    if !binary && !too_large {
        for h in 0..patch.num_hunks() {
            let (hunk, n) = patch.hunk(h).map_err(err)?;
            let header = String::from_utf8_lossy(hunk.header()).trim_end().to_string();
            let mut lines = Vec::with_capacity(n);
            for l in 0..n {
                let line = patch.line_in_hunk(h, l).map_err(err)?;
                let kind = match line.origin() {
                    '+' | '>' => "+",
                    '-' | '<' => "-",
                    '=' => "\\",
                    _ => " ",
                };
                let mut text = String::from_utf8_lossy(line.content()).into_owned();
                if text.ends_with('\n') {
                    text.pop();
                    if text.ends_with('\r') {
                        text.pop();
                    }
                }
                lines.push(DiffLine { kind: kind.into(), old_no: line.old_lineno(), new_no: line.new_lineno(), text });
            }
            hunks.push(DiffHunk { header, lines });
        }
    }
    let _ = &mut patch;
    Ok(FileDiff { path: file.into(), old_path, binary, too_large, hunks, additions, deletions, ..Default::default() })
}

/// The patch for one hunk of a file, ready for `git apply`.
pub fn hunk_patch(path: &str, source: DiffSource, file: &str, hunk: usize) -> Result<String> {
    let repo = open(path)?;
    let diff = build_diff(&repo, source, file, None)?;
    let i = delta_index(&diff, file).ok_or("El archivo ya no tiene cambios")?;
    let mut patch = git2::Patch::from_diff(&diff, i).map_err(err)?.ok_or("Archivo binario")?;
    let buf = patch.to_buf().map_err(err)?;
    let text = String::from_utf8_lossy(&buf);

    // Split the patch into its file header and its hunks.
    let mut header = String::new();
    let mut hunks: Vec<String> = Vec::new();
    for line in text.split_inclusive('\n') {
        if line.starts_with("@@") {
            hunks.push(String::new());
        }
        match hunks.last_mut() {
            Some(h) => h.push_str(line),
            None => header.push_str(line),
        }
    }
    let chosen = hunks.get(hunk).ok_or("Ese bloque ya no existe; recarga el diff")?;
    Ok(format!("{header}{chosen}"))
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
