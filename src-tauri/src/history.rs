//! Per-file history and blame, the commits an interactive rebase would replay,
//! and the identity git commits with.

use std::collections::HashMap;
use std::path::Path;

use git2::{Oid, Repository, Sort};
use serde::Serialize;

use crate::git::Result;

fn err(e: git2::Error) -> String {
    e.message().to_string()
}

fn open(path: &str) -> Result<Repository> {
    Repository::open(path).map_err(err)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommitBrief {
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub author: String,
    pub email: String,
    pub time: i64,
}

pub fn brief(c: &git2::Commit) -> CommitBrief {
    let id = c.id().to_string();
    let a = c.author();
    CommitBrief {
        short_id: id[..7].to_string(),
        id,
        summary: c.summary().ok().flatten().unwrap_or("").to_string(),
        author: a.name().unwrap_or("").to_string(),
        email: a.email().unwrap_or("").to_string(),
        time: c.time().seconds(),
    }
}

/// Commits reachable from HEAD that changed `file`, newest first.
pub fn file_history(path: &str, file: &str, limit: usize) -> Result<Vec<CommitBrief>> {
    let repo = open(path)?;
    let mut walk = repo.revwalk().map_err(err)?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME).map_err(err)?;
    walk.push_head().map_err(err)?;

    let target = Path::new(file);
    let mut out = Vec::new();
    for oid in walk {
        if out.len() >= limit {
            break;
        }
        let commit = repo.find_commit(oid.map_err(err)?).map_err(err)?;
        let tree = commit.tree().map_err(err)?;
        let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());

        // Cheap check first: did the entry for this path change?
        let here = tree.get_path(target).ok().map(|e| e.id());
        let before = parent_tree.as_ref().and_then(|t| t.get_path(target).ok()).map(|e| e.id());
        if here == before {
            continue;
        }
        // For merges, only count the change if it differs from every parent.
        if commit.parent_count() > 1 {
            let same_as_a_parent = commit
                .parents()
                .any(|p| p.tree().ok().and_then(|t| t.get_path(target).ok()).map(|e| e.id()) == here);
            if same_as_a_parent {
                continue;
            }
        }
        out.push(brief(&commit));
    }
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameHunk {
    pub commit: CommitBrief,
    /// 1-based line number of the hunk's first line.
    pub start: usize,
    pub lines: Vec<String>,
}

/// Who last changed each line of `file` as of HEAD.
pub fn blame(path: &str, file: &str) -> Result<Vec<BlameHunk>> {
    let repo = open(path)?;
    let head = repo.head().map_err(err)?.peel_to_commit().map_err(err)?;
    let entry = head
        .tree()
        .map_err(err)?
        .get_path(Path::new(file))
        .map_err(|_| "El archivo no existe en el último commit".to_string())?;
    let blob = repo.find_blob(entry.id()).map_err(err)?;
    if blob.is_binary() {
        return Err("Es un archivo binario".into());
    }
    let text = String::from_utf8_lossy(blob.content()).into_owned();
    let lines: Vec<&str> = text.lines().collect();

    let blame = repo.blame_file(Path::new(file), None).map_err(err)?;
    let mut cache: HashMap<Oid, CommitBrief> = HashMap::new();
    let mut out = Vec::new();
    for h in blame.iter() {
        let id = h.final_commit_id();
        let commit = match cache.get(&id) {
            Some(c) => c.clone(),
            None => {
                let c = brief(&repo.find_commit(id).map_err(err)?);
                cache.insert(id, c.clone());
                c
            }
        };
        let start = h.final_start_line();
        let end = (start - 1 + h.lines_in_hunk()).min(lines.len());
        let slice = lines.get(start - 1..end).unwrap_or(&[]).iter().map(|s| s.to_string()).collect();
        out.push(BlameHunk { commit, start, lines: slice });
    }
    Ok(out)
}

/// Commits from `base` (exclusive) to HEAD, oldest first, for an interactive rebase.
pub fn rebase_commits(path: &str, base: &str) -> Result<Vec<CommitBrief>> {
    let repo = open(path)?;
    let base = repo.revparse_single(base).map_err(err)?.peel_to_commit().map_err(err)?;
    let mut walk = repo.revwalk().map_err(err)?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::REVERSE).map_err(err)?;
    walk.push_head().map_err(err)?;
    walk.hide(base.id()).map_err(err)?;

    let mut out = Vec::new();
    for oid in walk {
        let commit = repo.find_commit(oid.map_err(err)?).map_err(err)?;
        if commit.parent_count() > 1 {
            return Err("Hay merges entre ese commit y HEAD: el rebase interactivo no los conserva. Elige un commit posterior al último merge.".into());
        }
        out.push(brief(&commit));
    }
    if out.is_empty() {
        return Err("No hay commits entre ese commit y HEAD".into());
    }
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub name: Option<String>,
    pub email: Option<String>,
    /// The values come from this repository's own config rather than the global one.
    pub local: bool,
}

pub fn identity(path: &str) -> Result<Identity> {
    let repo = open(path)?;
    let cfg = repo.config().map_err(err)?.snapshot().map_err(err)?;
    let name = cfg.get_string("user.name").ok().filter(|s| !s.trim().is_empty());
    let email = cfg.get_string("user.email").ok().filter(|s| !s.trim().is_empty());
    let local = repo
        .config()
        .and_then(|c| c.open_level(git2::ConfigLevel::Local))
        .and_then(|mut c| c.snapshot())
        .map(|c| c.get_string("user.name").is_ok() || c.get_string("user.email").is_ok())
        .unwrap_or(false);
    Ok(Identity { name, email, local })
}
