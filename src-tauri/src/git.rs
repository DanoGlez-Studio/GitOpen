//! Read-only repository queries, backed by libgit2.
//!
//! Operations that change the repository or talk to remotes will go through the
//! user's own `git` binary, so they honour their credentials, SSH keys and hooks.

use std::collections::HashMap;
use std::path::Path;

use git2::{BranchType, Delta, DiffOptions, Oid, Repository, Sort, Tree};
use serde::Serialize;

use crate::error::{Error, Result};

use crate::graph::{GraphBuilder, GraphRow};
use crate::submodules;


fn err(e: git2::Error) -> Error {
    e.into()
}

fn open(path: &str) -> Result<Repository> {
    Repository::open(path).map_err(|e| Error::new("notARepo").detail(e.message()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    pub target: String,
    pub is_head: bool,
    /// For local branches: the upstream it tracks, if any.
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub path: String,
    pub name: String,
    /// Branch name, or `None` when HEAD is detached or the repo has no commits.
    pub head: Option<String>,
    pub head_target: Option<String>,
    pub local_branches: Vec<BranchInfo>,
    pub remote_branches: Vec<BranchInfo>,
    pub tags: Vec<String>,
    pub remotes: Vec<String>,
    /// Fetch URL of each remote, in the order of `remotes`.
    pub remote_urls: Vec<String>,
    /// Main branch of each remote (its `HEAD`), in the same order, if it is known here.
    pub remote_heads: Vec<Option<String>>,
    pub stashes: usize,
    pub changed_files: usize,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RefLabel {
    pub name: String,
    /// "head" | "local" | "remote" | "tag"
    pub kind: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRow {
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub author: String,
    pub email: String,
    /// Seconds since the Unix epoch.
    pub time: i64,
    pub parents: Vec<String>,
    pub refs: Vec<RefLabel>,
    pub graph: GraphRow,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitLog {
    pub commits: Vec<CommitRow>,
    /// True when the history goes on past the limit.
    pub truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub old_path: Option<String>,
    /// "added" | "deleted" | "modified" | "renamed" | "copied" | "typechange"
    pub status: &'static str,
    pub additions: usize,
    pub deletions: usize,
    /// The entry is a submodule: what changed is the commit it points to.
    pub submodule: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub id: String,
    pub message: String,
    pub author: String,
    pub email: String,
    pub author_time: i64,
    pub committer: String,
    pub commit_time: i64,
    pub parents: Vec<String>,
    pub files: Vec<FileChange>,
}

fn branch_infos(repo: &Repository, kind: BranchType) -> Result<Vec<BranchInfo>> {
    let mut out = Vec::new();
    for item in repo.branches(Some(kind)).map_err(err)? {
        let (branch, _) = item.map_err(err)?;
        let Some(name) = branch.name().ok().flatten().map(str::to_string) else { continue };
        if kind == BranchType::Remote && name.ends_with("/HEAD") {
            continue;
        }
        let Some(target) = branch.get().target() else { continue };

        let (mut upstream, mut ahead, mut behind) = (None, 0, 0);
        if kind == BranchType::Local {
            if let Ok(up) = branch.upstream() {
                upstream = up.name().ok().flatten().map(str::to_string);
                if let Some(up_target) = up.get().target() {
                    if let Ok((a, b)) = repo.graph_ahead_behind(target, up_target) {
                        (ahead, behind) = (a, b);
                    }
                }
            }
        }

        out.push(BranchInfo {
            name,
            target: target.to_string(),
            is_head: branch.is_head(),
            upstream,
            ahead,
            behind,
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

pub fn repo_info(path: &str) -> Result<RepoInfo> {
    let mut repo = open(path)?;
    let workdir = repo.workdir().unwrap_or_else(|| repo.path()).to_path_buf();
    let name = workdir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| workdir.to_string_lossy().into_owned());

    let (head, head_target) = match repo.head() {
        Ok(h) => (
            if h.is_branch() { h.shorthand().ok().map(str::to_string) } else { None },
            h.target().map(|t| t.to_string()),
        ),
        Err(_) => (None, None),
    };

    let mut tags: Vec<String> = repo
        .tag_names(None)
        .map_err(err)?
        .iter()
        .filter_map(|t| t.ok().flatten().map(str::to_string))
        .collect();
    tags.sort();

    let remotes: Vec<String> = repo
        .remotes()
        .map_err(err)?
        .iter()
        .filter_map(|r| r.ok().flatten().map(str::to_string))
        .collect();

    let changed_files = if repo.is_bare() {
        0
    } else {
        let mut opts = git2::StatusOptions::new();
        opts.include_untracked(true).recurse_untracked_dirs(true);
        repo.statuses(Some(&mut opts)).map(|s| s.len()).unwrap_or(0)
    };

    let remote_urls = remotes
        .iter()
        .map(|r: &String| repo.find_remote(r).ok().and_then(|r| r.url().ok().map(str::to_string)).unwrap_or_default())
        .collect();

    let remote_heads = remotes
        .iter()
        .map(|r| {
            let head = repo.find_reference(&format!("refs/remotes/{r}/HEAD")).ok()?;
            let target = head.symbolic_target().ok()??;
            target.strip_prefix(&format!("refs/remotes/{r}/")).map(str::to_string)
        })
        .collect();

    let local_branches = branch_infos(&repo, BranchType::Local)?;
    let remote_branches = branch_infos(&repo, BranchType::Remote)?;

    let mut stashes = 0;
    let _ = repo.stash_foreach(|_, _, _| {
        stashes += 1;
        true
    });

    Ok(RepoInfo {
        path: workdir.to_string_lossy().trim_end_matches('/').to_string(),
        name,
        head,
        head_target,
        local_branches,
        remote_branches,
        tags,
        remotes,
        remote_urls,
        remote_heads,
        stashes,
        changed_files,
    })
}

fn ref_labels(repo: &Repository) -> Result<HashMap<Oid, Vec<RefLabel>>> {
    let mut map: HashMap<Oid, Vec<RefLabel>> = HashMap::new();
    let head_branch = repo.head().ok().filter(|h| h.is_branch()).and_then(|h| h.name().ok().map(str::to_string));

    if let Ok(head) = repo.head() {
        if !head.is_branch() {
            if let Some(t) = head.target() {
                map.entry(t).or_default().push(RefLabel { name: "HEAD".into(), kind: "head" });
            }
        }
    }

    for r in repo.references().map_err(err)? {
        let Ok(r) = r else { continue };
        let Ok(full) = r.name().map(str::to_string) else { continue };
        let kind = if r.is_tag() {
            "tag"
        } else if r.is_remote() {
            if full.ends_with("/HEAD") {
                continue;
            }
            "remote"
        } else if r.is_branch() {
            if head_branch.as_deref() == Some(full.as_str()) { "head" } else { "local" }
        } else {
            continue;
        };
        // Annotated tags point at a tag object: label the commit behind it.
        let Ok(commit) = r.peel_to_commit() else { continue };
        let name = r.shorthand().unwrap_or(&full).to_string();
        map.entry(commit.id()).or_default().push(RefLabel { name, kind });
    }

    let rank = |k: &str| match k {
        "head" => 0,
        "local" => 1,
        "remote" => 2,
        _ => 3,
    };
    for labels in map.values_mut() {
        labels.sort_by_key(|l| rank(l.kind));
    }
    Ok(map)
}

pub fn commit_log(path: &str, limit: usize) -> Result<CommitLog> {
    let repo = open(path)?;
    let mut walk = repo.revwalk().map_err(err)?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME).map_err(err)?;

    // Every branch, remote branch and tag, plus HEAD (which may be detached).
    let _ = walk.push_head();
    for glob in ["refs/heads", "refs/remotes", "refs/tags"] {
        walk.push_glob(glob).map_err(err)?;
    }

    let labels = ref_labels(&repo)?;
    let mut graph = GraphBuilder::new();
    let mut commits = Vec::with_capacity(limit.min(4096));
    let mut truncated = false;

    for oid in walk {
        let oid = oid.map_err(err)?;
        if commits.len() >= limit {
            truncated = true;
            break;
        }
        let commit = repo.find_commit(oid).map_err(err)?;
        let parents: Vec<Oid> = commit.parent_ids().collect();
        let author = commit.author();
        let id = oid.to_string();

        commits.push(CommitRow {
            short_id: id[..7].to_string(),
            summary: commit.summary().ok().flatten().unwrap_or("").to_string(),
            author: author.name().unwrap_or("").to_string(),
            email: author.email().unwrap_or("").to_string(),
            time: commit.time().seconds(),
            parents: parents.iter().map(Oid::to_string).collect(),
            refs: labels.get(&oid).cloned().unwrap_or_default(),
            graph: graph.push(oid, &parents),
            id,
        });
    }

    Ok(CommitLog { commits, truncated })
}

fn status_name(d: Delta) -> &'static str {
    match d {
        Delta::Added | Delta::Untracked => "added",
        Delta::Deleted => "deleted",
        Delta::Renamed => "renamed",
        Delta::Copied => "copied",
        Delta::Typechange => "typechange",
        _ => "modified",
    }
}

/// The files that change from one tree to another, with their renames.
pub fn changed_files(repo: &Repository, from: Option<&Tree>, to: &Tree) -> Result<Vec<FileChange>> {
    let mut opts = DiffOptions::new();
    let mut diff = repo
        .diff_tree_to_tree(from, Some(to), Some(&mut opts))
        .map_err(err)?;
    diff.find_similar(None).map_err(err)?;

    let mut files = Vec::new();
    for (i, delta) in diff.deltas().enumerate() {
        let new_path = delta.new_file().path().map(Path::to_string_lossy);
        let old_path = delta.old_file().path().map(Path::to_string_lossy);
        let path = new_path.clone().or(old_path.clone()).unwrap_or_default().into_owned();
        let renamed = matches!(delta.status(), Delta::Renamed | Delta::Copied);

        let submodule = submodules::change(repo, &delta, false).is_some();
        let (mut additions, mut deletions) = (0, 0);
        // A submodule's patch is a made-up line with its commit: not worth counting.
        if !submodule {
            if let Ok(Some(patch)) = git2::Patch::from_diff(&diff, i) {
                if let Ok((_, a, d)) = patch.line_stats() {
                    (additions, deletions) = (a, d);
                }
            }
        }

        files.push(FileChange {
            path,
            old_path: if renamed { old_path.map(|p| p.into_owned()) } else { None },
            status: status_name(delta.status()),
            additions,
            deletions,
            submodule,
        });
    }
    Ok(files)
}

pub fn commit_detail(path: &str, id: &str) -> Result<CommitDetail> {
    let repo = open(path)?;
    let oid = Oid::from_str(id).map_err(err)?;
    let commit = repo.find_commit(oid).map_err(err)?;
    let tree = commit.tree().map_err(err)?;
    let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());
    let files = changed_files(&repo, parent_tree.as_ref(), &tree)?;

    let author = commit.author();
    let committer = commit.committer();
    Ok(CommitDetail {
        id: oid.to_string(),
        message: commit.message().unwrap_or("").to_string(),
        author: author.name().unwrap_or("").to_string(),
        email: author.email().unwrap_or("").to_string(),
        author_time: author.when().seconds(),
        committer: committer.name().unwrap_or("").to_string(),
        commit_time: committer.when().seconds(),
        parents: commit.parent_ids().map(|p| p.to_string()).collect(),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Ada")
            .env("GIT_AUTHOR_EMAIL", "ada@example.com")
            .env("GIT_COMMITTER_NAME", "Ada")
            .env("GIT_COMMITTER_EMAIL", "ada@example.com")
            .status()
            .expect("git is installed")
            .success();
        assert!(ok, "git {args:?} failed");
    }

    /// main: c1 - c2 ------ merge
    ///              \       /
    /// feature:      f1 - f2
    fn sample_repo() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("gitopen-test-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        for (file, msg) in [("a.txt", "c1"), ("b.txt", "c2")] {
            std::fs::write(dir.join(file), msg).unwrap();
            git(&dir, &["add", "."]);
            git(&dir, &["commit", "-q", "-m", msg]);
        }
        git(&dir, &["checkout", "-q", "-b", "feature"]);
        for (file, msg) in [("f.txt", "f1"), ("f.txt", "f2")] {
            std::fs::write(dir.join(file), msg).unwrap();
            git(&dir, &["add", "."]);
            git(&dir, &["commit", "-q", "-m", msg]);
        }
        git(&dir, &["checkout", "-q", "main"]);
        git(&dir, &["merge", "-q", "--no-ff", "feature", "-m", "merge feature"]);
        git(&dir, &["tag", "-a", "v1", "-m", "v1"]);
        std::fs::write(dir.join("dirty.txt"), "x").unwrap();
        dir
    }

    #[test]
    fn reads_branches_history_and_details() {
        let dir = sample_repo();
        let path = dir.to_str().unwrap();

        let info = repo_info(path).unwrap();
        assert_eq!(info.head.as_deref(), Some("main"));
        let names: Vec<_> = info.local_branches.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(names, ["feature", "main"]);
        assert_eq!(info.tags, ["v1"]);
        assert_eq!(info.changed_files, 1);
        for (name, url) in [("origin", "https://example.com/me/x"), ("upstream", "https://example.com/ada/x")] {
            git(&dir, &["remote", "add", name, url]);
        }
        git(&dir, &["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/team/main"]);
        let info = repo_info(path).unwrap();
        assert_eq!((info.remotes, info.remote_heads), (vec!["origin".into(), "upstream".into()], vec![None, Some("team/main".into())]));

        let log = commit_log(path, 100).unwrap();
        let summaries: Vec<_> = log.commits.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(summaries, ["merge feature", "f2", "f1", "c2", "c1"]);
        assert!(!log.truncated);

        let merge = &log.commits[0];
        assert_eq!(merge.parents.len(), 2);
        let kinds: Vec<_> = merge.refs.iter().map(|r| (r.name.as_str(), r.kind)).collect();
        assert_eq!(kinds, [("main", "head"), ("v1", "tag")]);
        // The feature commits sit in a second lane, the rest in the first.
        let cols: Vec<_> = log.commits.iter().map(|c| c.graph.column).collect();
        assert_eq!(cols, [0, 1, 1, 0, 0]);

        let f1 = commit_detail(path, &log.commits[2].id).unwrap();
        assert_eq!(f1.files.len(), 1);
        assert_eq!(f1.files[0].path, "f.txt");
        assert_eq!(f1.files[0].status, "added");
        assert_eq!(f1.files[0].additions, 1);

        assert_eq!(commit_log(path, 2).unwrap().truncated, true);
        assert!(repo_info(std::env::temp_dir().to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
