//! Read-only repository queries, backed by libgit2.
//!
//! Operations that change the repository or talk to remotes will go through the
//! user's own `git` binary, so they honour their credentials, SSH keys and hooks.

use std::path::Path;

use git2::{BranchType, Delta, DiffOptions, Oid, Repository, Tree};
use serde::Serialize;

use crate::commits;
use crate::error::{Error, Result};

use crate::lfs;
use crate::ops;
use crate::submodules;
use crate::trees;

fn err(e: git2::Error) -> Error {
    e.into()
}

pub(crate) fn open(path: &str) -> Result<Repository> {
    Repository::open(path).map_err(|e| Error::from(e)).map_err(|e| if e.code.is_empty() { Error { code: "notARepo", ..e } } else { e })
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
    /// Where it pulls from and pushes to, when that isn't a branch of a remote.
    pub link: Option<Link>,
}

/// The other end of a branch brought from a pull request, if it has no upstream here.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    /// A remote, or the address of a repository, without user or password.
    pub remote: String,
    /// The name of the branch there, or a ref such as "refs/pull/7/head".
    pub branch: String,
    /// It can be pulled, but not pushed.
    pub read_only: bool,
}

fn link(repo: &Repository, config: &git2::Config, name: &str) -> Option<Link> {
    let end = ops::pull_end(config, name)?;
    let read_only = end.read_only();
    if !read_only && repo.find_remote(&end.remote).is_ok() {
        return None;
    }
    let branch = end.merge.strip_prefix("refs/heads/").unwrap_or(&end.merge).to_string();
    Some(Link { remote: without_user(&end.remote), branch, read_only })
}

fn without_user(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else { return url.to_string() };
    let host = rest.split('/').next().unwrap_or_default();
    format!("{scheme}://{}", host.rfind('@').map_or(rest, |at| &rest[at + 1..]))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub path: String,
    pub name: String,
    /// Its own git folder: the same however the path is written, and different in each worktree.
    pub id: String,
    /// The git folder that all the worktrees of a repository share.
    pub common: String,
    /// The name of the repository, if this is one of its linked worktrees.
    pub worktree_of: Option<String>,
    /// Branch name, or `None` when HEAD is detached or the repo has no commits.
    pub head: Option<String>,
    pub head_target: Option<String>,
    pub local_branches: Vec<BranchInfo>,
    pub remote_branches: Vec<BranchInfo>,
    pub tags: Vec<String>,
    pub remotes: Vec<String>,
    /// Fetch URL of each remote, in the order of `remotes`. A host that is a nickname in
    /// the user's SSH settings is written as the one it stands for.
    pub remote_urls: Vec<String>,
    /// Main branch of each remote (its `HEAD`), in the same order, if it is known here.
    pub remote_heads: Vec<Option<String>>,
    pub stashes: usize,
    pub changed_files: usize,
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
    /// It is in Git LFS. Its lines are those of the pointer, so they aren't counted.
    pub lfs: bool,
    /// Its lines weren't counted: the list had too much to read (see `COUNTED_BYTES`).
    pub uncounted: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub id: String,
    pub message: String,
    pub author: String,
    pub email: String,
    /// Null if the commit has no date that can be read.
    pub author_time: Option<i64>,
    pub committer: String,
    pub commit_time: Option<i64>,
    pub parents: Vec<String>,
    pub files: Vec<FileChange>,
}

fn branch_infos(repo: &Repository, kind: BranchType) -> Result<Vec<BranchInfo>> {
    let (mut out, mut pending) = (Vec::new(), Vec::new());
    let config = repo.config().and_then(|mut c| c.snapshot()).map_err(err)?;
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
                    match repo.graph_ahead_behind(target, up_target) {
                        Ok(counts) => (ahead, behind) = counts,
                        // Some commit in between that only git can read.
                        Err(_) => pending.push(format!("refs/heads/{name}")),
                    }
                }
            }
        }

        out.push(BranchInfo {
            link: if kind == BranchType::Local { link(repo, &config, &name) } else { None },
            name,
            target: target.to_string(),
            is_head: branch.is_head(),
            upstream,
            ahead,
            behind,
        });
    }
    if !pending.is_empty() {
        let counts = commits::tracking(repo, &pending);
        for branch in &mut out {
            if let Some(counts) = counts.get(&format!("refs/heads/{}", branch.name)) {
                (branch.ahead, branch.behind) = *counts;
            }
        }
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
        commits::statuses(&repo, &mut opts).map(|s| s.iter().filter(|e| e.status() != git2::Status::WT_MODIFIED || !lfs::only_looks_changed(&repo, e)).count()).unwrap_or(0)
    };

    let remote_urls = remotes
        .iter()
        .map(|r: &String| repo.find_remote(r).ok().and_then(|r| r.url().ok().map(str::to_string)).map(crate::env::real_host).unwrap_or_default())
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

    let place = trees::place(&repo);
    Ok(RepoInfo {
        id: place.id,
        common: place.common,
        worktree_of: place.worktree_of,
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

/// Counting the lines of a change means reading both of its sides whole, and libgit2
/// checks everything it reads against its name. A list with more than this to read
/// counts its smallest files, up to here, and leaves the rest without numbers: a commit
/// that adds thousands of big files is listed at once, not after reading gigabytes.
const COUNTED_BYTES: u64 = 64 * 1024 * 1024;

/// The files that change from one tree to another, with their renames.
pub fn changed_files(repo: &Repository, from: Option<&Tree>, to: &Tree) -> Result<Vec<FileChange>> {
    changed_files_reading(repo, from, to, COUNTED_BYTES)
}

/// Like `changed_files`, reading at most `budget` bytes to count lines.
fn changed_files_reading(repo: &Repository, from: Option<&Tree>, to: &Tree, budget: u64) -> Result<Vec<FileChange>> {
    let mut opts = DiffOptions::new();
    let mut diff = repo
        .diff_tree_to_tree(from, Some(to), Some(&mut opts))
        .map_err(err)?;
    diff.find_similar(None).map_err(err)?;
    let odb = repo.odb().map_err(err)?;
    // What an object says about itself before its content: cheap to ask.
    let size = |id: Oid| if id.is_zero() { 0 } else { odb.read_header(id).map_or(0, |(size, _)| size as u64) };

    let mut files = Vec::new();
    // How much there is to read for each file whose lines can be counted, and which one it is.
    let mut to_count = Vec::new();
    for (i, delta) in diff.deltas().enumerate() {
        let new_path = delta.new_file().path().map(Path::to_string_lossy);
        let old_path = delta.old_file().path().map(Path::to_string_lossy);
        let path = new_path.clone().or(old_path.clone()).unwrap_or_default().into_owned();
        let renamed = matches!(delta.status(), Delta::Renamed | Delta::Copied);

        let submodule = submodules::change(repo, &delta, false).is_some();
        let lfs = !submodule && lfs::in_delta(repo, &delta);
        // A submodule's patch is a made-up line with its commit: not worth counting.
        if !submodule && !lfs {
            to_count.push((size(delta.old_file().id()) + size(delta.new_file().id()), i));
        }

        files.push(FileChange {
            path,
            old_path: if renamed { old_path.map(|p| p.into_owned()) } else { None },
            status: status_name(delta.status()),
            additions: 0,
            deletions: 0,
            submodule,
            lfs,
            uncounted: false,
        });
    }

    // The smallest first: text is small, and what is left out is what costs most.
    to_count.sort_unstable();
    let mut left = budget;
    for (bytes, i) in to_count {
        if bytes > left {
            files[i].uncounted = true;
            continue;
        }
        left -= bytes;
        if let Ok(Some(patch)) = git2::Patch::from_diff(&diff, i) {
            if let Ok((_, additions, deletions)) = patch.line_stats() {
                (files[i].additions, files[i].deletions) = (additions, deletions);
            }
        }
    }
    Ok(files)
}

pub fn commit_detail(path: &str, id: &str) -> Result<CommitDetail> {
    let repo = open(path)?;
    let oid = Oid::from_str(id).map_err(err)?;
    let commit = commits::read(&repo, oid)?;
    let tree = commit.tree(&repo)?;
    let parent_tree = commit.parent_tree(&repo)?;
    let files = changed_files(&repo, parent_tree.as_ref(), &tree)?;

    let author = commit.author();
    let committer = commit.committer();
    Ok(CommitDetail {
        id: oid.to_string(),
        message: commit.message().to_string(),
        author: author.name,
        email: author.email,
        author_time: author.time,
        committer: committer.name,
        commit_time: committer.time,
        parents: commit.parents().iter().map(Oid::to_string).collect(),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log::{RefFilter, commit_log};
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

        let log = commit_log(path, &RefFilter::default(), None, 0, 100).unwrap();
        let summaries: Vec<_> = log.commits.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(summaries, ["merge feature", "f2", "f1", "c2", "c1"]);
        assert_eq!(log.total, 5);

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

        let two = commit_log(path, &RefFilter::default(), None, 0, 2).unwrap();
        assert_eq!((two.commits.len(), two.total), (2, 5));
        assert!(repo_info(std::env::temp_dir().to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn counts_the_lines_of_the_smallest_files_when_there_is_too_much_to_read() {
        let d = crate::ops::tests::repo("counted");
        let lines = |n: usize| "line\n".repeat(n);
        let save = |files: &[(&str, String)], message: &str| {
            for (file, text) in files {
                crate::ops::tests::write(&d, file, text);
            }
            ops::git(&d, &["add", "-A"]).unwrap();
            ops::git(&d, &["commit", "-q", "-m", message]).unwrap();
        };
        save(&[("grows.txt", lines(100))], "first");
        save(&[("big.txt", lines(1000)), ("grows.txt", lines(150)), ("mid.txt", lines(40)), ("small.txt", lines(2))], "second");

        let repo = open(&d).unwrap();
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        let (from, to) = (head.parent(0).unwrap().tree().unwrap(), head.tree().unwrap());
        let list = |budget: u64| {
            let files = changed_files_reading(&repo, Some(&from), &to, budget).unwrap();
            files.into_iter().map(|f| (f.path, f.additions, f.uncounted)).collect::<Vec<_>>()
        };
        let row = |path: &str, additions: usize, uncounted: bool| (path.to_string(), additions, uncounted);
        assert_eq!(list(u64::MAX), [row("big.txt", 1000, false), row("grows.txt", 50, false), row("mid.txt", 40, false), row("small.txt", 2, false)]);
        assert!(changed_files(&repo, Some(&from), &to).unwrap().iter().all(|f| !f.uncounted));

        // Room for the two smallest, of 10 and 200 bytes. The others are 5,000, and 500 with the 750 it becomes.
        assert_eq!(list(300), [row("big.txt", 0, true), row("grows.txt", 0, true), row("mid.txt", 40, false), row("small.txt", 2, false)]);
        // Both sides of a change are read: after the other two, 1,300 bytes are not enough for it.
        assert_eq!(list(1300)[1], row("grows.txt", 0, true));
        assert_eq!(list(1500), [row("big.txt", 0, true), row("grows.txt", 50, false), row("mid.txt", 40, false), row("small.txt", 2, false)]);
        // With nothing to read, the list is still whole.
        assert_eq!(list(0).iter().map(|f| f.2).collect::<Vec<_>>(), [true; 4]);
    }
}
