//! Per-file history and blame, the commits an interactive rebase would replay,
//! and the identity git commits with.

use std::collections::HashMap;
use std::path::Path;

use git2::{Oid, Repository, Sort};
use serde::Serialize;

use crate::commits::{self, Commit, Hidden};
use crate::error::{Error, Result};

fn err(e: git2::Error) -> Error {
    e.into()
}

fn open(path: &str) -> Result<Repository> {
    Repository::open(path).map_err(err)
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitBrief {
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub author: String,
    pub email: String,
    /// None if the commit has no date that can be read.
    pub time: Option<i64>,
}

pub fn brief(c: &Commit) -> CommitBrief {
    let id = c.id().to_string();
    let a = c.author();
    CommitBrief {
        short_id: id[..7].to_string(),
        id,
        summary: c.summary(),
        author: a.name,
        email: a.email,
        time: c.time(),
    }
}

/// Commits reachable from HEAD that changed `file`, newest first.
pub fn file_history(path: &str, file: &str, limit: usize) -> Result<Vec<CommitBrief>> {
    let repo = open(path)?;
    let head = commits::head(&repo)?.ok_or("fileNotInHead")?.id();
    let walk = commits::walk(&repo, &[head], Hidden::default(), Sort::TOPOLOGICAL | Sort::TIME, usize::MAX)?;

    let target = Path::new(file);
    let mut out = Vec::new();
    for oid in walk {
        if out.len() >= limit {
            break;
        }
        let commit = commits::read(&repo, oid)?;
        let tree = commit.tree(&repo)?;
        let parent_tree = commit.parent_tree(&repo)?;

        // Cheap check first: did the entry for this path change?
        let here = tree.get_path(target).ok().map(|e| e.id());
        let before = parent_tree.as_ref().and_then(|t| t.get_path(target).ok()).map(|e| e.id());
        if here == before {
            continue;
        }
        // For merges, only count the change if it differs from every parent.
        let parents = commit.parents();
        if parents.len() > 1 {
            let same_as_a_parent = parents
                .iter()
                .any(|p| commits::read(&repo, *p).and_then(|p| p.tree(&repo)).ok().and_then(|t| t.get_path(target).ok()).map(|e| e.id()) == here);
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
    let tree = commits::head_tree(&repo)?.ok_or("fileNotInHead")?;
    let entry = tree
        .get_path(Path::new(file))
        .map_err(|_| "fileNotInHead")?;
    let blob = repo.find_blob(entry.id()).map_err(err)?;
    if crate::lfs::pointer(blob.content()).is_some() {
        return Err("lfsNoLines".into());
    }
    if blob.is_binary() {
        return Err("binaryFile".into());
    }
    let text = String::from_utf8_lossy(blob.content()).into_owned();
    let lines: Vec<&str> = text.lines().collect();

    let blame: Vec<(Oid, usize, usize)> = match repo.blame_file(Path::new(file), None) {
        // Where an old version isn't downloaded, libgit2 blames whoever came after it.
        Ok(blame) if !commits::is_partial(&repo) => blame.iter().map(|h| (h.final_commit_id(), h.final_start_line(), h.lines_in_hunk())).collect(),
        // Some commit in its history can't be read: git can.
        _ => blame_by_git(&repo, file)?,
    };
    let mut cache: HashMap<Oid, CommitBrief> = HashMap::new();
    let mut out = Vec::new();
    for (id, start, count) in blame {
        let commit = match cache.get(&id) {
            Some(c) => c.clone(),
            None => {
                let c = brief(&commits::read(&repo, id)?);
                cache.insert(id, c.clone());
                c
            }
        };
        let end = (start - 1 + count).min(lines.len());
        let slice = lines.get(start - 1..end).unwrap_or(&[]).iter().map(|s| s.to_string()).collect();
        out.push(BlameHunk { commit, start, lines: slice });
    }
    Ok(out)
}

/// Who has each group of lines, the first of them and how many there are.
fn blame_by_git(repo: &Repository, file: &str) -> Result<Vec<(Oid, usize, usize)>> {
    let args = ["-c", "blame.ignoreRevsFile=", "blame", "--incremental", "--no-textconv", "HEAD", "--", file];
    let out = commits::run(repo, &args, "")?;
    // "<commit> <line there> <line here> <how many>", and then what it knows of that commit.
    let group = |line: &str| {
        let words: Vec<&str> = line.split(' ').collect();
        let [id, _, start, count] = words[..] else { return None };
        Some((Oid::from_str(id).ok().filter(|_| id.len() >= 40)?, start.parse().ok()?, count.parse().ok()?))
    };
    let mut groups: Vec<_> = out.lines().filter_map(group).collect();
    groups.sort_by_key(|(_, start, _)| *start);
    Ok(groups)
}

/// Commits from `base` (exclusive) to HEAD, oldest first, for an interactive rebase.
pub fn rebase_commits(path: &str, base: &str) -> Result<Vec<CommitBrief>> {
    let repo = open(path)?;
    let base = commits::find(&repo, base)?;
    let head = commits::head(&repo)?.ok_or("rebaseNothing")?.id();
    let walk = commits::walk(&repo, &[head], Hidden { commits: &[base], ..Default::default() }, Sort::TOPOLOGICAL | Sort::REVERSE, usize::MAX)?;

    let mut out = Vec::new();
    for oid in walk {
        let commit = commits::read(&repo, oid)?;
        if commit.parents().len() > 1 {
            return Err("rebaseOverMerges".into());
        }
        out.push(brief(&commit));
    }
    if out.is_empty() {
        return Err("rebaseNothing".into());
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
