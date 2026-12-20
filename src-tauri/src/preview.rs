//! What a merge, a rebase or moving a branch would do, without doing it.
//!
//! The merges are git's own (`git merge-tree`, 2.38 or later), and nothing of the
//! repository changes: the objects they make go to a temporary folder, no reference
//! moves, so no hook runs, and the programs the user has set up to merge some files
//! aren't started. What can't be known without them is said to be unknown.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use git2::{Oid, Repository, Sort};
use serde::Serialize;

use crate::commits::{self, Hidden};
use crate::error::Result;
use crate::history::{self, CommitBrief};
use crate::ops::{git, git_command, no_git};
use crate::trees;
use crate::worktree::{err, open};

/// Nobody waits longer than this for a hint.
const PATIENCE: Duration = Duration::from_secs(8);

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// Everything is there already.
    Nothing,
    /// The branch only moves forward, to the same commit as the other.
    Forward,
    Clean,
    Conflicts,
    /// No common ancestor: git refuses to merge them.
    Unrelated,
    /// Git is older than 2.38, it took too long, or it depends on a program of the user's.
    Unknown,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub outcome: Outcome,
    /// How many the merge brings, or the rebase applies again.
    pub commits: usize,
    /// The ones in conflict. In a rebase, only in the first commit that has any: the
    /// rest depends on how those are resolved.
    pub files: Vec<String>,
    pub stop: Option<Stop>,
}

/// Where a rebase would stop.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Stop {
    /// Counting from 1.
    pub step: usize,
    pub commit: CommitBrief,
}

impl Preview {
    fn of(outcome: Outcome, commits: usize) -> Self {
        Self { outcome, commits, files: Vec::new(), stop: None }
    }
}

/// Moving a branch to another commit.
#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Move {
    /// Commits it gets.
    pub gained: usize,
    /// Commits it leaves behind…
    pub left_out: usize,
    /// …and how many of those are in no other branch or tag.
    pub nowhere: usize,
}

fn tip(repo: &Repository, rev: &str) -> Result<Oid> {
    commits::find(repo, rev)
}

/// Merge `from` into `into`.
pub fn merge(dir: &str, from: &str, into: &str) -> Result<Preview> {
    let repo = open(dir)?;
    let (from, into) = (tip(&repo, from)?, tip(&repo, into)?);
    let (own, new) = commits::ahead_behind(&repo, into, from)?;
    if new == 0 {
        return Ok(Preview::of(Outcome::Nothing, 0));
    }
    if own == 0 {
        return Ok(Preview::of(Outcome::Forward, new));
    }
    if commits::merge_base(&repo, into, from)?.is_none() {
        return Ok(Preview::of(Outcome::Unrelated, new));
    }
    Ok(match Trial::new(dir, &repo).and_then(|trial| trial.merge(None, into, from)) {
        Some(Merged::Clean(_)) => Preview::of(Outcome::Clean, new),
        Some(Merged::Conflicts(files)) => Preview { files, ..Preview::of(Outcome::Conflicts, new) },
        None => Preview::of(Outcome::Unknown, new),
    })
}

/// Rebase `branch` onto `onto`: each commit is applied in turn, as git would, up to
/// the first one with conflicts.
pub fn rebase(dir: &str, branch: &str, onto: &str) -> Result<Preview> {
    let repo = open(dir)?;
    let (branch, onto) = (tip(&repo, branch)?, tip(&repo, onto)?);
    let (own, new) = commits::ahead_behind(&repo, branch, onto)?;
    if own == 0 {
        return Ok(Preview::of(if new == 0 { Outcome::Nothing } else { Outcome::Forward }, 0));
    }
    let Some(trial) = Trial::new(dir, &repo) else { return Ok(Preview::of(Outcome::Unknown, own)) };
    // Without merges nor commits that are there already under another SHA, as git does.
    let range = format!("{onto}...{branch}");
    let Some(list) = trial.run(&["rev-list", "--reverse", "--topo-order", "--right-only", "--cherry-pick", "--no-merges", &range], onto).filter(|(code, _)| *code == 0) else {
        return Ok(Preview::of(Outcome::Unknown, own));
    };
    let commits: Vec<Oid> = list.1.lines().filter_map(|id| Oid::from_str(id).ok()).collect();
    if new == 0 && commits.len() == own {
        return Ok(Preview::of(Outcome::Nothing, 0));
    }
    if commits.is_empty() {
        return Ok(Preview::of(Outcome::Forward, 0));
    }
    // Told to keep the merges, git does something else.
    let keeps_merges = keeps_merges(dir);
    if keeps_merges && commits.len() != own {
        return Ok(Preview::of(Outcome::Unknown, own));
    }
    let unknown = || Preview::of(Outcome::Unknown, commits.len());
    let mut now = onto;
    for (i, id) in commits.iter().enumerate() {
        let commit = commits::read(&repo, *id)?;
        let Some(parent) = commit.parents().first().copied() else { return Ok(unknown()) };
        match trial.merge(Some(parent), now, *id) {
            Some(Merged::Clean(tree)) => match trial.commit(&tree, now) {
                Some(next) => now = next,
                None => return Ok(unknown()),
            },
            Some(Merged::Conflicts(files)) => {
                let stop = Some(Stop { step: i + 1, commit: history::brief(&commit) });
                return Ok(Preview { files, stop, ..Preview::of(Outcome::Conflicts, commits.len()) });
            }
            None => return Ok(unknown()),
        }
    }
    Ok(Preview::of(Outcome::Clean, commits.len()))
}

/// `rebase.rebaseMerges`: a yes or no, alone (yes), or how to do it (yes too).
fn keeps_merges(dir: &str) -> bool {
    match git(dir, &["config", "--type=bool", "--get", "rebase.rebaseMerges"]) {
        Ok(value) => value == "true",
        Err(_) => git(dir, &["config", "--get", "rebase.rebaseMerges"]).is_ok(),
    }
}

/// Point the local branch `name` at the commit `to`.
pub fn movement(dir: &str, name: &str, to: &str) -> Result<Move> {
    let repo = open(dir)?;
    let own = format!("refs/heads/{name}");
    let (from, to) = (tip(&repo, &own)?, tip(&repo, to)?);
    let (left_out, gained) = commits::ahead_behind(&repo, from, to)?;
    if left_out == 0 {
        return Ok(Move { gained, left_out, nowhere: 0 });
    }
    let mut kept = vec![to];
    for other in repo.references().map_err(err)?.flatten() {
        let counts = other.name().is_ok_and(|n| n != own && ["refs/heads/", "refs/remotes/", "refs/tags/"].iter().any(|start| n.starts_with(start)));
        if counts {
            // One that is damaged keeps nothing.
            kept.extend(commits::of_ref(&repo, &other).ok().flatten());
        }
    }
    let nowhere = commits::walk(&repo, &[from], Hidden { commits: &kept, ..Default::default() }, Sort::NONE, usize::MAX)?.len();
    Ok(Move { gained, left_out, nowhere })
}

enum Merged {
    /// The tree that comes out.
    Clean(String),
    Conflicts(Vec<String>),
}

/// A place to try merges in: git reads the repository and writes here.
struct Trial {
    folder: PathBuf,
    env: Vec<(String, String)>,
    /// What the user has set up could solve what git alone can't.
    may_be_solved: bool,
    until: Instant,
}

static NEXT: AtomicU64 = AtomicU64::new(0);
const PREFIX: &str = "gitopen-preview-";
/// What another GitOpen left is surely not in use after this long: a preview gives up in seconds.
const STALE: Duration = Duration::from_secs(10 * 60);

/// Remove the folders of previews that a GitOpen that quit, or crashed, left behind;
/// with `own`, also the ones of this one, for when it quits.
pub fn sweep(own: bool) {
    sweep_in(&std::env::temp_dir(), own);
}

fn sweep_in(folder: &Path, own: bool) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(pid) = name.strip_prefix(PREFIX).and_then(|rest| rest.split('-').next()).and_then(|pid| pid.parse::<u32>().ok()) else { continue };
        let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|at| at.elapsed().is_ok_and(|age| age > STALE));
        let gone = if pid == std::process::id() { own } else { old || !alive(pid) };
        if gone && entry.file_type().is_ok_and(|t| t.is_dir()) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else { return false };
    // Signal 0 only asks; EPERM is somebody else's process, alive.
    unsafe { libc::kill(pid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

/// Without asking the system: by age only.
#[cfg(not(unix))]
fn alive(_: u32) -> bool {
    true
}

impl Trial {
    fn new(dir: &str, repo: &Repository) -> Option<Self> {
        let folder = std::env::temp_dir().join(format!("{PREFIX}{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        private_folder(&folder).ok()?;
        // From here on, dropping it removes the folder.
        let mut trial = Self { env: Vec::new(), may_be_solved: false, until: Instant::now() + PATIENCE, folder };
        for name in ["objects", "files"] {
            std::fs::create_dir(trial.folder.join(name)).ok()?;
        }
        let path = |p: &Path| trees::plain(p);
        let mut env = vec![
            ("GIT_DIR", path(repo.path())),
            // An empty one: git writes next to the files while it merges them.
            ("GIT_WORK_TREE", path(&trial.folder.join("files"))),
            ("GIT_OBJECT_DIRECTORY", path(&trial.folder.join("objects"))),
            ("GIT_ALTERNATE_OBJECT_DIRECTORIES", quoted(&path(&repo.commondir().join("objects")))),
            // In a partial clone, what is missing would be downloaded.
            ("GIT_NO_LAZY_FETCH", "1".into()),
        ];
        for who in ["AUTHOR", "COMMITTER"] {
            env.push((if who == "AUTHOR" { "GIT_AUTHOR_NAME" } else { "GIT_COMMITTER_NAME" }, "GitOpen".into()));
            env.push((if who == "AUTHOR" { "GIT_AUTHOR_EMAIL" } else { "GIT_COMMITTER_EMAIL" }, "preview@localhost".into()));
        }
        trial.env = env.into_iter().map(|(name, value)| (name.to_string(), value)).collect();

        // The user's merge programs can do anything. Put to fail, they leave a conflict in
        // the files they are for: without conflicts, none was needed.
        let drivers = git(dir, &["config", "-z", "--name-only", "--get-regexp", r"^merge\..*\.driver$"]).unwrap_or_default();
        let mut settings: Vec<(&str, &str)> = drivers.split('\0').filter(|name| !name.is_empty()).map(|name| (name, "false")).collect();
        if git(dir, &["config", "--type=bool", "--get", "merge.renormalize"]).is_ok_and(|v| v == "true") {
            // It runs the filters of the files, such as the one of Git LFS.
            settings.push(("merge.renormalize", "false"));
        }
        trial.may_be_solved = !settings.is_empty();
        trial.env.push(("GIT_CONFIG_COUNT".into(), settings.len().to_string()));
        for (i, (name, value)) in settings.into_iter().enumerate() {
            trial.env.push((format!("GIT_CONFIG_KEY_{i}"), name.into()));
            trial.env.push((format!("GIT_CONFIG_VALUE_{i}"), value.into()));
        }
        Some(trial)
    }

    /// The exit code and what it says. None if it couldn't run or it took too long.
    /// `at` has the `.gitattributes` that count.
    fn run(&self, args: &[&str], at: Oid) -> Option<(i32, String)> {
        let mut cmd = git_command(&trees::plain(&self.folder.join("files")));
        cmd.args(args).envs(self.env.iter().map(|(name, value)| (name, value))).env("GIT_ATTR_SOURCE", at.to_string()).stderr(Stdio::null());
        output_before(cmd, self.until)
    }

    /// Join two commits, from `base` if it isn't their common ancestor. None if it can't be known.
    fn merge(&self, base: Option<Oid>, ours: Oid, theirs: Oid) -> Option<Merged> {
        let base = base.map(|id| format!("--merge-base={id}"));
        let (a, b) = (ours.to_string(), theirs.to_string());
        let mut args = vec!["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages"];
        args.extend(base.as_deref());
        args.extend([a.as_str(), b.as_str()]);
        let (code, out) = self.run(&args, ours)?;
        let mut parts = out.split('\0').filter(|part| !part.is_empty());
        let tree = parts.next().map(str::to_string);
        match code {
            0 => tree.map(Merged::Clean),
            1 if self.may_be_solved => None,
            1 => tree.map(|_| Merged::Conflicts(parts.map(str::to_string).collect())),
            // Before 2.38 it doesn't know these options; before 2.40, the base.
            _ => None,
        }
    }

    fn commit(&self, tree: &str, parent: Oid) -> Option<Oid> {
        let (code, id) = self.run(&["commit-tree", tree, "-p", &parent.to_string(), "-m", "preview"], parent)?;
        Oid::from_str(id.trim()).ok().filter(|_| code == 0)
    }
}

impl Drop for Trial {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

/// Only for this user: it is going to have files of the repository. Fails if it exists.
fn private_folder(path: &Path) -> std::io::Result<()> {
    let mut folder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
    folder.create(path)
}

/// For a list of folders, where ":" (or ";" on Windows) would be taken for the end of one.
fn quoted(path: &str) -> String {
    format!("\"{}\"", path.replace('\\', "\\\\").replace('"', "\\\""))
}

fn output_before(mut cmd: Command, until: Instant) -> Option<(i32, String)> {
    let mut child = cmd.spawn().map_err(no_git).ok()?;
    let mut pipe = child.stdout.take()?;
    let reading = std::thread::spawn(move || {
        let mut out = Vec::new();
        pipe.read_to_end(&mut out).map(|_| out)
    });
    let mut pause = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < until => std::thread::sleep(pause),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
        pause = (pause * 2).min(Duration::from_millis(20));
    };
    let out = reading.join().ok()?.ok()?;
    Some((status.code()?, String::from_utf8_lossy(&out).into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{self, tests::{repo, write}};
    use std::collections::BTreeMap;

    fn save(d: &str, file: &str, text: &str) -> String {
        write(d, file, text);
        git(d, &["add", "-A"]).unwrap();
        ops::commit(d, file, false).unwrap()
    }

    fn sha(d: &str, rev: &str) -> String {
        git(d, &["rev-parse", rev]).unwrap()
    }

    /// "feature" and main, with one commit each and nothing in common.
    fn diverged(name: &str) -> String {
        let d = repo(name);
        save(&d, "base.txt", "one\ntwo\nthree\n");
        git(&d, &["switch", "-q", "-c", "feature"]).unwrap();
        save(&d, "feature.txt", "feature\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "main.txt", "main\n");
        d
    }

    /// Every file of the repository, `.git` included, with its date.
    fn photo(root: &Path) -> BTreeMap<PathBuf, (std::time::SystemTime, Vec<u8>)> {
        let mut out = BTreeMap::new();
        let mut folders = vec![root.to_path_buf()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(folder).unwrap().flatten() {
                let path = entry.path();
                // Not the entry's own: on Windows its dates are late, until someone opens the file.
                let meta = std::fs::symlink_metadata(&path).unwrap();
                if meta.is_dir() {
                    folders.push(path.clone());
                    out.insert(path, (meta.modified().unwrap(), Vec::new()));
                } else {
                    out.insert(path.clone(), (meta.modified().unwrap(), std::fs::read(path).unwrap()));
                }
            }
        }
        out
    }

    fn seen(p: &Preview) -> (Outcome, usize, Vec<&str>) {
        (p.outcome, p.commits, p.files.iter().map(String::as_str).collect())
    }

    #[test]
    fn merges_without_touching_the_repository() {
        let d = diverged("preview-merge");
        git(&d, &["switch", "-q", "-c", "clash", "feature"]).unwrap();
        save(&d, "main.txt", "another\n");
        save(&d, "año nuevo 🎉.txt", "clash\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "año nuevo 🎉.txt", "main\n");
        write(&d, "base.txt", "not committed\n");
        // Hooks would leave a trace.
        for hook in ["reference-transaction", "pre-merge-commit", "post-checkout", "post-index-change"] {
            let file = Path::new(&d).join(".git/hooks").join(hook);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "#!/bin/sh\ntouch hooked\n").unwrap();
            #[cfg(unix)]
            std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        }

        let before = photo(Path::new(&d));
        assert_eq!(seen(&merge(&d, "refs/heads/feature", "refs/heads/main").unwrap()), (Outcome::Clean, 1, vec![]));
        let clash = merge(&d, "refs/heads/clash", "refs/heads/main").unwrap();
        assert_eq!(seen(&clash), (Outcome::Conflicts, 3, vec!["año nuevo 🎉.txt", "main.txt"]));
        assert_eq!(seen(&merge(&d, "main~1", "main").unwrap()), (Outcome::Nothing, 0, vec![]));
        assert_eq!(seen(&merge(&d, "main", "main~1").unwrap()), (Outcome::Forward, 1, vec![]));
        assert_eq!(rebase(&d, "clash", "main").unwrap().outcome, Outcome::Conflicts);
        assert_eq!(rebase(&d, "feature", "main").unwrap().outcome, Outcome::Clean);
        movement(&d, "main", "feature").unwrap();
        let after = photo(Path::new(&d));
        let changed: Vec<&PathBuf> = before.keys().chain(after.keys()).filter(|path| before.get(*path) != after.get(*path)).collect();
        assert!(changed.is_empty(), "the preview has changed {changed:?}");

        // And git agrees.
        git(&d, &["checkout", "-q", "base.txt"]).unwrap();
        std::fs::remove_dir_all(Path::new(&d).join(".git/hooks")).unwrap();
        assert!(ops::merge(&d, "clash", false).is_err());
        git(&d, &["merge", "--abort"]).unwrap();
        ops::merge(&d, "feature", false).unwrap();
    }

    #[test]
    fn a_rebase_goes_commit_by_commit() {
        let d = repo("preview-rebase");
        save(&d, "a.txt", "one\n");
        git(&d, &["switch", "-q", "-c", "feature"]).unwrap();
        save(&d, "b.txt", "fine\n");
        save(&d, "a.txt", "two\n");
        // It ends as it started: a merge would see nothing here.
        let back = save(&d, "a.txt", "one\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "a.txt", "main\n");

        assert_eq!(merge(&d, "feature", "main").unwrap().outcome, Outcome::Clean);
        let p = rebase(&d, "feature", "main").unwrap();
        assert_eq!(seen(&p), (Outcome::Conflicts, 3, vec!["a.txt"]));
        let stop = p.stop.unwrap();
        assert_eq!((stop.step, stop.commit.id), (2, sha(&d, &format!("{back}~1"))));
        git(&d, &["switch", "-q", "feature"]).unwrap();
        assert!(ops::rebase(&d, "main").is_err());
        git(&d, &["rebase", "--abort"]).unwrap();

        // Commits that need the one before them.
        git(&d, &["switch", "-q", "-c", "chain", "main~1"]).unwrap();
        save(&d, "c.txt", "1\n");
        save(&d, "c.txt", "2\n");
        save(&d, "c.txt", "3\n");
        assert_eq!(seen(&rebase(&d, "chain", "main").unwrap()), (Outcome::Clean, 3, vec![]));
    }

    #[test]
    fn a_rebase_with_nothing_to_apply() {
        let d = diverged("preview-rebase-none");
        assert_eq!(rebase(&d, "main", "main").unwrap().outcome, Outcome::Nothing);
        assert_eq!(rebase(&d, "main", "main~1").unwrap().outcome, Outcome::Nothing);
        assert_eq!(rebase(&d, "main~1", "main").unwrap().outcome, Outcome::Forward);
        // The same change under another SHA.
        git(&d, &["switch", "-q", "-c", "picked"]).unwrap();
        ops::cherry_pick(&d, "feature").unwrap();
        assert_eq!(seen(&rebase(&d, "feature", "picked").unwrap()), (Outcome::Forward, 0, vec![]));
        // A merge is left out, and its commits are applied one after another.
        git(&d, &["switch", "-q", "-c", "joined", "main"]).unwrap();
        ops::merge(&d, "feature", true).unwrap();
        assert_eq!(seen(&rebase(&d, "joined", "main").unwrap()), (Outcome::Clean, 1, vec![]));
        git(&d, &["config", "rebase.rebaseMerges", "true"]).unwrap();
        assert_eq!(rebase(&d, "joined", "main").unwrap().outcome, Outcome::Unknown);
    }

    #[test]
    fn the_attributes_count_and_the_programs_of_the_user_do_not_run() {
        let d = repo("preview-drivers");
        write(&d, ".gitattributes", "list.txt merge=union\ncustom.txt merge=mine\n");
        for file in ["list.txt", "custom.txt"] {
            write(&d, file, "base\n");
        }
        save(&d, "other.txt", "base\n");
        for (branch, file) in [("union", "list.txt"), ("custom", "custom.txt"), ("other", "other.txt")] {
            git(&d, &["switch", "-q", "-c", branch, "main"]).unwrap();
            save(&d, file, &format!("base\n{branch}\n"));
            git(&d, &["switch", "-q", "main"]).unwrap();
        }
        for file in ["list.txt", "custom.txt", "other.txt"] {
            save(&d, file, "base\nmain\n");
        }
        assert_eq!(merge(&d, "union", "main").unwrap().outcome, Outcome::Clean);
        assert_eq!(merge(&d, "other", "main").unwrap().outcome, Outcome::Conflicts);

        let trace = Path::new(&d).join("trace");
        git(&d, &["config", "merge.mine.driver", &format!("touch '{}'", trace.to_string_lossy())]).unwrap();
        assert_eq!(merge(&d, "custom", "main").unwrap().outcome, Outcome::Unknown);
        assert_eq!(merge(&d, "union", "main").unwrap().outcome, Outcome::Clean);
        assert!(!trace.exists());
    }

    #[test]
    fn from_a_worktree_and_without_a_common_ancestor() {
        let d = diverged("preview-trees");
        let tree = format!("{d}-linked");
        let _ = std::fs::remove_dir_all(&tree);
        git(&d, &["worktree", "add", "-q", &tree, "feature"]).unwrap();
        assert_eq!(seen(&merge(&tree, "main", "feature").unwrap()), (Outcome::Clean, 1, vec![]));
        std::fs::remove_dir_all(&tree).unwrap();

        git(&d, &["switch", "-q", "--orphan", "alone"]).unwrap();
        save(&d, "alone.txt", "alone\n");
        assert_eq!(merge(&d, "alone", "main").unwrap().outcome, Outcome::Unrelated);
        assert_eq!(rebase(&d, "alone", "main").unwrap().outcome, Outcome::Unknown);
        assert_eq!(merge(&d, "nothing", "main").unwrap_err(), "badCommit");
    }

    #[test]
    fn it_gives_up_in_time() {
        let d = diverged("preview-slow");
        let mut trial = Trial::new(&d, &open(&d).unwrap()).unwrap();
        let folder = trial.folder.clone();
        trial.until = Instant::now();
        let mut slow = git_command(&d);
        slow.args(["-c", "alias.slow=!sleep 5", "slow"]);
        let started = Instant::now();
        assert!(output_before(slow, Instant::now() + Duration::from_millis(50)).is_none());
        assert!(started.elapsed() < Duration::from_secs(3));
        drop(trial);
        assert!(!folder.exists());
    }

    #[test]
    fn what_is_left_behind_is_swept() {
        // Not the real one: the other tests have their previews there.
        let place = std::env::temp_dir().join(format!("gitopen-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&place);
        std::fs::create_dir(&place).unwrap();
        let folder = |pid: u32| place.join(format!("{PREFIX}{pid}-0"));
        // A process that has ended, and this one.
        let mut child = Command::new(if cfg!(windows) { "cmd" } else { "true" }).args(if cfg!(windows) { &["/C", "exit"][..] } else { &[][..] }).spawn().unwrap();
        let ended = child.id();
        child.wait().unwrap();
        let (theirs, ours) = (folder(ended), folder(std::process::id()));
        for f in [&theirs, &ours] {
            let _ = std::fs::create_dir(f);
        }
        sweep_in(&place, false);
        assert_eq!(theirs.exists(), !cfg!(unix));
        assert!(ours.exists());
        sweep_in(&place, true);
        assert!(!ours.exists());
        std::fs::remove_dir_all(place).unwrap();
    }

    #[test]
    fn a_bare_setting_counts_as_yes() {
        let d = repo("preview-setting");
        assert!(!keeps_merges(&d));
        std::fs::write(Path::new(&d).join(".git/config"), std::fs::read_to_string(Path::new(&d).join(".git/config")).unwrap() + "[rebase]\n\trebaseMerges\n").unwrap();
        assert!(keeps_merges(&d));
        for (value, yes) in [("false", false), ("rebase-cousins", true), ("on", true)] {
            git(&d, &["config", "rebase.rebaseMerges", value]).unwrap();
            assert_eq!(keeps_merges(&d), yes, "{value}");
        }
    }

    #[test]
    fn what_a_branch_leaves_behind() {
        let d = diverged("preview-move");
        let all = |gained, left_out, nowhere| Move { gained, left_out, nowhere };
        assert_eq!(movement(&d, "feature", "main").unwrap(), all(1, 1, 1));
        assert_eq!(movement(&d, "main", "main~1").unwrap(), all(0, 1, 1));
        git(&d, &["tag", "-a", "-m", "v1", "v1", "main"]).unwrap();
        assert_eq!(movement(&d, "main", "main~1").unwrap(), all(0, 1, 0));
        git(&d, &["branch", "old", "main~1"]).unwrap();
        assert_eq!(movement(&d, "old", "main").unwrap(), all(1, 0, 0));
        // A tag of the same name isn't the branch.
        git(&d, &["tag", "old", "main"]).unwrap();
        assert_eq!(movement(&d, "old", &sha(&d, "main")).unwrap(), all(1, 0, 0));
    }
}
