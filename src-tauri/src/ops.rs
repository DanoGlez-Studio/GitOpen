//! Everything that changes a repository or talks to a remote runs the user's own
//! `git`, so their config, credential helpers, SSH keys and hooks all apply.

use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use serde::Deserialize;

use crate::commits;
use crate::error::{Error, Result};
use crate::lfs;
use crate::patch;
use crate::progress;
use crate::submodules::{self, Follow, following};
use crate::trees;
use crate::undo::{self, Action};
use crate::worktree::{self, DiffOpts, DiffSource, Gone, StatusEntry};

pub(crate) fn git_command(dir: &str) -> Command {
    let mut cmd = Command::new("git");
    if let Some(path) = crate::env::path() {
        cmd.env("PATH", path);
    }
    cmd.arg("-C").arg(dir);
    #[cfg(all(test, unix))]
    lfs::tests::isolate(&mut cmd);
    lfs::prepare(&mut cmd);
    // The tests' submodules live in local folders, which git refuses to clone by default.
    // Windows converts line endings on checkout, clones included; the tests compare bytes.
    #[cfg(test)]
    cmd.args(["-c", "protocol.file.allow=always", "-c", "core.autocrlf=false"]);
    // Never wait for a password on a terminal nobody can see: fail with a message instead.
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        // Continue / commit without opening an editor.
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true")
        // git's messages in English, so `explain` can recognise them; the app adds its own note in Spanish.
        .env("LANGUAGE", "C")
        .env("LC_MESSAGES", "C")
        .env_remove("LC_ALL")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub(crate) fn no_git(e: std::io::Error) -> Error {
    Error::new("gitNotFound").detail(e)
}

pub(crate) fn finish(out: std::process::Output) -> Result<String> {
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() {
        return Ok(stdout);
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let msg = [stderr, stdout]
        .into_iter()
        .flat_map(|s| s.lines().map(str::to_string).collect::<Vec<_>>())
        // git's "hint:" lines explain terminal commands; the app offers its own way out.
        // `git worktree add` announces itself before failing.
        .filter(|l| !l.starts_with("hint:") && !l.starts_with("Preparing worktree") && !l.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Err(explain(&msg))
}

/// A code for the failures people hit most, which the interface explains before git's own message.
pub(crate) fn explain(msg: &str) -> Error {
    if msg.is_empty() {
        return Error::new("gitFailed");
    }
    // A fetch set up to write local branches names the worktree too, but it may be this very one.
    if let Some(in_use) = trees::in_use(msg).filter(|_| !msg.contains("refusing to fetch into")) {
        // Its text says the same as that line of git.
        return if msg.lines().count() > 1 { in_use.detail(msg) } else { in_use };
    }
    let lower = msg.to_lowercase();
    let has = |texts: &[&str]| texts.iter().any(|t| lower.contains(t));
    let code = if let Some(code) = lfs::explain(&lower) {
        code
    } else if has(&["not possible to fast-forward", "diverging branches"]) {
        "diverged"
    } else if has(&["could not read username", "authentication failed", "terminal prompts disabled", "permission denied (publickey)"]) {
        "noCredentials"
    } else if has(&["would be overwritten", "your local changes", "not uptodate"]) {
        "localChanges"
    } else if has(&["[rejected]"]) && has(&["fetch first", "non-fast-forward"]) {
        "pushRejected"
    } else if has(&["not fully merged"]) {
        "branchNotMerged"
    } else if has(&["smudge filter lfs failed", "clean filter 'lfs' failed", "smudge error:"]) {
        "lfsFailed"
    } else if has(&["conflict"]) {
        "conflicts"
    } else if has(&["transport 'file' not allowed"]) {
        "submoduleLocalUrl"
    } else if has(&["not our ref", "did not contain"]) {
        "submoduleCommitMissing"
    } else if has(&["not a git repository"]) {
        "notARepo"
    } else if has(&["is a missing but"]) {
        "worktreeStillListed"
    } else if has(&["working trees containing submodules"]) {
        "worktreeHasSubmodules"
    } else if has(&["timestamp too large", "invalid date format", "malformed author", "lacks author header", "unable to parse commit author", "malformed ident"]) {
        "commitMalformed"
    } else if has(&["bad object head", "bad object refs/", "failed to traverse", "unable to read tree", "unable to read sha1", "is corrupt"]) {
        commits::DAMAGED
    } else {
        ""
    };
    Error::new(code).detail(msg)
}

/// Run `git <args>` in `dir`. On failure the error is git's own message.
pub fn git(dir: &str, args: &[&str]) -> Result<String> {
    let out = git_command(dir)
        .args(args)
        .output()
        .map_err(no_git)?;
    finish(out)
}

pub(crate) fn git_stdin(dir: &str, args: &[&str], input: &[u8]) -> Result<String> {
    let mut child = git_command(dir)
        .args(args)
        .stdin(Stdio::piped())
        .spawn()
        .map_err(no_git)?;
    let written = child.stdin.take().unwrap().write_all(input);
    // If git ended without reading it all, what it says is the reason, not the broken pipe.
    let out = finish(child.wait_with_output().map_err(Error::from)?)?;
    match written {
        Err(e) if e.kind() != std::io::ErrorKind::BrokenPipe => Err(e.into()),
        _ => Ok(out),
    }
}

/// Run git on some files. Their names are taken literally: "[id].tsx" is a common
/// name, and as a pattern it would also match, and discard, "i.tsx".
///
/// A folder can have thousands of them, and Windows allows 32K characters per
/// command, so they may go in several. With no files, git doesn't run: it would
/// take it as all of them.
pub(crate) fn git_on(dir: &str, args: &[&str], paths: &[String]) -> Result<()> {
    let literal: Vec<String> = paths.iter().map(|p| format!(":(top,literal){p}")).collect();
    let mut rest = literal.as_slice();
    while !rest.is_empty() {
        let mut length = 0;
        let fit = rest.iter().take_while(|p| { length += p.len() + 3; length < 16_000 }).count().max(1);
        let (chunk, left) = rest.split_at(fit);
        let mut all = args.to_vec();
        all.push("--");
        all.extend(chunk.iter().map(String::as_str));
        git(dir, &all)?;
        rest = left;
    }
    Ok(())
}

pub(crate) fn check_ref_name(name: &str) -> Result<()> {
    if name.trim().is_empty() || name.starts_with('-') {
        return Err("badName".into());
    }
    Ok(())
}

// --- Working directory -------------------------------------------------------

pub fn stage(dir: &str, paths: &[String]) -> Result<()> {
    lfs::can_store(dir, paths)?;
    let status = worktree::working_status(dir)?;
    add(dir, &with_old_names(paths, &status.unstaged))
}

/// For files that `can_store` has seen. Without `git-lfs`, git may fail over a pointer
/// that is already one, and then it doesn't need the filter.
fn add(dir: &str, paths: &[String]) -> Result<()> {
    let add = || git_on(dir, &["add", "-A"], paths);
    add().or_else(|e| if e == "lfsMissing" { lfs::moving(dir, add) } else { Err(e) })
}

/// The files, and the names they had if they are renamed: half a rename is a new
/// file, or a deleted one.
fn with_old_names(paths: &[String], entries: &[StatusEntry]) -> Vec<String> {
    let chosen: HashSet<&String> = paths.iter().collect();
    let old = entries.iter().filter(|e| chosen.contains(&e.path)).filter_map(|e| e.old_path.as_ref()).filter(|old| !chosen.contains(old));
    paths.iter().chain(old).cloned().collect()
}

/// Stage everything except other repositories that happen to be inside this one:
/// `git add` would record them as submodules without a URL.
pub fn stage_all(dir: &str) -> Result<()> {
    let (status, same) = worktree::read_status(dir)?;
    let changed = status.unstaged.iter().chain(&status.conflicted).filter(|e| e.submodule.is_none() && e.status != "deleted").map(|e| e.path.clone());
    lfs::can_store(dir, &changed.chain(same).collect::<Vec<_>>())?;
    let excluded: Vec<String> = status
        .unstaged
        .iter()
        .filter(|e| e.submodule.as_ref().is_some_and(|s| s.foreign))
        .map(|e| format!(":(top,exclude,literal){}", e.path))
        .collect();
    let mut args = vec!["add", "-A"];
    if !excluded.is_empty() {
        args.extend(["--", ":/"]);
        args.extend(excluded.iter().map(String::as_str));
    }
    git(dir, &args).map(drop).or_else(|e| {
        if e != "lfsMissing" {
            return Err(e);
        }
        // Only what has been looked at: without the filter, anything else would go as it is.
        let seen = status.unstaged.iter().filter(|e| !e.submodule.as_ref().is_some_and(|s| s.foreign)).chain(&status.conflicted);
        let seen: Vec<String> = seen.map(|e| e.path.clone()).collect();
        add(dir, &with_old_names(&seen, &status.unstaged))
    })
}

pub fn unstage(dir: &str, paths: &[String]) -> Result<()> {
    let status = worktree::working_status(dir)?;
    if status.unborn {
        return git_on(dir, &["rm", "--cached", "-r", "-q"], paths);
    }
    git_on(dir, &["restore", "--staged"], &with_old_names(paths, &status.staged))
}

pub fn unstage_all(dir: &str) -> Result<()> {
    if worktree::working_status(dir)?.unborn {
        return git(dir, &["rm", "--cached", "-r", "-q", "."]).map(drop);
    }
    git(dir, &["reset", "-q"]).map(drop)
}

/// Throw away unstaged changes. Untracked files are deleted; renamed ones get their
/// name back; submodules go back to their recorded commit. Other repositories inside
/// this one are left alone.
pub fn discard(dir: &str, paths: &[String]) -> Result<()> {
    let status = worktree::working_status(dir)?;
    let (subs, paths): (Vec<String>, Vec<String>) = paths
        .iter()
        .cloned()
        .partition(|p| status.unstaged.iter().any(|e| e.path == *p && e.submodule.is_some()));
    // git doesn't know the new name of a renamed file: to it, it is untracked.
    let chosen: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let untracked: Vec<&StatusEntry> =
        status.unstaged.iter().filter(|e| matches!(e.status, "untracked" | "renamed") && chosen.contains(e.path.as_str())).collect();
    let deleted: HashSet<&str> = untracked.iter().map(|e| e.path.as_str()).collect();
    let tracked: Vec<String> = paths.iter().filter(|p| !deleted.contains(p.as_str())).cloned().collect();
    let old_names: Vec<String> = untracked.iter().filter_map(|e| e.old_path.clone()).collect();

    // Everything is looked at before touching anything. Git would take away what is
    // in the place of a file, even if it is a whole folder, without a word.
    let root = worktree::open(dir)?.workdir().ok_or("noWorkdir")?.to_path_buf();
    let in_place = |p: &String| undo::in_the_way(&root, p, &deleted);
    // What a submodule has inside is thrown away on purpose.
    let found = tracked.iter().chain(&old_names).find_map(in_place).or_else(|| subs.iter().find_map(|p| in_place(p).filter(|found| found != p)));
    if let Some(found) = found {
        return Err(in_the_way(found));
    }
    lfs::can_write(dir, &tracked.iter().chain(&old_names).cloned().collect::<Vec<_>>())?;
    // Some can only come back once what is in their place is gone.
    let (mut later, now): (Vec<String>, Vec<String>) =
        tracked.into_iter().partition(|p| undo::obstacle(&root, p).is_some_and(|found| found != *p || root.join(p).is_dir()));
    later.extend(old_names);
    lfs::skipping(|| {
        git_on(dir, &["restore", "--worktree"], &now)?;
        git_on(dir, &["clean", "-f", "-q"], &deleted.iter().map(|p| p.to_string()).collect::<Vec<_>>())?;
        git_on(dir, &["restore", "--worktree"], &later)
    })?;
    for path in subs.iter().filter(|p| !status.unstaged.iter().any(|e| e.path == **p && e.status == "untracked")) {
        submodules::discard(dir, path)?;
    }
    Ok(())
}

fn in_the_way(path: String) -> Error {
    Error::new("fileInTheWay").with("path", path)
}

/// Write a file as it is in `commit`, such as a stash. The index stays as it is. If
/// the commit doesn't have the file, git deletes it.
///
/// Git would take away a file in the place of one of its folders, or a whole folder
/// in its own place, without a word. Here that is an error.
pub fn restore_file(dir: &str, commit: &str, file: &str) -> Result<()> {
    git2::Oid::from_str(commit).map_err(|_| "badCommit")?;
    let root = worktree::open(dir)?.workdir().ok_or("noWorkdir")?.to_path_buf();
    let is_folder = |path: &str| std::fs::symlink_metadata(root.join(path)).is_ok_and(|m| m.is_dir());
    if let Some(found) = undo::obstacle(&root, file).filter(|found| found != file || is_folder(found)) {
        return Err(in_the_way(found));
    }
    lfs::can_write(dir, &[file.to_string()])?;
    lfs::skipping(|| git_on(dir, &["restore", "--worktree", &format!("--source={commit}^{{commit}}")], &[file.to_string()]))
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum HunkAction {
    Stage,
    Unstage,
    Discard,
}

/// Whether git changes what one of these files holds when it goes into the
/// repository, in a way libgit2 doesn't: with a filter program (Git LFS, one that
/// removes passwords) or from another encoding.
///
/// Asks git itself, because libgit2 doesn't read every file git takes attributes
/// and settings from, such as the system ones of Homebrew's git.
pub fn filtered(dir: &str, paths: &[String]) -> Result<bool> {
    // Plain names, not `git_on`: this command takes no patterns.
    let mut args = vec!["check-attr", "-z", "filter", "working-tree-encoding", "--"];
    args.extend(paths.iter().map(String::as_str));
    let out = git(dir, &args)?;
    // Path, attribute and value, over and over.
    let fields: Vec<&str> = out.split('\0').collect();
    for field in fields.chunks_exact(3) {
        let (attribute, value) = (field[1], field[2]);
        if matches!(value, "unspecified" | "unset" | "set") {
            continue;
        }
        if attribute == "working-tree-encoding" {
            if !matches!(value.to_lowercase().as_str(), "utf-8" | "utf8") {
                return Ok(true);
            }
            continue;
        }
        // Not even without a program: its lines must never be mixed with those of a pointer.
        if value == "lfs" {
            return Ok(true);
        }
        // Without a program, git leaves the file as it is.
        for program in ["clean", "smudge", "process"] {
            if !git(dir, &["config", "--default", "", "--get", &format!("filter.{value}.{program}")])?.is_empty() {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// What to apply of one hunk of the diff on screen.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinePick {
    pub hunk: usize,
    /// The hunk's `fingerprint` when the user saw it.
    pub fingerprint: String,
    /// Positions in the hunk's `lines`; `None` is the whole hunk.
    pub lines: Option<Vec<usize>>,
}

/// Stage, unstage or discard some lines of a file. `opts` must be the ones of the
/// diff on screen: they decide what each hunk is.
pub fn apply_lines(dir: &str, file: &str, picks: &[LinePick], action: HunkAction, opts: DiffOpts) -> Result<()> {
    if opts.ignore_whitespace {
        return Err("whitespaceIgnored".into());
    }
    let (source, mut args) = match action {
        HunkAction::Stage => (DiffSource::Unstaged, vec!["apply", "--cached"]),
        HunkAction::Unstage => (DiffSource::Staged, vec!["apply", "--cached", "-R"]),
        HunkAction::Discard => (DiffSource::Unstaged, vec!["apply", "-R"]),
    };
    if matches!(action, HunkAction::Discard) {
        // It writes the file again if it was deleted.
        let root = worktree::open(dir)?.workdir().ok_or("noWorkdir")?.to_path_buf();
        if let Some(found) = undo::in_the_way(&root, file, &HashSet::new()) {
            return Err(in_the_way(found));
        }
    }
    let patch = patch::build(dir, source, file, picks, !matches!(action, HunkAction::Stage), opts)?;
    args.push("--whitespace=nowarn");
    if opts.context == 0 {
        // git refuses changes without lines around them unless told they are on purpose.
        args.push("--unidiff-zero");
    }
    args.push("-");
    git_stdin(dir, &args, &patch).map(drop)
}

pub fn commit(dir: &str, message: &str, amend: bool) -> Result<String> {
    if message.trim().is_empty() {
        return Err("emptyMessage".into());
    }
    let mut args = vec!["commit", "-F", "-"];
    if amend {
        args.push("--amend");
    }
    let commit = || git_stdin(dir, &args, message.as_bytes());
    commit().or_else(|e| if e == "lfsMissing" && lfs::settle(dir) { commit() } else { Err(e) })?;
    git(dir, &["rev-parse", "HEAD"])
}

// --- Branches ----------------------------------------------------------------

/// Check out a local branch, or create a local branch that tracks a remote one.
pub fn checkout(dir: &str, branch: &str, remote: bool) -> Result<()> {
    check_ref_name(branch)?;
    if !remote {
        return switch(dir, &[branch], Some(branch));
    }
    // origin/feature → feature; reuse the local branch if it already exists.
    let local = branch.split_once('/').map(|(_, b)| b).unwrap_or(branch);
    let exists = git(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{local}")]).is_ok();
    if exists {
        switch(dir, &[local], Some(local))
    } else {
        // The whole name: a local "alice/fix" would win over the "fix" of the remote "alice".
        switch(dir, &["--track", &format!("refs/remotes/{branch}")], Some(local))
    }
}

pub fn checkout_commit(dir: &str, sha: &str) -> Result<()> {
    // For git, a branch with that name goes first, even if it is a whole SHA. Only then,
    // because what it is given here is what the history of HEAD will say.
    let taken = worktree::open(dir)?.find_reference(&format!("refs/heads/{sha}")).is_ok();
    switch(dir, &["--detach", &if taken { format!("{sha}^{{commit}}") } else { sha.to_string() }], None)
}

/// `git switch`, to a branch or to a commit on its own. When the only thing that fails is
/// a hook, git says the same as if it hadn't switched.
pub(crate) fn switch(dir: &str, args: &[&str], branch: Option<&str>) -> Result<()> {
    let before = head_name(dir);
    let mut all = vec!["switch", "-q"];
    all.extend(args);
    git(dir, &all).map(drop).or_else(|e| {
        let now = head_name(dir);
        let arrived = match branch {
            Some(name) => now == format!("refs/heads/{name}"),
            None => !now.starts_with("refs/"),
        };
        if arrived && now != before { Ok(hook_failed(&e)) } else { Err(e) }
    })
}

/// The branch of HEAD, or its commit if it is on its own.
pub(crate) fn head_name(dir: &str) -> String {
    git(dir, &["symbolic-ref", "-q", "HEAD"]).or_else(|_| git(dir, &["rev-parse", "--verify", "-q", "HEAD"])).unwrap_or_default()
}

/// The operation is done, but the user has to know about this.
pub(crate) fn hook_failed(e: &Error) {
    submodules::note(Error::new("hookFailed").detail(e.text()));
}

/// From a remote branch, git would make the new one follow it, also under another
/// name: "fix", started on origin/main, would pull from main and be meant for it.
pub(crate) fn follows_another(dir: &str, name: &str, start: &str) -> bool {
    let whole = git(dir, &["rev-parse", "--symbolic-full-name", "--verify", "-q", start]).unwrap_or_default();
    whole.strip_prefix("refs/remotes/").is_some_and(|from| !git(dir, &["remote"]).is_ok_and(|all| all.lines().any(|r| from == format!("{r}/{name}"))))
}

/// Where a new branch starts, as git has to be told. A whole SHA is that commit, and not a
/// branch that has been given the same name, which would go first.
pub(crate) fn start_at(start: &str) -> String {
    let whole = git2::Oid::from_str(start).is_ok_and(|id| id.to_string() == start.to_lowercase());
    if whole { format!("{start}^{{commit}}") } else { start.to_string() }
}

pub fn create_branch(dir: &str, name: &str, start: Option<&str>, switch: bool) -> Result<()> {
    check_ref_name(name)?;
    let start = start.unwrap_or("HEAD");
    let mut args = if switch { vec!["-c", name] } else { vec!["branch", name] };
    if follows_another(dir, name, start) {
        args.push("--no-track");
    }
    let start = start_at(start);
    args.push(&start);
    if switch { self::switch(dir, &args, Some(name)) } else { git(dir, &args).map(drop) }
}

pub fn delete_branch(dir: &str, name: &str, force: bool) -> Result<()> {
    git(dir, &["branch", if force { "-D" } else { "-d" }, name]).map(drop)
}

pub fn delete_remote_branch(dir: &str, remote_branch: &str) -> Result<()> {
    let (remote, branch) = remote_branch.split_once('/').ok_or("badRemoteBranch")?;
    progress::git(dir, &["push", "--progress", remote, "--delete", &format!("refs/heads/{branch}")]).map(drop)
}

pub fn rename_branch(dir: &str, old: &str, new: &str) -> Result<()> {
    check_ref_name(new)?;
    git(dir, &["branch", "-m", old, new]).map(drop)
}

/// Point a branch at another commit, unless it has moved from where the user saw it.
/// The current one takes the files along, and keeps the changes that aren't committed
/// or refuses if they clash.
pub fn move_branch(dir: &str, name: &str, from: &str, to: &str) -> Result<()> {
    let to = git2::Oid::from_str(to).map_err(|_| "badCommit")?.to_string();
    let repo = worktree::open(dir)?;
    let full = format!("refs/heads/{name}");
    if repo.refname_to_id(&full).map_or(true, |tip| tip.to_string() != from) {
        return Err("branchMoved".into());
    }
    if let Some((branch, path)) = trees::in_use_elsewhere(&repo).remove_entry(name) {
        let code = if std::path::Path::new(&path).exists() { "branchInUse" } else { "branchInUseGone" };
        return Err(Error::new(code).with("branch", branch).with("path", path));
    }
    let current = git(dir, &["symbolic-ref", "-q", "HEAD"]).is_ok_and(|head| head == full);
    if current {
        return reset(dir, &to, "keep");
    }
    git(dir, &["branch", "-f", "--no-track", name, &start_at(&to)]).map(drop)
}

/// The shortest name that can only be this branch, as git writes it in the message of
/// a merge: "fix", or "heads/fix" if a tag or a remote branch could be meant too.
/// `name` is a full ref; anything else stays as it is.
pub fn short_name(dir: &str, name: &str) -> String {
    if !name.starts_with("refs/") {
        return name.to_string();
    }
    git(dir, &["rev-parse", "--abbrev-ref=strict", name]).ok().filter(|short| !short.is_empty()).unwrap_or_else(|| name.to_string())
}

pub fn merge(dir: &str, target: &str, no_ff: bool) -> Result<String> {
    let mut args = vec!["merge", "--no-edit"];
    if no_ff {
        args.push("--no-ff");
    }
    args.push(target);
    git(dir, &args)
}

pub fn rebase(dir: &str, onto: &str) -> Result<String> {
    git(dir, &["rebase", "--autostash", onto])
}

pub fn cherry_pick(dir: &str, sha: &str) -> Result<String> {
    git(dir, &["cherry-pick", sha])
}

pub fn revert(dir: &str, sha: &str) -> Result<String> {
    git(dir, &["revert", "--no-edit", sha])
}

pub fn reset(dir: &str, sha: &str, mode: &str) -> Result<()> {
    let flag = match mode {
        "soft" => "--soft",
        "hard" => "--hard",
        "keep" => "--keep",
        _ => "--mixed",
    };
    git(dir, &["reset", "-q", flag, sha]).map(drop)
}

/// Continue or abort the merge, rebase, cherry-pick or revert in progress.
pub fn sequence(dir: &str, action: &str) -> Result<String> {
    let state = worktree::working_status(dir)?.state;
    let cmd = match state {
        "merge" => "merge",
        "rebase" => "rebase",
        "cherry-pick" => "cherry-pick",
        "revert" => "revert",
        _ => return Err("nothingInProgress".into()),
    };
    let flag = match action {
        "continue" if cmd == "merge" => {
            // `git merge --continue` needs everything resolved; it commits with MERGE_MSG.
            return git(dir, &["commit", "--no-edit"]);
        }
        "continue" => "--continue",
        "skip" if cmd == "rebase" || cmd == "cherry-pick" => "--skip",
        "abort" => "--abort",
        _ => return Err("badAction".into()),
    };
    git(dir, &[cmd, flag])
}

/// Resolve a conflicted file with one side, then mark it resolved. `side` is
/// git's own "ours" or "theirs" (see `Gone`). Keeping a side that doesn't have
/// the file deletes it.
pub fn resolve(dir: &str, file: &str, side: &str) -> Result<()> {
    let (flag, missing) = match side {
        "ours" => ("--ours", Gone::Ours),
        "theirs" => ("--theirs", Gone::Theirs),
        _ => return Err("badAction".into()),
    };
    let repo = git2::Repository::open(dir).map_err(Error::from)?;
    if submodules::in_conflict(&repo, file) {
        return Err(submodules::CONFLICT_HELP.into());
    }
    // Literal: "[a].txt" must not match, and delete, "a.txt" too.
    let path = format!(":(top,literal){file}");
    if worktree::gone_side(&repo, file).is_some_and(|gone| gone == missing || gone == Gone::Both) {
        return git(dir, &["rm", "-q", "--", &path]).map(drop);
    }
    lfs::can_write(dir, &[file.to_string()])?;
    lfs::skipping(|| git(dir, &["checkout", flag, "--", &path]))?;
    git(dir, &["add", "--", &path]).map(drop)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebaseStep {
    pub sha: String,
    /// "pick" | "reword" | "squash" | "fixup" | "drop"
    pub action: String,
    /// New message for "reword".
    pub message: Option<String>,
}

/// Run `git rebase -i base` with a prepared todo list: no editor ever opens.
pub fn interactive_rebase(dir: &str, base: &str, steps: &[RebaseStep]) -> Result<String> {
    if steps.iter().all(|s| s.action == "drop") {
        return Err("rebaseDropsAll".into());
    }
    if steps.first().map(|s| s.action == "squash" || s.action == "fixup").unwrap_or(false) {
        return Err("rebaseFirstSquash".into());
    }
    let work = std::env::temp_dir().join(format!("gitopen-rebase-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)));
    std::fs::create_dir_all(&work).map_err(Error::from)?;
    // Paths for git's shell: forward slashes and single quotes, also on Windows.
    let sh = |p: &std::path::Path| format!("'{}'", p.to_string_lossy().replace('\\', "/").replace('\'', "'\\''"));

    let mut todo = String::new();
    for (i, step) in steps.iter().enumerate() {
        if step.sha.is_empty() || !step.sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("badCommit".into());
        }
        let verb = match step.action.as_str() {
            "pick" | "reword" => "pick",
            "squash" => "squash",
            "fixup" => "fixup",
            "drop" => "drop",
            _ => return Err("badAction".into()),
        };
        todo.push_str(&format!("{verb} {}\n", step.sha));
        if step.action == "reword" {
            let msg = step.message.as_deref().unwrap_or("").trim();
            if msg.is_empty() {
                return Err("rewordEmpty".into());
            }
            let file = work.join(format!("msg-{i}.txt"));
            std::fs::write(&file, msg).map_err(Error::from)?;
            todo.push_str(&format!("exec git commit --amend --allow-empty -q -F {}\n", sh(&file)));
        }
    }
    let todo_file = work.join("todo.txt");
    std::fs::write(&todo_file, todo).map_err(Error::from)?;

    let out = git_command(dir)
        .env("GIT_SEQUENCE_EDITOR", format!("cp {}", sh(&todo_file)))
        .args(["rebase", "-i", "--autostash", base])
        .output()
        .map_err(no_git);
    let _ = std::fs::remove_dir_all(&work);
    finish(out?)
}

pub fn set_identity(dir: &str, name: &str, email: &str, global: bool) -> Result<()> {
    if name.trim().is_empty() || email.trim().is_empty() {
        return Err("identityEmpty".into());
    }
    let scope = if global { "--global" } else { "--local" };
    git(dir, &["config", scope, "user.name", name.trim()])?;
    git(dir, &["config", scope, "user.email", email.trim()]).map(drop)
}

// --- Tags --------------------------------------------------------------------

pub fn create_tag(dir: &str, name: &str, sha: &str, message: Option<&str>) -> Result<()> {
    check_ref_name(name)?;
    match message.filter(|m| !m.trim().is_empty()) {
        Some(m) => git(dir, &["tag", "-a", name, "-m", m, sha]).map(drop),
        None => git(dir, &["tag", name, sha]).map(drop),
    }
}

pub fn delete_tag(dir: &str, name: &str) -> Result<()> {
    git(dir, &["tag", "-d", name]).map(drop)
}

pub fn push_tag(dir: &str, remote: &str, name: &str) -> Result<String> {
    progress::git(dir, &["push", "--progress", remote, &format!("refs/tags/{name}")])
}

// --- Remotes -----------------------------------------------------------------

pub fn fetch(dir: &str) -> Result<String> {
    let remotes = git(dir, &["remote"])?;
    // `--all` doesn't pass `--progress` on when there are several, so they are fetched
    // here one by one, as it would. Unless the user wants them at the same time.
    if remotes.lines().count() < 2 || git(dir, &["config", "--get", "fetch.parallel"]).is_ok() {
        return progress::git(dir, &["fetch", "--progress", "--all", "--prune", "--tags"]);
    }
    let skipped = |remote: &str| {
        ["skipFetchAll", "skipDefaultUpdate"]
            .iter()
            .any(|key| git(dir, &["config", "--type=bool", "--get", &format!("remote.{remote}.{key}")]).is_ok_and(|v| v == "true"))
    };
    let mut args = vec!["fetch", "--progress", "--prune", "--tags"];
    let mut failed: Vec<(&str, Error)> = Vec::new();
    for remote in remotes.lines().filter(|r| !skipped(r)) {
        let all: Vec<&str> = args.iter().copied().chain(["--", remote]).collect();
        match progress::git(dir, &all) {
            Err(e) if e == progress::CANCELLED => return Err(e),
            Err(e) => failed.push((remote, e)),
            Ok(_) => {}
        }
        if args.len() == 4 {
            args.push("--append"); // To FETCH_HEAD, after the first one.
        }
    }
    let code = failed.iter().map(|(_, e)| e.code).find(|c| !c.is_empty()).unwrap_or("");
    if failed.is_empty() {
        return Ok(String::new());
    }
    let all: Vec<String> = failed.iter().map(|(remote, e)| format!("{remote}: {}", e.text())).collect();
    Err(Error::new(code).detail(all.join("\n\n")))
}

/// `git pull`, in its two halves: the download can be cancelled, and joining the
/// changes can't, so a merge is never left halfway.
///
/// Only the second half is recorded: the user goes on working while the first one
/// waits for the network, and undoing the pull must not undo that.
pub fn pull(dir: &str, mode: &str) -> Result<Follow> {
    match download(dir, mode)? {
        Some(pull) => following(dir, || undo::recorded(dir, Action::Pull, || pull.join(dir))),
        // Here the two halves can't be told apart, so it can't be undone.
        None => following(dir, || undo::unrecorded(dir, || whole_pull(dir, mode))),
    }
}

/// What the tests of `undo` record by themselves.
#[cfg(test)]
pub fn pull_unrecorded(dir: &str, mode: &str) -> Result<String> {
    download(dir, mode)?.map_or_else(|| whole_pull(dir, mode), |pull| pull.join(dir))
}

fn pull_flag(mode: &str) -> &'static str {
    match mode {
        "rebase" => "--rebase",
        "merge" => "--no-rebase",
        _ => "--ff-only",
    }
}

/// What `git pull` writes in the reflog.
fn pull_reflog(mode: &str) -> String {
    format!("pull {} --autostash", pull_flag(mode))
}

/// Git itself says what is wrong, or does the parts not repeated here.
fn whole_pull(dir: &str, mode: &str) -> Result<String> {
    progress::no_way_back()?;
    let mut cmd = git_command(dir);
    cmd.env("GIT_REFLOG_ACTION", pull_reflog(mode)).args(["pull", "--progress", pull_flag(mode), "--autostash"]);
    finish(progress::run(cmd)?)
}

/// A pull whose changes are already here, still to be joined to the branch.
struct Pull<'a> {
    mode: &'a str,
    /// The name of the upstream branch.
    upstream: String,
    /// Where HEAD was before the download.
    head: (String, String),
    fork: Option<String>,
}

/// The branch and the commit of HEAD.
fn head_state(dir: &str) -> Result<(String, String)> {
    Ok((git(dir, &["rev-parse", "--symbolic-full-name", "HEAD"])?, git(dir, &["rev-parse", "HEAD"])?))
}

/// The first half of a pull; None if it has to be done whole.
fn download<'a>(dir: &str, mode: &'a str) -> Result<Option<Pull<'a>>> {
    let Some(upstream) = splittable(dir) else { return Ok(None) };
    let head = head_state(dir)?;
    // Before the download, which moves the remote branch: where this one left it, in case it was rewritten.
    let fork = if mode == "rebase" { fork_point(dir) } else { None };
    // Without `--update-head-ok`, which `git pull` has: git refuses to move the current
    // branch, because its files would stay behind.
    progress::git(dir, &["fetch", "--progress"])?;
    progress::no_way_back()?;
    Ok(Some(Pull { mode, upstream, head, fork }))
}

impl Pull<'_> {
    fn join(&self, dir: &str) -> Result<String> {
        // Someone committed or changed branch meanwhile: what was downloaded may not be for here.
        if head_state(dir)? != self.head {
            return Err("pullMoved".into());
        }
        let reflog = pull_reflog(self.mode);
        let run = |args: &[&str]| {
            let out = git_command(dir).env("GIT_REFLOG_ACTION", &reflog).args(args).output();
            finish(out.map_err(no_git)?)
        };
        let Some(theirs) = fetched_head(dir)? else {
            return Err(Error::new("upstreamGone").with("branch", &self.upstream));
        };
        // --autostash: local changes are set aside and put back, so a dirty tree doesn't block the pull.
        let merge = |ff: Option<&str>| {
            let mut args = vec!["merge", "--autostash"];
            args.extend(ff);
            args.push("FETCH_HEAD");
            run(&args)
        };
        match self.mode {
            "merge" => merge(pull_ff(dir)),
            "rebase" if git(dir, &["merge-base", "--is-ancestor", "HEAD", &theirs]).is_err() => {
                let fork = self.fork.as_ref().filter(|fork| !git(dir, &["merge-base", "--octopus", "HEAD", &theirs, fork]).is_ok_and(|base| base == **fork));
                run(&["rebase", "--autostash", "--onto", &theirs, fork.unwrap_or(&theirs)])
            }
            _ => merge(Some("--ff-only")),
        }
    }
}

/// The name of the upstream branch, if pulling is nothing more than a fetch and a
/// merge or rebase. Not so, for example, with a merge already in progress, in a
/// branch without commits, or if git updates the submodules or local branches too.
fn splittable(dir: &str) -> Option<String> {
    let repo = git2::Repository::open(dir).ok()?;
    let head = repo.head().ok().filter(|h| h.is_branch())?;
    if repo.state() != git2::RepositoryState::Clean || repo.index().ok()?.has_conflicts() {
        return None;
    }
    if git(dir, &["config", "--type=bool", "--get", "submodule.recurse"]).is_ok_and(|v| v == "true") {
        return None;
    }
    let branch = head.shorthand().ok()?;
    let remote = git(dir, &["config", "--get", &format!("branch.{branch}.remote")]).unwrap_or_else(|_| "origin".into());
    let refspecs = git(dir, &["config", "--get-all", &format!("remote.{remote}.fetch")]).unwrap_or_default();
    if refspecs.lines().any(writes_local_branches) {
        return None;
    }
    let upstream = git(dir, &["config", "--get-all", &format!("branch.{branch}.merge")]).ok()?;
    (upstream.lines().count() == 1).then(|| upstream.strip_prefix("refs/heads/").unwrap_or(&upstream).to_string())
}

/// Whether fetching with this refspec can move a local branch, perhaps the current
/// one. `git pull` then brings the files along, and the first half alone wouldn't.
fn writes_local_branches(refspec: &str) -> bool {
    // "+refs/*:refs/*" writes them too, and a name on its own is that of a branch.
    let to = refspec.split_once(':').map_or("", |(_, to)| to);
    let fixed = to.split('*').next().unwrap_or("");
    !to.is_empty() && (!fixed.starts_with("refs/") || fixed.starts_with("refs/heads/") || "refs/heads/".starts_with(fixed))
}

/// The commit this branch started from, also if it is no longer in the remote one.
fn fork_point(dir: &str) -> Option<String> {
    let tracking = git(dir, &["rev-parse", "--symbolic-full-name", "@{u}"]).ok()?;
    git(dir, &["merge-base", "--fork-point", &tracking, "HEAD"]).ok().filter(|sha| !sha.is_empty())
}

/// The commit that the last fetch brought to be joined to this branch.
fn fetched_head(dir: &str) -> Result<Option<String>> {
    let repo = git2::Repository::open(dir)?;
    let text = std::fs::read(repo.path().join("FETCH_HEAD"))?;
    let text = String::from_utf8_lossy(&text);
    // "<sha> TAB [not-for-merge] TAB <where from>"
    Ok(text.lines().find_map(|l| l.split_once('\t').filter(|(_, rest)| rest.starts_with('\t')).map(|(sha, _)| sha.to_string())))
}

/// How `git pull` passes on its own `pull.ff` setting; without it, git merge has another.
fn pull_ff(dir: &str) -> Option<&'static str> {
    git(dir, &["config", "--get", "pull.ff"]).ok()?;
    let off = git(dir, &["config", "--type=bool", "--get", "pull.ff"]).is_ok_and(|v| v == "false");
    // Also for "only": asking for a merge goes before it.
    Some(if off { "--no-ff" } else { "--ff" })
}

/// The setting that tells the branches GitOpen brought from a pull request, with the
/// place they came from. It goes along when the branch is renamed, and away with it.
const PULL_MARK: &str = "gitopenPull";

/// Remember that the current branch is the one of a pull request, as `gh` or `glab` left
/// it. One that `existed` and is called something else there may hold the user's own work,
/// which is not for that branch.
pub fn mark_pull(dir: &str, existed: bool) -> Result<()> {
    let name = git(dir, &["symbolic-ref", "-q", "HEAD"])?;
    let branch = name.strip_prefix("refs/heads/").unwrap_or(&name);
    let own = |key: &str| git(dir, &["config", "--get", &format!("branch.{branch}.{key}")]);
    if let (Ok(remote), Ok(merge)) = (own("remote"), own("merge"))
        && (!existed || !merge.starts_with("refs/heads/") || merge == name)
    {
        git(dir, &["config", &format!("branch.{branch}.{PULL_MARK}"), &format!("{merge} {remote}")])?;
    }
    Ok(())
}

/// The branch of somebody else's that a pull request is made of.
pub struct PullEnd {
    /// A remote, or the address of a repository.
    pub remote: String,
    /// "refs/heads/fix", or one that only the server writes, such as "refs/pull/7/head".
    pub merge: String,
}

impl PullEnd {
    pub fn read_only(&self) -> bool {
        !self.merge.starts_with("refs/heads/")
    }
}

/// Where a branch brought from a pull request is pushed to. None for every other one,
/// and for those whose settings have changed since: git decides about them. It is the
/// only place that answers this, for `push` and for what the interface says.
pub fn pull_end(config: &git2::Config, branch: &str) -> Option<PullEnd> {
    let own = |key: &str| config.get_string(&format!("branch.{branch}.{key}")).ok();
    let (remote, merge) = (own("remote")?, own("merge")?);
    let same = own(PULL_MARK)? == format!("{merge} {remote}") && own("pushRemote").is_none_or(|to| to == remote);
    same.then_some(PullEnd { remote, merge })
}

/// Push the current branch, setting its upstream on the first push.
pub fn push(dir: &str, force: bool) -> Result<String> {
    if let Some(done) = push_pull(dir, force) {
        return done;
    }
    let branch = git(dir, &["symbolic-ref", "--short", "-q", "HEAD"]).map_err(|_| "pushDetached")?;
    let has_upstream = git(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok();
    let mut args = vec!["push", "--progress"];
    if force {
        args.push("--force-with-lease");
    }
    let remote;
    if !has_upstream {
        let own = |key: &str| git(dir, &["config", "--get", &format!("branch.{branch}.{key}")]).is_ok();
        if own(PULL_MARK) && !own("pushRemote") {
            // Its remote was renamed or removed. It must not end up published in another one.
            return Err(Error::new("pushPullLost").with("branch", branch));
        }
        let remotes = git(dir, &["remote"])?;
        remote = if remotes.lines().any(|r| r == "origin") {
            "origin".to_string()
        } else {
            remotes.lines().next().ok_or("noRemotes")?.to_string()
        };
        args.extend(["-u", remote.as_str(), branch.as_str()]);
    }
    progress::git(dir, &args)
}

/// Push the branch of a pull request to where it is. Plain `git push` would refuse, as
/// its name there is another one, or not know where to go. None if it isn't one of those.
fn push_pull(dir: &str, force: bool) -> Option<Result<String>> {
    let name = git(dir, &["symbolic-ref", "-q", "HEAD"]).ok()?;
    let branch = name.strip_prefix("refs/heads/")?;
    let end = pull_end(&git2::Repository::open(dir).ok()?.config().ok()?, branch)?;
    if end.read_only() {
        return Some(Err(Error::new("pushReadOnly").with("branch", branch)));
    }
    let PullEnd { remote, merge } = end;
    let mut args = vec!["push".to_string(), "--progress".into()];
    if force {
        let named = git(dir, &["remote"]).is_ok_and(|all| all.lines().any(|r| r == remote));
        match if named { Ok("--force-with-lease".into()) } else { lease_of(dir, branch, &remote, &merge) } {
            Ok(lease) => args.push(lease),
            Err(e) => return Some(Err(e)),
        }
    }
    args.extend(["--".into(), remote, format!("HEAD:{merge}")]);
    Some(progress::git(dir, &args.iter().map(String::as_str).collect::<Vec<_>>()))
}

/// `--force-with-lease` for a remote without a name, of which git remembers nothing.
/// What is there now has to be something this branch has had, or it would be lost
/// without the user having seen it.
fn lease_of(dir: &str, branch: &str, remote: &str, target: &str) -> Result<String> {
    let there = progress::git(dir, &["ls-remote", "--", remote, target])?;
    let there = there.lines().filter_map(|l| l.split_once('\t')).find(|(_, name)| *name == target).map_or("", |(sha, _)| sha);
    if !there.is_empty() {
        let repo = git2::Repository::open(dir)?;
        let reflog = repo.reflog(&format!("refs/heads/{branch}"))?;
        let seen = |there| reflog.iter().any(|e| e.id_new() == there || commits::descends(&repo, e.id_new(), there).unwrap_or(false));
        if !git2::Oid::from_str(there).is_ok_and(seen) {
            return Err("pushRejected".into());
        }
    }
    Ok(format!("--force-with-lease={target}:{there}"))
}

pub fn add_remote(dir: &str, name: &str, url: &str) -> Result<()> {
    check_ref_name(name)?;
    git(dir, &["remote", "add", name, url]).map(drop)
}

pub fn remove_remote(dir: &str, name: &str) -> Result<()> {
    git(dir, &["remote", "remove", name]).map(drop)
}

// --- Stash -------------------------------------------------------------------

pub fn stash_save(dir: &str, message: Option<&str>, include_untracked: bool) -> Result<()> {
    let mut args = vec!["stash", "push"];
    if include_untracked {
        args.push("--include-untracked");
    }
    if let Some(m) = message.filter(|m| !m.trim().is_empty()) {
        args.extend(["-m", m]);
    }
    let out = lfs::skipping(|| git(dir, &args))?;
    if out.contains("No local changes") {
        return Err("nothingToStash".into());
    }
    Ok(())
}

pub fn stash_action(dir: &str, action: &str, index: usize) -> Result<String> {
    let action = match action {
        "apply" | "pop" | "drop" => action,
        _ => return Err("badAction".into()),
    };
    let stash = format!("stash@{{{index}}}");
    if action != "drop" {
        lfs::can_unstash(dir, &stash)?;
    }
    lfs::moving(dir, || git(dir, &["stash", action, &stash]))
}

// --- New repositories --------------------------------------------------------

pub fn clone(url: &str, dest: &str) -> Result<String> {
    let folder = Path::new(dest);
    let parent = folder.parent().ok_or("badDestination")?;
    std::fs::create_dir_all(parent).map_err(Error::from)?;
    // Made here, not by git, to know for certain whose it is: this fails if it exists.
    let made = std::fs::create_dir(folder).is_ok();
    let empty = made || std::fs::read_dir(folder).is_ok_and(|mut d| d.next().is_none());

    // What is in LFS is downloaded later (`lfs::download`): if it can't be, git would
    // leave the folder without its files.
    let parent = parent.to_string_lossy();
    let cloned = lfs::cloning(&parent, || progress::git(&parent, &["clone", "--progress", "--", url, dest]));
    // Also if git had just finished when it was cancelled.
    if let Err(cancelled) = progress::no_way_back() {
        if empty && !clear(folder, made) {
            return Err(Error::new("cancelledLeftovers").with("path", dest));
        }
        return Err(cancelled);
    }
    if cloned.is_err() && made {
        let _ = std::fs::remove_dir(folder); // Only if empty.
    }
    cloned.map(|_| dest.to_string())
}

/// Delete what a cancelled download left in `folder`, which was empty before, and the
/// folder too if it didn't exist. False if something couldn't be deleted.
pub(crate) fn clear(folder: &Path, whole: bool) -> bool {
    // On Windows, the files of a program that has just ended can still be in use.
    for _ in 0..20 {
        let left = match std::fs::read_dir(folder) {
            Err(e) => return e.kind() == std::io::ErrorKind::NotFound,
            Ok(_) if whole => std::fs::remove_dir_all(folder).is_err(),
            Ok(entries) => entries
                .flatten()
                .filter(|e| if e.file_type().is_ok_and(|t| t.is_dir()) { std::fs::remove_dir_all(e.path()) } else { std::fs::remove_file(e.path()) }.is_err())
                .count()
                > 0,
        };
        if !left {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    false
}

pub fn init(dir: &str) -> Result<()> {
    std::fs::create_dir_all(dir).map_err(Error::from)?;
    git(dir, &["init", "-q"]).map(drop)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::worktree::{file_diff, working_status};

    pub(crate) fn repo(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("gitopen-ops-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let d = dir.to_str().unwrap().to_string();
        git(&d, &["init", "-q", "-b", "main"]).unwrap();
        git(&d, &["config", "user.name", "Ada"]).unwrap();
        git(&d, &["config", "user.email", "ada@example.com"]).unwrap();
        git(&d, &["config", "commit.gpgsign", "false"]).unwrap();
        // Windows runners convert line endings on checkout; the tests compare bytes.
        git(&d, &["config", "core.autocrlf", "false"]).unwrap();
        d
    }

    pub(crate) fn write(dir: &str, file: &str, text: impl AsRef<[u8]>) {
        std::fs::write(std::path::Path::new(dir).join(file), text).unwrap();
    }

    #[test]
    fn says_what_git_says_when_it_stops_reading() {
        let d = repo("stdin");
        // More than fits in a pipe, for a git that ends at once.
        let error = git_stdin(&d, &["hash-object", "--no-such-option"], &vec![b'x'; 1 << 20]).unwrap_err();
        assert!(error.text().contains("no-such-option"), "{error}");
    }

    #[test]
    fn stage_commit_and_unstage() {
        let d = repo("stage");
        write(&d, "a.txt", "one\n");
        let st = working_status(&d).unwrap();
        assert!(st.unborn);
        assert_eq!(st.unstaged[0].status, "untracked");

        stage(&d, &["a.txt".into()]).unwrap();
        unstage(&d, &["a.txt".into()]).unwrap(); // works before the first commit
        stage_all(&d).unwrap();
        assert_eq!(working_status(&d).unwrap().staged[0].status, "added");

        assert!(commit(&d, "  ", false).is_err());
        commit(&d, "First", false).unwrap();
        assert!(working_status(&d).unwrap().staged.is_empty());

        write(&d, "a.txt", "two\n");
        stage_all(&d).unwrap();
        unstage_all(&d).unwrap();
        let st = working_status(&d).unwrap();
        assert!(st.staged.is_empty());
        assert_eq!(st.unstaged[0].status, "modified");

        discard(&d, &["a.txt".into()]).unwrap();
        assert!(working_status(&d).unwrap().unstaged.is_empty());

        commit(&d, "First, amended", true).unwrap();
        assert_eq!(crate::worktree::head_message(&d).unwrap(), "First, amended");
    }

    fn apply_hunk(dir: &str, file: &str, hunk: usize, action: HunkAction) {
        let source = if matches!(action, HunkAction::Unstage) { DiffSource::Staged } else { DiffSource::Unstaged };
        let fingerprint = file_diff(dir, source, file, None, None, DiffOpts::default()).unwrap().hunks[hunk].fingerprint.clone();
        apply_lines(dir, file, &[LinePick { hunk, fingerprint, lines: None }], action, DiffOpts::default()).unwrap();
    }

    #[test]
    fn a_name_with_wildcards_is_only_that_file() {
        let d = repo("literal");
        // Not "*": Windows doesn't allow it in a file name.
        let (odd, other) = ("[ab].txt".to_string(), "a.txt");
        for f in [odd.as_str(), other] {
            write(&d, f, "base\n");
        }
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        for f in [odd.as_str(), other] {
            write(&d, f, "mine\n");
        }
        stage(&d, &[odd.clone()]).unwrap();
        assert_eq!(working_status(&d).unwrap().staged.len(), 1);
        stage_all(&d).unwrap();
        unstage(&d, &[odd.clone()]).unwrap();
        assert_eq!(working_status(&d).unwrap().staged[0].path, other);
        unstage_all(&d).unwrap();
        discard(&d, &[odd.clone()]).unwrap();
        assert_eq!(std::fs::read_to_string(std::path::Path::new(&d).join(other)).unwrap(), "mine\n");

        // Untracked files are deleted for good, so here it matters most.
        for f in ["[xy].log", "x.log"] {
            write(&d, f, "new\n");
        }
        discard(&d, &["[xy].log".into()]).unwrap();
        assert!(std::path::Path::new(&d).join("x.log").exists());
        assert!(!std::path::Path::new(&d).join("[xy].log").exists());
    }

    /// "src/a.txt" moved to "lib", where "b.txt" is edited.
    fn moved(name: &str) -> String {
        let d = repo(name);
        for folder in ["src", "lib"] {
            std::fs::create_dir(std::path::Path::new(&d).join(folder)).unwrap();
        }
        write(&d, "src/a.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
        write(&d, "lib/b.txt", "base\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        move_file(&d, "src/a.txt", "lib/a.txt");
        write(&d, "lib/b.txt", "edited\n");
        d
    }

    fn move_file(d: &str, from: &str, to: &str) {
        let root = std::path::Path::new(d);
        std::fs::rename(root.join(from), root.join(to)).unwrap();
    }

    fn entries(list: &[worktree::StatusEntry]) -> Vec<(&str, &str)> {
        list.iter().map(|e| (e.status, e.path.as_str())).collect()
    }

    #[test]
    fn a_renamed_file_goes_with_its_old_name() {
        for files in [vec!["lib/a.txt".to_string(), "lib/b.txt".to_string()], vec!["lib/a.txt".to_string()]] {
            let d = moved("moved");
            let left = if files.len() == 1 { vec![("modified", "lib/b.txt")] } else { vec![] };
            let all = [("renamed", "lib/a.txt"), ("modified", "lib/b.txt")];

            assert_eq!(entries(&working_status(&d).unwrap().unstaged), all);
            stage(&d, &files).unwrap();
            let status = working_status(&d).unwrap();
            assert_eq!((entries(&status.staged), entries(&status.unstaged)), (all[..files.len()].to_vec(), left.clone()));

            unstage(&d, &files).unwrap();
            let status = working_status(&d).unwrap();
            assert_eq!((entries(&status.staged), entries(&status.unstaged)), (vec![], all.to_vec()));

            discard(&d, &files).unwrap();
            assert_eq!(entries(&working_status(&d).unwrap().unstaged), left);
            let root = std::path::Path::new(&d);
            assert!(std::fs::read_to_string(root.join("src/a.txt")).unwrap().starts_with("one\n") && !root.join("lib/a.txt").exists());
        }
    }

    #[test]
    fn discards_a_file_moved_into_its_own_place() {
        // To the name of the folder it was in.
        let d = moved("moved-up");
        move_file(&d, "lib/a.txt", "a.txt");
        std::fs::remove_dir(std::path::Path::new(&d).join("src")).unwrap();
        move_file(&d, "a.txt", "src");
        assert_eq!(entries(&working_status(&d).unwrap().unstaged)[1], ("renamed", "src"));
        discard(&d, &["src".into()]).unwrap();
        assert_eq!(entries(&working_status(&d).unwrap().unstaged), [("modified", "lib/b.txt")]);

        // Into a folder with its own name, where there is something else.
        move_file(&d, "src/a.txt", "a.tmp");
        std::fs::create_dir(std::path::Path::new(&d).join("src/a.txt")).unwrap();
        move_file(&d, "a.tmp", "src/a.txt/inside");
        write(&d, "src/a.txt/mine", "mine\n");
        let error = discard(&d, &["src/a.txt/inside".into()]).unwrap_err();
        assert_eq!(error, Error::new("fileInTheWay").with("path", "src/a.txt"));
        assert_eq!(entries(&working_status(&d).unwrap().unstaged)[1..], [("renamed", "src/a.txt/inside"), ("untracked", "src/a.txt/mine")]);
        std::fs::remove_file(std::path::Path::new(&d).join("src/a.txt/mine")).unwrap();
        discard(&d, &["src/a.txt/inside".into()]).unwrap();
        assert_eq!(entries(&working_status(&d).unwrap().unstaged), [("modified", "lib/b.txt")]);
    }

    #[test]
    fn discards_a_rename_that_only_changes_case() {
        let d = moved("moved-case");
        // On a Mac and on Windows both names are the same file.
        git(&d, &["config", "core.ignorecase", "false"]).unwrap();
        discard(&d, &["lib/a.txt".into()]).unwrap();
        move_file(&d, "src/a.txt", "src/A.txt");
        assert_eq!(entries(&working_status(&d).unwrap().unstaged)[1], ("renamed", "src/A.txt"));
        discard(&d, &["src/A.txt".into()]).unwrap();
        assert_eq!(entries(&working_status(&d).unwrap().unstaged), [("modified", "lib/b.txt")]);
        assert!(on_disk(&d).iter().any(|(path, _)| path.ends_with("a.txt")));
    }

    /// Every file on disk, also the ignored ones.
    fn on_disk(d: &str) -> Vec<(String, Vec<u8>)> {
        fn walk(folder: &Path, out: &mut Vec<(String, Vec<u8>)>) {
            for entry in std::fs::read_dir(folder).unwrap().flatten().filter(|e| e.file_name() != ".git") {
                let path = entry.path();
                if path.is_dir() { walk(&path, out) } else { out.push((path.to_string_lossy().into_owned(), std::fs::read(&path).unwrap())) }
            }
        }
        let mut out = Vec::new();
        walk(Path::new(d), &mut out);
        out.sort();
        out
    }

    #[test]
    fn discarding_never_takes_away_what_it_does_not_name() {
        let d = repo("discard-in-the-way");
        let root = Path::new(&d);
        for folder in ["a", "top/deep"] {
            std::fs::create_dir_all(root.join(folder)).unwrap();
        }
        for file in ["data", "a/b", "top/deep/gone", "top/edited", "other.txt"] {
            write(&d, file, "committed\n");
        }
        write(&d, ".gitignore", "*.log\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();

        // A folder where "data" was, and files where "a" and "top/deep" were folders.
        std::fs::remove_file(root.join("data")).unwrap();
        std::fs::create_dir_all(root.join("data/inside")).unwrap();
        write(&d, "data/mine.txt", "mine\n");
        for (folder, file) in [("a", "a"), ("top/deep", "top/deep")] {
            std::fs::remove_dir_all(root.join(folder)).unwrap();
            write(&d, file, "mine\n");
        }
        write(&d, "top/edited", "edited\n");
        write(&d, "other.txt", "edited\n");
        let refuses = |files: &[&str], obstacle: &str| {
            let before = on_disk(&d);
            let files: Vec<String> = files.iter().map(|f| f.to_string()).collect();
            assert_eq!(discard(&d, &files).unwrap_err(), Error::new("fileInTheWay").with("path", obstacle), "{files:?}");
            assert_eq!(on_disk(&d), before, "{files:?}");
        };
        // One, several (the rest isn't touched either), and the ones in a folder.
        refuses(&["data"], "data");
        refuses(&["a/b"], "a");
        refuses(&["other.txt", "data"], "data");
        refuses(&["data", "data/not this one.txt"], "data");
        refuses(&["top/deep/gone", "top/edited"], "top/deep");

        // All of them, when git ignores one and so nobody has seen it.
        write(&d, "data/inside/debug.log", "mine\n");
        let all = || working_status(&d).unwrap().unstaged.into_iter().map(|e| e.path).collect::<Vec<_>>();
        refuses(&all().iter().map(String::as_str).collect::<Vec<_>>(), "data");

        // Single lines of the deleted file.
        let hunk = file_diff(&d, DiffSource::Unstaged, "data", None, None, DiffOpts::default()).unwrap().hunks.remove(0);
        let pick = LinePick { hunk: 0, fingerprint: hunk.fingerprint, lines: None };
        let before = on_disk(&d);
        let error = apply_lines(&d, "data", &[pick], HunkAction::Discard, DiffOpts::default()).unwrap_err();
        assert_eq!(error, Error::new("fileInTheWay").with("path", "data"));
        assert_eq!(on_disk(&d), before);

        // When everything in the way is named, it can go.
        std::fs::remove_file(root.join("data/inside/debug.log")).unwrap();
        discard(&d, &all()).unwrap();
        assert!(working_status(&d).unwrap().unstaged.is_empty());
    }

    #[test]
    fn a_folder_with_more_files_than_fit_in_a_command() {
        let d = repo("many");
        let files: Vec<String> = (0..1200).map(|i| format!("a file with quite a long name, number {i}.txt")).collect();
        files.iter().for_each(|f| write(&d, f, "x\n"));
        write(&d, "other.txt", "x\n");
        stage(&d, &[]).unwrap();
        assert!(working_status(&d).unwrap().staged.is_empty());
        stage(&d, &files).unwrap();
        assert_eq!(working_status(&d).unwrap().staged.len(), files.len());
        unstage(&d, &files).unwrap();
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        files.iter().for_each(|f| write(&d, f, "y\n"));
        discard(&d, &files).unwrap();
        assert!(working_status(&d).unwrap().unstaged.is_empty());
    }

    #[test]
    fn stages_a_single_hunk() {
        let d = repo("hunk");
        let base: String = (1..=30).map(|n| format!("line {n}\n")).collect();
        write(&d, "f.txt", &base);
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();

        // Two changes far apart make two hunks.
        write(&d, "f.txt", base.replace("line 2\n", "line 2 changed\n").replace("line 28\n", "line 28 changed\n"));
        let diff = file_diff(&d, DiffSource::Unstaged, "f.txt", None, None, DiffOpts::default()).unwrap();
        assert_eq!(diff.hunks.len(), 2);

        apply_hunk(&d, "f.txt", 1, HunkAction::Stage);
        let staged = file_diff(&d, DiffSource::Staged, "f.txt", None, None, DiffOpts::default()).unwrap();
        assert_eq!(staged.hunks.len(), 1);
        assert!(staged.hunks[0].lines.iter().any(|l| l.text == "line 28 changed"));
        assert_eq!(file_diff(&d, DiffSource::Unstaged, "f.txt", None, None, DiffOpts::default()).unwrap().hunks.len(), 1);

        apply_hunk(&d, "f.txt", 0, HunkAction::Unstage);
        assert!(working_status(&d).unwrap().staged.is_empty());

        apply_hunk(&d, "f.txt", 0, HunkAction::Discard);
        let left = file_diff(&d, DiffSource::Unstaged, "f.txt", None, None, DiffOpts::default()).unwrap();
        assert_eq!(left.hunks.len(), 1);
        assert!(left.hunks[0].lines.iter().any(|l| l.text == "line 28 changed"));
    }

    #[test]
    fn branches_merge_conflict_and_stash() {
        let d = repo("branch");
        write(&d, "f.txt", "base\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();

        create_branch(&d, "feature", None, true).unwrap();
        write(&d, "f.txt", "feature\n");
        stage_all(&d).unwrap();
        commit(&d, "feature change", false).unwrap();

        checkout(&d, "main", false).unwrap();
        write(&d, "f.txt", "main\n");
        stage_all(&d).unwrap();
        commit(&d, "main change", false).unwrap();

        let err = merge(&d, "feature", false).unwrap_err();
        assert_eq!(err, "conflicts");
        let st = working_status(&d).unwrap();
        assert_eq!(st.state, "merge");
        assert_eq!(st.conflicted[0].path, "f.txt");
        assert!(st.prepared_message.unwrap().contains("feature"));

        let view = file_diff(&d, DiffSource::Unstaged, "f.txt", None, None, DiffOpts::default()).unwrap();
        assert!(view.conflict);
        let kinds: String = view.hunks[0].lines.iter().map(|l| l.kind.as_str()).collect();
        assert_eq!(kinds, "=<=>=");

        resolve(&d, "f.txt", "theirs").unwrap();
        sequence(&d, "continue").unwrap();
        let st = working_status(&d).unwrap();
        assert_eq!(st.state, "clean");
        assert_eq!(std::fs::read_to_string(std::path::Path::new(&d).join("f.txt")).unwrap(), "feature\n");

        rename_branch(&d, "feature", "done").unwrap();
        delete_branch(&d, "done", false).unwrap();

        write(&d, "f.txt", "wip\n");
        write(&d, "new.txt", "new\n");
        stash_save(&d, Some("my wip"), true).unwrap();
        assert!(working_status(&d).unwrap().unstaged.is_empty());
        let stashes = crate::worktree::stash_list(&d).unwrap();
        assert!(stashes[0].message.contains("my wip"));
        stash_action(&d, "pop", 0).unwrap();
        assert_eq!(working_status(&d).unwrap().unstaged.len(), 2);
        // Without untracked files, only the tracked change is stashed.
        stash_save(&d, None, false).unwrap();
        assert_eq!(working_status(&d).unwrap().unstaged[0].status, "untracked");
        assert!(stash_save(&d, None, false).is_err());

        create_tag(&d, "v1", "HEAD", Some("first")).unwrap();
        crate::history::blame(&d, "f.txt").unwrap();
        assert!(!crate::history::file_history(&d, "f.txt", 50).unwrap().is_empty());
        delete_tag(&d, "v1").unwrap();
        assert!(create_branch(&d, "-x", None, false).is_err());
    }

    fn read(dir: &str, file: &str) -> String {
        std::fs::read_to_string(std::path::Path::new(dir).join(file)).unwrap()
    }

    /// `main` and `feature` (checked out) both change f.txt, so joining them conflicts.
    fn diverged(name: &str) -> String {
        let d = repo(name);
        let save = |text: &str| {
            write(&d, "f.txt", text);
            stage_all(&d).unwrap();
            commit(&d, text.trim(), false).unwrap();
        };
        save("base\n");
        create_branch(&d, "feature", None, true).unwrap();
        save("feature\n");
        checkout(&d, "main", false).unwrap();
        save("main\n");
        checkout(&d, "feature", false).unwrap();
        d
    }

    /// The interface names the sides after the operation (src/conflict.ts): this
    /// is what each one must hold.
    #[test]
    fn each_side_of_a_conflict_holds_what_its_name_says() {
        type Start = fn(&str) -> Result<String>;
        let cases: [(&str, Start, &str, &str); 4] = [
            // Current branch / the branch merged in.
            ("merge", |d| merge(d, "main", false), "feature\n", "main\n"),
            // Swapped: the branch rebased onto / your commit.
            ("rebase", |d| rebase(d, "main"), "main\n", "feature\n"),
            // Current branch / the commit applied.
            ("cherry-pick", |d| cherry_pick(d, "main"), "feature\n", "main\n"),
            // Current branch / the file without the reverted commit.
            ("revert", |d| revert(d, "main"), "feature\n", "base\n"),
        ];
        for (state, start, ours, theirs) in cases {
            for (side, expected) in [("ours", ours), ("theirs", theirs)] {
                let d = diverged(&format!("sides-{state}-{side}"));
                assert!(start(&d).is_err(), "{state} should conflict");
                let st = working_status(&d).unwrap();
                assert_eq!((st.state, st.conflicted.len(), st.conflicted[0].gone), (state, 1, None));
                resolve(&d, "f.txt", side).unwrap();
                assert_eq!(read(&d, "f.txt"), expected, "{state} {side}");
                assert!(working_status(&d).unwrap().conflicted.is_empty());
            }
        }
    }

    #[test]
    fn resolves_a_file_that_one_side_deleted() {
        // feature changes "[a].txt" and main deletes it; "a.txt" must never be touched.
        let start = |name: &str| {
            let d = repo(name);
            write(&d, "[a].txt", "base\n");
            write(&d, "a.txt", "other\n");
            stage_all(&d).unwrap();
            commit(&d, "base", false).unwrap();
            create_branch(&d, "feature", None, true).unwrap();
            write(&d, "[a].txt", "feature\n");
            stage_all(&d).unwrap();
            commit(&d, "change", false).unwrap();
            checkout(&d, "main", false).unwrap();
            std::fs::remove_file(std::path::Path::new(&d).join("[a].txt")).unwrap();
            stage_all(&d).unwrap();
            commit(&d, "delete", false).unwrap();
            checkout(&d, "feature", false).unwrap();
            d
        };
        for (op, gone, keep, delete) in [("merge", Gone::Theirs, "ours", "theirs"), ("rebase", Gone::Ours, "theirs", "ours")] {
            for side in [keep, delete] {
                let d = start(&format!("gone-{op}-{side}"));
                let stopped = if op == "merge" { merge(&d, "main", false) } else { rebase(&d, "main") };
                assert!(stopped.is_err());
                assert_eq!(working_status(&d).unwrap().conflicted[0].gone, Some(gone));
                assert_eq!(file_diff(&d, DiffSource::Unstaged, "[a].txt", None, None, DiffOpts::default()).unwrap().gone, Some(gone));
                resolve(&d, "[a].txt", side).unwrap();
                assert_eq!(std::path::Path::new(&d).join("[a].txt").exists(), side == keep, "{op} {side}");
                if side == keep {
                    assert_eq!(read(&d, "[a].txt"), "feature\n");
                }
                assert_eq!(read(&d, "a.txt"), "other\n");
                assert!(working_status(&d).unwrap().conflicted.is_empty());
            }
        }
    }

    #[test]
    fn resolves_a_file_renamed_differently_on_each_side() {
        let d = repo("renames");
        write(&d, "old.txt", "one\ntwo\nthree\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        create_branch(&d, "feature", None, false).unwrap();
        git(&d, &["mv", "old.txt", "main.txt"]).unwrap();
        commit(&d, "main name", false).unwrap();
        checkout(&d, "feature", false).unwrap();
        git(&d, &["mv", "old.txt", "feature.txt"]).unwrap();
        commit(&d, "feature name", false).unwrap();
        assert!(merge(&d, "main", false).is_err());

        let st = working_status(&d).unwrap();
        let old = st.conflicted.iter().find(|e| e.path == "old.txt").unwrap();
        assert_eq!(old.gone, Some(Gone::Both));
        assert!(file_diff(&d, DiffSource::Unstaged, "old.txt", None, None, DiffOpts::default()).unwrap().conflict);
        for e in &st.conflicted {
            resolve(&d, &e.path, "ours").unwrap();
        }
        assert!(working_status(&d).unwrap().conflicted.is_empty());
        let exists = |f: &str| std::path::Path::new(&d).join(f).exists();
        assert!(exists("feature.txt") && !exists("main.txt") && !exists("old.txt"));
    }

    #[test]
    fn interactive_rebase_rewords_squashes_and_drops() {
        let d = repo("rebase");
        for n in 1..=4 {
            write(&d, &format!("{n}.txt"), "x\n");
            stage_all(&d).unwrap();
            commit(&d, &format!("c{n}"), false).unwrap();
        }
        // Local changes don't block the rebase and survive it.
        write(&d, "1.txt", "dirty\n");
        let base = git(&d, &["rev-parse", "HEAD~3"]).unwrap();
        let commits = crate::history::rebase_commits(&d, &base).unwrap();
        let names: Vec<_> = commits.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(names, ["c2", "c3", "c4"]);

        let step = |i: usize, action: &str, message: Option<&str>| RebaseStep {
            sha: commits[i].id.clone(),
            action: action.into(),
            message: message.map(str::to_string),
        };
        // c4 first and reworded, then c2 with c3 folded in; nothing is dropped... then drop test below.
        interactive_rebase(&d, &base, &[step(2, "reword", Some("fourth, 'quoted'")), step(0, "pick", None), step(1, "fixup", None)]).unwrap();
        let log = git(&d, &["log", "--format=%s", &format!("{base}..HEAD")]).unwrap();
        assert_eq!(log.lines().collect::<Vec<_>>(), ["c2", "fourth, 'quoted'"]);
        assert!(std::path::Path::new(&d).join("3.txt").exists());
        assert_eq!(std::fs::read_to_string(std::path::Path::new(&d).join("1.txt")).unwrap(), "dirty\n");
        discard(&d, &["1.txt".into()]).unwrap();

        let base2 = git(&d, &["rev-parse", "HEAD~1"]).unwrap();
        let last = crate::history::rebase_commits(&d, &base2).unwrap();
        assert!(interactive_rebase(&d, &base2, &[RebaseStep { sha: last[0].id.clone(), action: "drop".into(), message: None }]).is_err());

        let id = crate::history::identity(&d).unwrap();
        assert_eq!(id.name.as_deref(), Some("Ada"));
        assert!(id.local);
        set_identity(&d, "Grace", "grace@example.com", false).unwrap();
        assert_eq!(crate::history::identity(&d).unwrap().email.as_deref(), Some("grace@example.com"));
    }

    /// `pull` does by parts what `git pull` does at once: same commits, same files,
    /// same reflog and same errors.
    #[test]
    fn pulls_exactly_like_git() {
        let base = std::env::temp_dir().join(format!("gitopen-ops-pull-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let source = repo("pull-source");
        let save = |d: &str, file: &str, text: &str| {
            write(d, file, text);
            stage_all(d).unwrap();
            commit(d, &format!("{file} {}", text.trim()), false).unwrap();
        };
        save(&source, "a.txt", "one\n");
        save(&source, "b.txt", "one\n");
        save(&source, "b.txt", "two\n");

        type Change = fn(&str, &dyn Fn(&str, &str, &str));
        let news: Change = |d, save| save(d, "a.txt", "two\n");
        let rewritten: Change = |d, save| {
            git(d, &["reset", "-q", "--hard", "HEAD~1"]).unwrap();
            save(d, "c.txt", "new\n");
        };
        let gone: Change = |d, _| drop(git(d, &["branch", "-m", "main", "renamed"]).unwrap());
        let nothing: Change = |_, _| {};
        let ahead: Change = |d, save| save(d, "mine.txt", "mine\n");
        let clash: Change = |d, save| save(d, "a.txt", "mine\n");
        let dirty: Change = |d, _| write(d, "b.txt", "dirty\n");
        let merging: Change = |d, save| {
            git(d, &["switch", "-q", "-c", "side"]).unwrap();
            save(d, "b.txt", "side\n");
            git(d, &["switch", "-q", "main"]).unwrap();
            save(d, "b.txt", "main\n");
            git(d, &["merge", "side"]).unwrap_err();
        };
        // The fetch itself moves the current branch, without its files.
        let into_itself: Change = |d, _| drop(git(d, &["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"]).unwrap());
        let cases: [(&str, &str, Change, Change, &[&str]); 15] = [
            ("behind", "ff merge rebase", news, nothing, &[]),
            ("behind-dirty", "ff rebase", news, dirty, &[]),
            ("behind-no-ff", "merge rebase", news, nothing, &["pull.ff=false"]),
            ("behind-merge-no-ff", "ff merge", news, nothing, &["merge.ff=false"]),
            ("behind-pull-over-merge", "merge", news, nothing, &["merge.ff=false", "pull.ff=true"]),
            ("ahead", "ff merge rebase", nothing, ahead, &[]),
            ("diverged", "ff merge rebase", news, ahead, &[]),
            ("diverged-only", "merge rebase", news, ahead, &["pull.ff=only"]),
            ("diverged-rebase", "ff merge", news, ahead, &["pull.rebase=true"]),
            ("conflict", "merge rebase", news, clash, &[]),
            ("rewritten", "merge rebase", rewritten, ahead, &[]),
            ("recurse", "merge", news, ahead, &["submodule.recurse=true"]),
            ("merging", "merge", news, merging, &[]),
            ("gone", "ff", gone, nothing, &[]),
            ("into-itself", "ff merge rebase", news, into_itself, &[]),
        ];
        for (name, modes, theirs, ours, config) in cases {
            for mode in modes.split(' ') {
                let flag = match mode {
                    "ff" => "--ff-only",
                    "merge" => "--no-rebase",
                    _ => "--rebase",
                };
                let dir = base.join(format!("{name}-{mode}"));
                std::fs::create_dir_all(&dir).unwrap();
                let clone = |from: &str, n: &str, config: &[&str]| {
                    let d = dir.join(n).to_str().unwrap().to_string();
                    let mut args = vec!["clone", "-q", "--no-local"];
                    for c in ["user.name=Ada", "user.email=ada@example.com", "commit.gpgsign=false", "core.autocrlf=false"].iter().chain(config) {
                        args.extend(["-c", c]);
                    }
                    args.extend([from, &d]);
                    git(&source, &args).unwrap();
                    d
                };
                let remote = clone(".", "remote", &[]);
                let pulled = ["mine", "git"].map(|n| clone(&remote, n, config));
                theirs(&remote, &save);
                for d in &pulled {
                    ours(d, &save);
                }
                let [mine, by_git] = pulled;
                let out = [pull(&mine, mode).map(|_| String::new()), git(&by_git, &["pull", flag, "--autostash"])];
                assert_eq!(out[0].is_ok(), out[1].is_ok(), "{name} {mode}: {out:?}");
                if let [Err(a), Err(b)] = &out
                    && name != "gone"
                {
                    assert_eq!(a.code, b.code, "{name} {mode}");
                }
                if name == "gone" {
                    assert_eq!(*out[0].as_ref().unwrap_err(), Error::new("upstreamGone").with("branch", "main"));
                }
                let state = |d: &str| {
                    let st = working_status(d).unwrap();
                    // Not the SHAs: they include the time.
                    let history = git(d, &["log", "--graph", "--format=%s|%T", "HEAD"]).unwrap();
                    let reflog = git(d, &["reflog", "--format=%gs"]).unwrap();
                    let reflog: Vec<String> = reflog.lines().map(|l| l.split_whitespace().filter(|w| w.len() != 40).collect::<Vec<_>>().join(" ")).collect();
                    // The marker of a conflict has one too.
                    let a = read(d, "a.txt").lines().map(|l| if l.starts_with(">>>>>>> ") { ">>>>>>>" } else { l }).collect::<Vec<_>>().join("\n");
                    (st.state, st.conflicted.len(), st.staged.len(), st.unstaged.len(), history, reflog, a, read(d, "b.txt"))
                };
                assert_eq!(state(&mine), state(&by_git), "{name} {mode}");
            }
        }
    }

    /// A clone of `source`, and a script to run in it every time it asks for changes.
    pub(crate) fn busy_clone(source: &str, name: &str, script: &str) -> String {
        let d = std::env::temp_dir().join(format!("gitopen-ops-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let d = d.to_str().unwrap().replace('\\', "/");
        git(source, &["clone", "-q", "--no-local", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ".", &d]).unwrap();
        write(&d, ".git/meanwhile.sh", format!("(cd '{d}' && {{ {script}; }}) >&2\nexec git upload-pack \"$@\"\n"));
        git(&d, &["config", "remote.origin.uploadpack", &format!("sh '{d}/.git/meanwhile.sh'")]).unwrap();
        d
    }

    #[test]
    fn knows_which_refspecs_write_local_branches() {
        for yes in ["+refs/heads/*:refs/heads/*", "+refs/*:refs/*", "refs/heads/main:refs/heads/main", "main:main", "refs/pull/*:refs/h*"] {
            assert!(writes_local_branches(yes), "{yes}");
        }
        for no in ["+refs/heads/*:refs/remotes/origin/*", "refs/tags/*:refs/tags/*", "refs/heads/main", "refs/heads/main:", "^refs/heads/old", "refs/pull/*:refs/pull/*"] {
            assert!(!writes_local_branches(no), "{no}");
        }
    }

    #[test]
    fn a_fetch_never_moves_the_current_branch() {
        let source = repo("fetch-source");
        write(&source, "a.txt", "one\n");
        stage_all(&source).unwrap();
        commit(&source, "one", false).unwrap();
        let d = busy_clone(&source, "fetch-into-itself", "true");
        write(&source, "a.txt", "two\n");
        stage_all(&source).unwrap();
        commit(&source, "two", false).unwrap();
        git(&d, &["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"]).unwrap();
        let head = git(&d, &["rev-parse", "HEAD"]).unwrap();
        let refused = |remotes: &str| {
            let error = fetch(&d).unwrap_err();
            assert!(error.text().contains("refusing to fetch into branch"), "{remotes}: {error}");
            assert!(git(&d, &["fetch", "--all", "--prune", "--tags"]).unwrap_err().text().contains("refusing to fetch into branch"));
            assert_eq!(git(&d, &["rev-parse", "HEAD"]).unwrap(), head);
            assert!(working_status(&d).unwrap().staged.is_empty());
        };
        refused("one");
        add_remote(&d, "other", &source).unwrap();
        refused("two");
    }

    /// Someone commits, or changes branch, in a terminal while a pull downloads.
    #[test]
    fn a_pull_stops_if_the_branch_moved_meanwhile() {
        let source = repo("moved-source");
        write(&source, "a.txt", "one\n");
        stage_all(&source).unwrap();
        commit(&source, "one", false).unwrap();
        let clones = [("moved-commit", "git commit -q --allow-empty -m mine"), ("moved-branch", "git switch -q -c other")].map(|(name, script)| busy_clone(&source, name, script));
        write(&source, "a.txt", "two\n");
        stage_all(&source).unwrap();
        commit(&source, "two", false).unwrap();
        for d in clones {
            assert_eq!(pull(&d, "merge").unwrap_err(), "pullMoved", "{d}");
            assert_eq!(read(&d, "a.txt"), "one\n");
            assert!(git(&d, &["log", "--format=%s", "HEAD"]).unwrap().lines().all(|l| l != "two"));
        }
    }

    fn save(d: &str, file: &str, text: &str) -> String {
        write(d, file, text);
        stage_all(d).unwrap();
        commit(d, text.trim(), false).unwrap()
    }

    /// A repository with `origin`, and another one, "fork", that isn't one of its remotes.
    fn with_fork(name: &str) -> (String, String, String) {
        let d = repo(name);
        save(&d, "f.txt", "base\n");
        let bare = |which: &str| {
            let to = format!("{d}-{which}");
            let _ = std::fs::remove_dir_all(&to);
            git(&d, &["clone", "-q", "--bare", ".", &to]).unwrap();
            to
        };
        let (origin, fork) = (bare("origin"), bare("fork"));
        git(&d, &["remote", "add", "origin", &origin]).unwrap();
        git(&fork, &["branch", "fix"]).unwrap();
        (d, origin, fork)
    }

    fn refs(dir: &str) -> String {
        git(dir, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]).unwrap().replace('\n', " ")
    }

    fn at(dir: &str, name: &str) -> String {
        git(dir, &["rev-parse", name]).unwrap()
    }

    /// As `gh pr checkout` leaves it.
    fn link(d: &str, branch: &str, remote: &str, merge: &str) {
        create_branch(d, branch, None, true).unwrap();
        for (key, value) in [("remote", remote), ("pushRemote", remote), ("merge", merge)] {
            git(d, &["config", &format!("branch.{branch}.{key}"), value]).unwrap();
        }
        mark_pull(d, false).unwrap();
    }

    /// "feature" was started on "develop", which is now the branch of a pull request.
    #[test]
    fn never_takes_a_branch_of_the_user_for_the_one_of_a_pull_request() {
        let (d, _, _) = with_fork("mark-existed");
        let marked = |branch: &str, merge: &str, existed: bool| {
            create_branch(&d, branch, None, true).unwrap();
            git(&d, &["config", &format!("branch.{branch}.remote"), "origin"]).unwrap();
            git(&d, &["config", &format!("branch.{branch}.merge"), merge]).unwrap();
            mark_pull(&d, existed).unwrap();
            git(&d, &["config", &format!("branch.{branch}.{PULL_MARK}")]).is_ok()
        };
        assert!(!marked("feature", "refs/heads/develop", true));
        assert!(marked("develop", "refs/heads/develop", true));
        assert!(marked("pr-7/fix", "refs/heads/fix", false));
        assert!(marked("theirs", "refs/pull/7/head", true));
    }

    #[test]
    fn a_pull_request_without_its_remote_is_not_published_in_another() {
        let (d, origin, fork) = with_fork("push-lost");
        add_remote(&d, "grace", &fork).unwrap();
        let there = || [&origin, &fork].map(|r| git(r, &["for-each-ref"]).unwrap());
        let before = there();
        for (branch, remote, merge, change) in [
            ("pr-7/fix", "grace", "refs/heads/fix", vec!["remote", "remove", "grace"]),
            ("pr-8/fix", "origin", "refs/pull/8/head", vec!["remote", "rename", "origin", "main-one"]),
        ] {
            create_branch(&d, branch, None, true).unwrap();
            git(&d, &["config", &format!("branch.{branch}.remote"), remote]).unwrap();
            git(&d, &["config", &format!("branch.{branch}.merge"), merge]).unwrap();
            mark_pull(&d, false).unwrap();
            git(&d, &change).unwrap();
            for force in [false, true] {
                assert_eq!(push(&d, force).unwrap_err().code, "pushPullLost", "{branch}");
            }
        }
        assert_eq!(there(), before);
    }

    #[test]
    fn pushes_the_branch_of_a_fork_to_the_fork() {
        let (d, origin, fork) = with_fork("push-fork");
        link(&d, "pr-7/fix", &fork, "refs/heads/fix");
        let info = crate::git::repo_info(&d).unwrap();
        let branch = info.local_branches.iter().find(|b| b.is_head).unwrap();
        assert_eq!((branch.upstream.as_deref(), branch.link.as_ref().map(|l| (l.remote.as_str(), l.branch.as_str(), l.read_only))), (None, Some((fork.as_str(), "fix", false))));

        let first = save(&d, "f.txt", "one\n");
        push(&d, false).unwrap();
        assert_eq!((at(&fork, "fix"), refs(&fork), refs(&origin)), (first, "fix main".into(), "main".into()));
        assert_eq!(git(&d, &["config", "branch.pr-7/fix.remote"]).unwrap(), fork);

        // Rewritten here: only over what this branch had.
        commit(&d, "one, better", true).unwrap();
        assert_eq!(push(&d, false).unwrap_err(), "pushRejected");
        push(&d, true).unwrap();
        assert_eq!(at(&fork, "fix"), at(&d, "HEAD"));
        let other = repo("push-fork-other");
        git(&other, &["pull", "-q", &fork, "fix"]).unwrap();
        let theirs = save(&other, "g.txt", "theirs\n");
        git(&other, &["push", "-q", &fork, "HEAD:fix"]).unwrap();
        assert_eq!(push(&d, true).unwrap_err(), "pushRejected");
        assert_eq!(at(&fork, "fix"), theirs);

        pull(&d, "ff").unwrap();
        assert_eq!(at(&d, "HEAD"), theirs);
    }

    #[test]
    fn the_first_push_is_of_the_branch_and_not_of_a_tag() {
        let (d, origin, _) = with_fork("push-first");
        git(&d, &["tag", "fix"]).unwrap();
        create_branch(&d, "fix", None, true).unwrap();
        let sha = save(&d, "f.txt", "one\n");
        push(&d, false).unwrap();
        assert_eq!(at(&origin, "refs/heads/fix"), sha);
        assert_eq!(git(&d, &["rev-parse", "--abbrev-ref", "@{u}"]).unwrap(), "origin/fix");
    }

    #[test]
    fn a_local_branch_does_not_stand_for_a_remote_one() {
        let (d, _, fork) = with_fork("shadow");
        git(&d, &["remote", "add", "alice", &fork]).unwrap();
        let other = repo("shadow-other");
        git(&other, &["pull", "-q", &fork, "fix"]).unwrap();
        let theirs = save(&other, "g.txt", "theirs\n");
        git(&other, &["push", "-q", &fork, "HEAD:fix"]).unwrap();
        fetch(&d).unwrap();
        create_branch(&d, "alice/fix", None, false).unwrap();

        let name = short_name(&d, "refs/remotes/alice/fix");
        assert_eq!((name.as_str(), short_name(&d, "refs/heads/main").as_str(), short_name(&d, "v1").as_str()), ("remotes/alice/fix", "main", "v1"));
        merge(&d, &name, false).unwrap();
        assert_eq!(at(&d, "HEAD"), theirs);

        checkout(&d, "alice/fix", true).unwrap();
        assert_eq!((git(&d, &["branch", "--show-current"]).unwrap().as_str(), at(&d, "HEAD")), ("fix", theirs));
    }

    /// `push` as it was in 0.11.0, to compare with it.
    fn push_before(dir: &str, force: bool) -> Result<String> {
        let branch = git(dir, &["symbolic-ref", "--short", "-q", "HEAD"]).map_err(|_| "pushDetached")?;
        let has_upstream = git(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok();
        let mut args = vec!["push", "--progress"];
        if force {
            args.push("--force-with-lease");
        }
        let remote;
        if !has_upstream {
            let remotes = git(dir, &["remote"])?;
            remote = if remotes.lines().any(|r| r == "origin") {
                "origin".to_string()
            } else {
                remotes.lines().next().ok_or("noRemotes")?.to_string()
            };
            args.extend(["-u", remote.as_str(), branch.as_str()]);
        }
        progress::git(dir, &args)
    }

    fn copy(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap().flatten() {
            let to = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() { copy(&entry.path(), &to) } else { std::fs::copy(entry.path(), to).map(drop).unwrap() }
        }
    }

    const SERVERS: [&str; 3] = ["origin", "me", "fork"];

    /// `origin` and `me` are remotes of "here", and "fork" isn't. All have the same branches.
    fn servers() -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!("gitopen-push-table-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let seed = repo("push-table-seed");
        save(&seed, "f.txt", "base\n");
        save(&seed, "f.txt", "more\n");
        for branch in ["fix", "old"] {
            git(&seed, &["branch", branch]).unwrap();
        }
        std::fs::create_dir_all(&base).unwrap();
        let at = |name: &str| base.join(name).to_str().unwrap().to_string();
        SERVERS.iter().for_each(|s| drop(git(&seed, &["clone", "-q", "--bare", ".", &at(s)]).unwrap()));
        git(&seed, &["clone", "-q", &at("origin"), &at("here")]).unwrap();
        let here = at("here");
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false"), ("remote.origin.url", "../origin")] {
            git(&here, &["config", key, value]).unwrap();
        }
        git(&here, &["remote", "add", "me", "../me"]).unwrap();
        fetch(&here).unwrap();
        base
    }

    fn all_refs(base: &Path) -> std::collections::BTreeMap<String, String> {
        let of = |server: &&str| {
            let refs = git(base.join(server).to_str().unwrap(), &["for-each-ref", "--format=%(refname) %(objectname)"]).unwrap();
            refs.lines().filter_map(|l| l.split_once(' ')).map(|(name, sha)| (format!("{server}:{}", name.trim_start_matches("refs/heads/")), sha.to_string())).collect::<Vec<_>>()
        };
        SERVERS.iter().flat_map(of).collect()
    }

    #[test]
    fn changes_only_what_it_should_on_each_server() {
        const NEW: &str = "switch -q -c feature";
        const SAME: &str = "switch -q --track origin/fix";
        const OTHER: &str = "switch -q -c feature --track origin/main";
        const GONE: &str = "switch -q -c feature --track origin/old; push -q origin --delete old";
        const FORK: &str = "switch -q -c pr-7/fix; config branch.pr-7/fix.remote ../fork; config branch.pr-7/fix.merge refs/heads/fix";
        const OWN: &str = "switch -q -c mine --track origin/fix";
        const MARK: &str = "MARK";
        // What is done first, the only ref that changes ("" for none), and whether it is a pull request's.
        let table: &[(&[&str], &str, bool)] = &[
            (&[NEW], "origin:feature", false),
            (&[SAME], "origin:fix", false),
            (&[OTHER], "", false),
            (&[GONE], "origin:feature", false),
            (&[NEW, "config remote.pushDefault me"], "origin:feature", false),
            (&[SAME, "config remote.pushDefault me"], "me:fix", false),
            (&[OTHER, "config remote.pushDefault me"], "me:feature", false),
            (&[NEW, "config branch.feature.pushRemote me"], "origin:feature", false),
            (&[SAME, "config branch.fix.pushRemote me"], "me:fix", false),
            (&[NEW, "config push.default simple"], "origin:feature", false),
            (&[SAME, "config push.default simple"], "origin:fix", false),
            (&[OTHER, "config push.default simple"], "", false),
            (&[SAME, "config push.default current"], "origin:fix", false),
            (&[OTHER, "config push.default current"], "origin:feature", false),
            (&[SAME, "config push.default upstream"], "origin:fix", false),
            // Chosen by the user.
            (&[OTHER, "config push.default upstream"], "origin:main", false),
            (&[SAME, "config push.default matching"], "origin:fix", false),
            (&[OTHER, "config push.default matching"], "", false),
            (&[NEW, "config push.default nothing"], "origin:feature", false),
            (&[SAME, "config push.default nothing"], "", false),
            (&[OTHER, "config push.default nothing"], "", false),
            // Brought from a terminal, or no longer what it was: not GitOpen's to decide.
            (&[FORK], "origin:pr-7/fix", false),
            (&[OWN], "", false),
            (&[OWN, MARK, "branch -q --set-upstream-to origin/main"], "", false),
            (&[FORK, MARK, "config branch.pr-7/fix.pushRemote origin"], "origin:pr-7/fix", false),
            // Pull requests.
            (&[FORK, MARK], "fork:fix", true),
            (&[FORK, "config branch.pr-7/fix.pushRemote ../fork", MARK], "fork:fix", true),
            (&[FORK, MARK, "config remote.pushDefault origin"], "fork:fix", true),
            (&[FORK, MARK, "config push.default current"], "fork:fix", true),
            (&[FORK, MARK, "branch -m renamed"], "fork:fix", true),
            (&[OWN, MARK], "origin:fix", true),
            (&[OWN, MARK, "config remote.pushDefault me"], "origin:fix", true),
            (&[SAME, MARK], "origin:fix", true),
            (&["switch -q -c pr-7/fix; config branch.pr-7/fix.remote origin; config branch.pr-7/fix.merge refs/pull/7/head", MARK], "", true),
        ];
        let template = servers();
        for (steps, expected, of_pull) in table {
            for force in [false, true] {
                let run = |push: fn(&str, bool) -> Result<String>| {
                    let base = template.with_extension("case");
                    let _ = std::fs::remove_dir_all(&base);
                    copy(&template, &base);
                    let here = base.join("here").to_str().unwrap().to_string();
                    for step in steps.iter().flat_map(|s| s.split("; ")) {
                        if step == MARK { mark_pull(&here, false).unwrap() } else { drop(git(&here, &step.split(' ').collect::<Vec<_>>()).unwrap()) }
                    }
                    // Rewritten, so that it needs the force, or one more.
                    write(&here, "f.txt", "new\n");
                    stage_all(&here).unwrap();
                    commit(&here, "new", force).unwrap();
                    let before = all_refs(&base);
                    let done = push(&here, force);
                    let after = all_refs(&base);
                    let names: std::collections::BTreeSet<&String> = before.keys().chain(after.keys()).collect();
                    let changed: Vec<String> = names.into_iter().filter(|n| before.get(*n) != after.get(*n)).cloned().collect();
                    assert!(changed.iter().all(|n| after.get(n) == Some(&at(&here, "HEAD"))), "{steps:?} {changed:?}");
                    let end = crate::git::repo_info(&here).unwrap().local_branches.into_iter().find(|b| b.is_head).unwrap();
                    (changed, done.map_err(|e| e.code), end.link.map(|l| (l.remote, l.branch, l.read_only)))
                };
                let (changed, done, link) = run(push);
                let expected: Vec<&str> = expected.split(' ').filter(|e| !e.is_empty()).collect();
                assert_eq!(changed, expected, "{steps:?}, force: {force}, {done:?}");
                if !of_pull {
                    let (changed, before, _) = run(push_before);
                    assert_eq!((changed, before.is_ok()), (expected.iter().map(|e| e.to_string()).collect(), done.is_ok()), "{steps:?} in 0.11.0, force: {force}");
                }
                // What the interface says is where it went.
                match link {
                    Some((_, _, true)) => assert_eq!(done, Err("pushReadOnly")),
                    Some((remote, branch, _)) => assert_eq!(expected, [format!("{}:{branch}", remote.trim_start_matches("../"))]),
                    None => assert!(expected.iter().all(|e| !e.starts_with("fork")), "{steps:?}"),
                }
            }
        }
    }

    #[test]
    fn a_new_branch_only_follows_the_remote_one_of_its_name() {
        let (d, origin, _) = with_fork("no-track");
        fetch(&d).unwrap();
        for (name, start, switch) in [("feature", "refs/remotes/origin/main", true), ("other", "origin/main", false)] {
            create_branch(&d, name, Some(start), switch).unwrap();
            assert!(git(&d, &["config", &format!("branch.{name}.merge")]).is_err(), "{name}");
        }
        let main = at(&origin, "main");
        save(&d, "f.txt", "new\n");
        push(&d, false).unwrap();
        assert_eq!((refs(&origin), at(&origin, "main")), ("feature main".into(), main));
        git(&d, &["branch", "-m", "main", "mine"]).unwrap();
        create_branch(&d, "main", Some("refs/remotes/origin/main"), false).unwrap();
        assert_eq!(git(&d, &["config", "branch.main.merge"]).unwrap(), "refs/heads/main");
    }
}
