//! Pull requests, through the user's own `gh` (GitHub) or `glab` (GitLab).
//!
//! They are run like git is: with the `PATH` of the terminal and never waiting for
//! an answer. They keep the session, so GitOpen never sees a token. Only their JSON
//! is read; their messages for people are used to tell errors apart, and shown as they are.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::{Error, Result};
use crate::lfs;
use crate::ops::{self, head_name};
use crate::progress;

const READ_LIMIT: Duration = Duration::from_secs(30);
const WRITE_LIMIT: Duration = Duration::from_secs(60);
/// A checkout may download commits, if they couldn't be brought before.
const CHECKOUT_LIMIT: Duration = Duration::from_secs(600);
/// How many open pull requests to ask for.
const MOST: usize = 100;

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Service {
    Github,
    Gitlab,
    Bitbucket,
    Codeberg,
}

/// Where the pull requests are. The interface works it out from the remotes and Settings.
#[derive(Deserialize, Clone)]
pub struct Forge {
    pub service: Service,
    pub host: String,
    /// "owner/name"; GitLab also has groups inside groups.
    pub repo: String,
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum CheckState {
    Pending,
    Passing,
    Failing,
    /// It doesn't count: skipped, or allowed to fail.
    Skipped,
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Approved,
    /// Someone asked for changes.
    Changes,
    Commented,
    /// Somebody's review is still missing.
    Requested,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub author: String,
    pub url: String,
    pub branch: String,
    pub target: String,
    /// The repository that has the branch, or None if it is gone.
    pub head_repo: Option<String>,
    pub head_sha: String,
    /// The branch is in another repository.
    pub fork: bool,
    pub draft: bool,
    /// "approved", "changes" or "requested"; None if nobody has to say anything.
    pub review: Option<Verdict>,
    /// All the checks together. None if there are none.
    pub checks: Option<CheckState>,
    /// When it last changed, as the service writes it (ISO 8601).
    pub updated_at: String,
    /// The user's own. Only known in the list.
    pub mine: bool,
    /// Waiting for the user's review. Only known in the list.
    pub for_me: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PullList {
    pub pulls: Vec<PullRequest>,
    /// There are more open ones than these.
    pub truncated: bool,
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Review {
    pub author: String,
    pub state: Verdict,
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Check {
    pub name: String,
    pub state: CheckState,
    pub url: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    Merge,
    Squash,
    Rebase,
    /// GitLab: move the target branch forward, without a merge commit.
    Ff,
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum PullState {
    Open,
    Merged,
    Closed,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PullDetail {
    #[serde(flatten)]
    pub pull: PullRequest,
    pub state: PullState,
    /// Markdown written by whoever opened it: never to be trusted as HTML.
    pub body: String,
    pub reviews: Vec<Review>,
    pub check_list: Vec<Check>,
    /// None while the service is still working it out.
    pub conflicts: Option<bool>,
    /// The rules of the target branch don't allow it yet.
    pub blocked: bool,
    /// The user may merge in this repository.
    pub can_merge: bool,
    /// The ways of merging that the repository allows, the usual one first.
    pub methods: Vec<Method>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewPull {
    pub title: String,
    pub body: String,
    /// The repository that has the branch: the same one, or a fork of it.
    pub from: String,
    pub branch: String,
    pub target: String,
    pub draft: bool,
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Created {
    pub number: u64,
    pub url: String,
}

// --- Running gh and glab -----------------------------------------------------

pub struct Cli {
    forge: Forge,
    path: OsString,
    read_limit: Duration,
}

impl Cli {
    pub fn new(forge: Forge) -> Result<Self> {
        let path = crate::env::path().cloned().or_else(|| std::env::var_os("PATH")).unwrap_or_default();
        Self::with_path(forge, path)
    }

    fn with_path(forge: Forge, path: OsString) -> Result<Self> {
        if !matches!(forge.service, Service::Github | Service::Gitlab) {
            return Err("forgeUnsupported".into());
        }
        // They come from the address of a remote, and end up in arguments and addresses.
        let host_ok = forge.host.starts_with(|c: char| c.is_ascii_alphanumeric()) && forge.host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c));
        if !host_ok || !is_repo(&forge.repo, forge.service) {
            return Err("forgeUnsupported".into());
        }
        Ok(Self { forge, path, read_limit: READ_LIMIT })
    }

    fn program(&self) -> &'static str {
        if self.forge.service == Service::Github { "gh" } else { "glab" }
    }

    /// The program's full path. Looked up here, and only in absolute folders, so one
    /// that came inside a repository is never run.
    fn find(&self) -> Result<PathBuf> {
        let name = format!("{}{}", self.program(), std::env::consts::EXE_SUFFIX);
        std::env::split_paths(&self.path)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(&name))
            .find(|file| is_executable(file))
            .ok_or_else(|| Error::new("forgeNotInstalled").with("tool", self.program()))
    }

    fn command(&self, args: &[&str]) -> Result<Command> {
        let mut cmd = Command::new(self.find()?);
        cmd.args(args).env("PATH", &self.path);
        // Never wait for an answer nobody can give: fail with a message instead.
        for (name, value) in [("GH_PROMPT_DISABLED", "1"), ("GLAB_NO_PROMPT", "true"), ("NO_PROMPT", "true"), ("GIT_TERMINAL_PROMPT", "0")] {
            cmd.env(name, value);
        }
        for (name, value) in [("GH_NO_UPDATE_NOTIFIER", "1"), ("GLAB_CHECK_UPDATE", "false"), ("NO_COLOR", "1"), ("LANGUAGE", "C"), ("LC_MESSAGES", "C")] {
            cmd.env(name, value);
        }
        // Logs of the requests would end up in the error messages.
        for name in ["GH_DEBUG", "DEBUG", "GLAB_DEBUG", "GLAB_DEBUG_HTTP", "GH_FORCE_TTY", "CLICOLOR_FORCE", "GH_REPO", "GITLAB_REPO", "LC_ALL"] {
            cmd.env_remove(name);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Its own group, so whatever it starts can be stopped with it.
            cmd.process_group(0);
        }
        hide_window(&mut cmd);
        lfs::prepare(&mut cmd);
        Ok(cmd)
    }

    fn run(&self, cmd: Command, input: Option<&str>, limit: Duration) -> Result<String> {
        let out = output(cmd, input, limit)?;
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).trim().to_string();
        if out.status.success() {
            return Ok(text(&out.stdout));
        }
        let (stdout, stderr) = (text(&out.stdout), text(&out.stderr));
        Err(self.explain(out.status.code(), if stderr.is_empty() { &stdout } else { &stderr }))
    }

    fn read<T: DeserializeOwned>(&self, args: &[&str]) -> Result<T> {
        parse(&self.run(self.command(args)?, None, self.read_limit)?)
    }

    /// A request to the service that changes something. Its data goes through the
    /// standard input: a description can be longer than a command.
    fn write<T: DeserializeOwned>(&self, method: &str, route: &str, body: &Value) -> Result<T> {
        let cmd = self.command(&["api", "--hostname", &self.forge.host, "--method", method, "-H", "Content-Type: application/json", route, "--input", "-"])?;
        parse(&self.run(cmd, Some(&body.to_string()), WRITE_LIMIT)?)
    }

    /// A GET to the service's REST API.
    fn get<T: DeserializeOwned>(&self, route: &str) -> Result<T> {
        self.read(&["api", "--hostname", &self.forge.host, route])
    }

    /// A code for what went wrong, with the program's own words.
    fn explain(&self, exit: Option<i32>, text: &str) -> Error {
        let lower = text.to_lowercase();
        let has = |texts: &[&str]| texts.iter().any(|t| lower.contains(t));
        let code = if has(&["rate limit", "too many requests", "http 429", "retry later"]) {
            "forgeRateLimited"
        } else if (exit == Some(4) && self.forge.service == Service::Github) || has(&["gh auth login", "glab auth login", "http 401", "401 unauthorized", "bad credentials"]) {
            return self.signed_out().detail(text);
        } else if has(&[
            "error connecting to",
            "no such host",
            "could not resolve host",
            "network is unreachable",
            "no route to host",
            "connection refused",
            "connection reset",
            "connection timed out",
            "i/o timeout",
            "tls handshake timeout",
            "context deadline exceeded",
            "client.timeout",
            "a socket operation was attempted",
        ]) {
            "forgeNoNetwork"
        } else if has(&["could not resolve to a repository", "http 404", "404 not found", "404 project not found"]) {
            return Error::new("forgeNoRepo").with("repo", &self.forge.repo).with("host", &self.forge.host).detail(text);
        } else if has(&["http 403", "403 forbidden", "resource not accessible", "must have admin rights", "must have push access"]) {
            "forgeNoPermission"
        } else {
            ""
        };
        Error::new(code).detail(text)
    }

    fn signed_out(&self) -> Error {
        Error::new("forgeSignedOut").with("tool", self.program()).with("host", &self.forge.host)
    }
}

fn parse<T: DeserializeOwned>(text: &str) -> Result<T> {
    serde_json::from_str(text).map_err(|e| Error::new("forgeBadAnswer").detail(e))
}

fn is_repo(repo: &str, service: Service) -> bool {
    let parts: Vec<&str> = repo.split('/').collect();
    let count_ok = if service == Service::Github { parts.len() == 2 } else { parts.len() >= 2 };
    count_ok && parts.iter().all(|p| !p.is_empty() && !p.starts_with('-') && !["..", "."].contains(p) && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)))
}

fn is_executable(file: &std::path::Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    file.is_file()
}

#[allow(unused_variables)]
fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Like `Command::output`, but it gives up after `limit`.
pub(crate) fn output(mut cmd: Command, input: Option<&str>, limit: Duration) -> Result<Output> {
    let until = Instant::now() + limit;
    let stdin = if input.is_some() { Stdio::piped() } else { Stdio::null() };
    let mut child = cmd.stdin(stdin).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    if let (Some(mut pipe), Some(input)) = (child.stdin.take(), input.map(str::to_owned)) {
        // If the program ends without reading it, its answer says why.
        std::thread::spawn(move || drop(pipe.write_all(input.as_bytes())));
    }
    let (stdout, stderr) = (read_all(child.stdout.take()), read_all(child.stderr.take()));
    let left = || until.saturating_duration_since(Instant::now());
    let done = (|| {
        let (stdout, stderr) = (stdout.recv_timeout(left()).ok()?, stderr.recv_timeout(left()).ok()?);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return Some(Output { status, stdout, stderr }),
                Ok(None) if !left().is_zero() => std::thread::sleep(Duration::from_millis(5)),
                _ => return None,
            }
        }
    })();
    done.ok_or_else(|| {
        stop(&mut child);
        "forgeTimeout".into()
    })
}

fn read_all(pipe: Option<impl Read + Send + 'static>) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes);
        }
        let _ = tx.send(bytes);
    });
    rx
}

/// Stop a program and the ones it started, such as git.
fn stop(child: &mut Child) {
    #[cfg(unix)]
    // SAFETY: `kill` only takes numbers; the group is the child's own, and it has
    // not been waited for yet, so the id cannot have been reused.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/T", "/F", "/PID", &child.id().to_string()]).stdout(Stdio::null()).stderr(Stdio::null());
        hide_window(&mut cmd);
        let _ = cmd.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Text inside an address: everything but letters, digits and "-._~" is escaped.
fn escaped(text: &str) -> String {
    text.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// Run two things at once.
fn both<A: Send, B: Send>(a: impl FnOnce() -> A + Send, b: impl FnOnce() -> B) -> (A, B) {
    std::thread::scope(|s| {
        let a = s.spawn(a);
        let b = b();
        (a.join().unwrap_or_else(|e| std::panic::resume_unwind(e)), b)
    })
}

// --- What the interface asks for ---------------------------------------------

impl Cli {
    /// The open pull requests, most recent first.
    pub fn list(&self) -> Result<PullList> {
        match self.forge.service {
            Service::Github => self.github_list(),
            _ => self.gitlab_list(),
        }
    }

    pub fn detail(&self, number: u64) -> Result<PullDetail> {
        match self.forge.service {
            Service::Github => self.github_detail(number),
            _ => self.gitlab_detail(number),
        }
    }

    /// Bring the branch of a pull request and switch to it. `name`: how to call it
    /// here. `remote`: the one that has the pull requests, to bring the commits first.
    pub fn checkout(&self, dir: &str, number: u64, name: &str, remote: Option<&str>) -> Result<()> {
        ops::check_ref_name(name)?;
        let mut tip = None;
        if let Some(remote) = remote {
            // This is the long part, and the one that can be cancelled. If it fails, the
            // program tries in its own way.
            let pull = if self.forge.service == Service::Github { format!("refs/pull/{number}/head") } else { format!("refs/merge-requests/{number}/head") };
            match progress::git(dir, &["fetch", "--progress", "--no-tags", "--", remote, &pull]) {
                Err(e) if e == progress::CANCELLED => return Err(e),
                Err(_) => {}
                Ok(_) => tip = ops::git(dir, &["rev-parse", "FETCH_HEAD"]).ok(),
            }
        }
        // It switches the branch, and that can't be left halfway.
        progress::no_way_back()?;
        let before = head_name(dir);
        let existed = ops::git(dir, &["rev-parse", "--verify", "-q", &format!("refs/heads/{name}")]).is_ok();
        let number = number.to_string();
        let repo = match self.forge.service {
            Service::Github => self.github_repo(),
            // Whole, to say which server it is.
            _ => format!("https://{}/{}", self.forge.host, self.forge.repo),
        };
        let kind = if self.forge.service == Service::Github { "pr" } else { "mr" };
        let mut cmd = self.command(&[kind, "checkout", &number, "-R", &repo, "--branch", name])?;
        cmd.current_dir(dir);
        // Most failures here are git's.
        self.run(cmd, None, CHECKOUT_LIMIT).map(drop).or_else(|e| {
            let now = head_name(dir);
            // It is where it had to be: what failed is a hook, which runs last.
            let arrived = || tip.is_some() && ops::git(dir, &["rev-parse", "HEAD"]).ok() == tip;
            if now != before && now == format!("refs/heads/{name}") && arrived() {
                return Ok(ops::hook_failed(&e));
            }
            Err(if now != before {
                Error::new("forgeCheckoutHalfway").with("branch", now.strip_prefix("refs/heads/").unwrap_or(&now)).detail(e.text())
            } else if e == "" {
                ops::explain(e.text())
            } else {
                e
            })
        })?;
        // It is done: without the mark, pushing it is only up to git.
        let _ = ops::mark_pull(dir, existed);
        Ok(())
    }

    pub fn create(&self, new: &NewPull) -> Result<Created> {
        if new.title.trim().is_empty() {
            return Err("forgeNoTitle".into());
        }
        ops::check_ref_name(&new.branch)?;
        ops::check_ref_name(&new.target)?;
        if !is_repo(&new.from, self.forge.service) {
            return Err("forgeUnsupported".into());
        }
        match self.forge.service {
            Service::Github => self.github_create(new),
            _ => self.gitlab_create(new),
        }
    }

    /// Merge it on the server, if it still is at `sha`: the commits the user saw.
    pub fn merge(&self, number: u64, method: Method, sha: &str) -> Result<()> {
        if sha.is_empty() || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("badCommit".into());
        }
        let done = match self.forge.service {
            Service::Github => self.github_merge(number, method, sha),
            _ => self.gitlab_merge(number, method, sha),
        };
        done.map_err(|e| if e.text().contains("HTTP 409") { Error::new("forgeHeadMoved").detail(e.text()) } else { e })
    }
}

// --- GitHub ------------------------------------------------------------------

const GH_FIELDS: &str = "number,title,author,url,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,baseRefName,isDraft,reviewDecision,statusCheckRollup,updatedAt";
const GH_DETAIL: &str = ",state,body,latestReviews,reviewRequests,mergeable,mergeStateStatus";

#[derive(Deserialize, Default)]
#[serde(default)]
struct GhUser {
    login: String,
    /// Of a team, which has no login.
    name: Option<String>,
    slug: Option<String>,
}

impl GhUser {
    fn shown(self) -> String {
        if !self.login.is_empty() { self.login } else { self.slug.or(self.name).unwrap_or_default() }
    }
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct GhCheck {
    // A check run…
    name: String,
    workflow_name: Option<String>,
    status: String,
    conclusion: Option<String>,
    details_url: Option<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
    // …or a status from the older API.
    context: Option<String>,
    state: Option<String>,
    target_url: Option<String>,
}

#[derive(Deserialize)]
struct GhRepoName {
    name: String,
}

#[derive(Deserialize)]
struct GhReview {
    author: Option<GhUser>,
    state: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPull {
    number: u64,
    title: String,
    author: Option<GhUser>,
    url: String,
    head_ref_name: String,
    head_ref_oid: String,
    head_repository: Option<GhRepoName>,
    head_repository_owner: Option<GhUser>,
    is_cross_repository: bool,
    base_ref_name: String,
    is_draft: bool,
    review_decision: Option<String>,
    status_check_rollup: Option<Vec<GhCheck>>,
    updated_at: String,
    // Only in the detail.
    #[serde(default)]
    state: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    latest_reviews: Option<Vec<GhReview>>,
    #[serde(default)]
    review_requests: Option<Vec<GhUser>>,
    #[serde(default)]
    mergeable: String,
    #[serde(default)]
    merge_state_status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhRepo {
    merge_commit_allowed: bool,
    squash_merge_allowed: bool,
    rebase_merge_allowed: bool,
    viewer_default_merge_method: Option<String>,
    viewer_permission: Option<String>,
}

impl GhCheck {
    fn read(self) -> Check {
        let state = match self.state.as_deref() {
            Some("SUCCESS") => CheckState::Passing,
            Some("FAILURE" | "ERROR") => CheckState::Failing,
            Some(_) => CheckState::Pending,
            None if self.status != "COMPLETED" => CheckState::Pending,
            None => match self.conclusion.as_deref() {
                Some("SUCCESS") => CheckState::Passing,
                Some("NEUTRAL" | "SKIPPED" | "STALE") => CheckState::Skipped,
                _ => CheckState::Failing,
            },
        };
        let name = match (self.context, self.workflow_name.filter(|w| !w.is_empty())) {
            (Some(context), _) => context,
            (None, Some(workflow)) => format!("{workflow} / {}", self.name),
            (None, None) => self.name,
        };
        Check { name, state, url: self.details_url.or(self.target_url).filter(|u| !u.is_empty()) }
    }
}

/// The run of GitHub Actions that a check is part of.
fn run_of(url: Option<&str>) -> Option<&str> {
    let id = url?.split_once("/actions/runs/")?.1.split('/').next()?;
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

/// Without the attempts that a later one of the same run replaced, nor what was
/// cancelled before another run. Anything else of the same name stays: a workflow can
/// run for the push and for the pull request, and one doesn't make up for the other.
fn github_checks(list: Vec<GhCheck>) -> Vec<Check> {
    // One that is still waiting has no date, or the year 1: nothing is newer.
    let mut runs: Vec<(String, Option<String>, bool, Check)> = list
        .into_iter()
        .map(|c| {
            let at = c.started_at.clone().filter(|at| !at.is_empty() && !at.starts_with("0001")).unwrap_or_else(|| "9".into());
            (at, c.completed_at.clone().filter(|at| !at.is_empty()), c.conclusion.as_deref() == Some("CANCELLED"), c.read())
        })
        .collect();
    runs.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out: Vec<(Option<String>, bool, Check)> = Vec::new();
    for (at, ended, cancelled, check) in runs {
        let run = run_of(check.url.as_deref());
        // Two jobs of a run can have the same name: an attempt starts once the other ended.
        let replaced = |ended: &Option<String>, c: &Check| run.is_some() && run_of(c.url.as_deref()) == run && ended.as_ref().is_some_and(|ended| *ended <= at);
        out.retain(|(ended, was_cancelled, c)| c.name != check.name || !(*was_cancelled || replaced(ended, c)));
        out.push((ended, cancelled, check));
    }
    out.into_iter().map(|(_, _, check)| check).collect()
}

fn together(checks: &[Check]) -> Option<CheckState> {
    let any = |state| checks.iter().any(|c| c.state == state).then_some(state);
    any(CheckState::Failing).or(any(CheckState::Pending)).or(any(CheckState::Passing))
}

/// The pull request and its checks one by one.
fn github_pull(p: GhPull) -> (PullRequest, Vec<Check>) {
    let owner = p.head_repository_owner.map(GhUser::shown).filter(|o| !o.is_empty());
    let checks = github_checks(p.status_check_rollup.unwrap_or_default());
    let pull = PullRequest {
        number: p.number,
        title: p.title,
        author: p.author.map(GhUser::shown).unwrap_or_default(),
        url: p.url,
        branch: p.head_ref_name,
        target: p.base_ref_name,
        head_repo: owner.zip(p.head_repository).map(|(owner, repo)| format!("{owner}/{}", repo.name)),
        head_sha: p.head_ref_oid,
        fork: p.is_cross_repository,
        draft: p.is_draft,
        review: match p.review_decision.as_deref() {
            Some("APPROVED") => Some(Verdict::Approved),
            Some("CHANGES_REQUESTED") => Some(Verdict::Changes),
            Some("REVIEW_REQUIRED") => Some(Verdict::Requested),
            _ => None,
        },
        checks: together(&checks),
        updated_at: p.updated_at,
        mine: false,
        for_me: false,
    };
    (pull, checks)
}

impl Cli {
    fn github_repo(&self) -> String {
        format!("{}/{}", self.forge.host, self.forge.repo)
    }

    fn github_list(&self) -> Result<PullList> {
        let (repo, most) = (self.github_repo(), MOST.to_string());
        let list = |search: &[&str]| -> Result<Vec<GhPull>> {
            let mut args = vec!["pr", "list", "-R", &repo, "--state", "open", "--limit", &most, "--json", GH_FIELDS];
            args.extend(search);
            self.read(&args)
        };
        // Who the user is, and which teams they are in, is something only GitHub knows.
        let (all, (mine, for_me)) = both(|| list(&[]), || both(|| list(&["--search", "author:@me"]), || list(&["--search", "review-requested:@me"])));
        let all = all?;
        let mut out = PullList { truncated: all.len() >= MOST, pulls: all.into_iter().map(|p| github_pull(p).0).collect() };
        for (found, flag) in [(mine?, "mine"), (for_me?, "for_me")] {
            for pull in found.into_iter().map(|p| github_pull(p).0) {
                // It may be beyond the limit of the whole list.
                let at = out.pulls.iter().position(|p| p.number == pull.number).unwrap_or_else(|| {
                    out.pulls.push(pull);
                    out.pulls.len() - 1
                });
                let pull = &mut out.pulls[at];
                if flag == "mine" { pull.mine = true } else { pull.for_me = true }
            }
        }
        Ok(out)
    }

    fn github_detail(&self, number: u64) -> Result<PullDetail> {
        let (repo, number, fields) = (self.github_repo(), number.to_string(), format!("{GH_FIELDS}{GH_DETAIL}"));
        let (pull, rules) = both(
            || self.read::<GhPull>(&["pr", "view", &number, "-R", &repo, "--json", &fields]),
            || self.read::<GhRepo>(&["repo", "view", &repo, "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,viewerDefaultMergeMethod,viewerPermission"]),
        );
        let (mut p, rules) = (pull?, rules?);

        let mut reviews: Vec<Review> = p
            .latest_reviews
            .take()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|r| {
                let state = match r.state.as_str() {
                    "APPROVED" => Verdict::Approved,
                    "CHANGES_REQUESTED" => Verdict::Changes,
                    "COMMENTED" => Verdict::Commented,
                    _ => return None,
                };
                Some(Review { author: r.author.map(GhUser::shown).unwrap_or_default(), state })
            })
            .collect();
        for author in p.review_requests.take().unwrap_or_default().into_iter().map(GhUser::shown) {
            // Asked again after having answered.
            reviews.retain(|r| r.author != author);
            reviews.push(Review { author, state: Verdict::Requested });
        }

        let mut methods: Vec<(Method, &str)> = [
            (rules.merge_commit_allowed, Method::Merge, "MERGE"),
            (rules.squash_merge_allowed, Method::Squash, "SQUASH"),
            (rules.rebase_merge_allowed, Method::Rebase, "REBASE"),
        ]
        .into_iter()
        .filter_map(|(allowed, method, name)| allowed.then_some((method, name)))
        .collect();
        methods.sort_by_key(|(_, name)| rules.viewer_default_merge_method.as_deref() != Some(name));

        let state = match p.state.as_str() {
            "MERGED" => PullState::Merged,
            "CLOSED" => PullState::Closed,
            _ => PullState::Open,
        };
        let conflicts = match p.mergeable.as_str() {
            "CONFLICTING" => Some(true),
            "MERGEABLE" => Some(false),
            _ => None,
        };
        let (body, blocked) = (p.body.take().unwrap_or_default(), p.merge_state_status == "BLOCKED");
        let (pull, check_list) = github_pull(p);
        Ok(PullDetail {
            pull,
            state,
            body,
            reviews,
            check_list,
            conflicts,
            blocked,
            can_merge: matches!(rules.viewer_permission.as_deref(), Some("ADMIN" | "MAINTAIN" | "WRITE")),
            methods: methods.into_iter().map(|(method, _)| method).collect(),
        })
    }

    fn github_create(&self, new: &NewPull) -> Result<Created> {
        #[derive(Deserialize)]
        struct Answer {
            number: u64,
            html_url: String,
        }
        let ((owner, name), (to_owner, _)) = (halves(&new.from), halves(&self.forge.repo));
        let fork = !new.from.eq_ignore_ascii_case(&self.forge.repo);
        let head = if fork { format!("{owner}:{}", new.branch) } else { new.branch.clone() };
        let mut body = json!({ "title": new.title.trim(), "body": new.body, "head": head, "base": new.target, "draft": new.draft });
        if fork && owner.eq_ignore_ascii_case(to_owner) {
            // Both in one organization: the owner doesn't say which repository it is.
            body["head_repo"] = json!(name);
        }
        let made: Answer = self.write("POST", &format!("repos/{}/pulls", self.forge.repo), &body)?;
        Ok(Created { number: made.number, url: made.html_url })
    }

    fn github_merge(&self, number: u64, method: Method, sha: &str) -> Result<()> {
        #[derive(Deserialize)]
        struct Answer {
            merged: bool,
            #[serde(default)]
            message: String,
        }
        let method = match method {
            Method::Merge => "merge",
            Method::Squash => "squash",
            Method::Rebase => "rebase",
            Method::Ff => return Err("badAction".into()),
        };
        let done: Answer = self.write("PUT", &format!("repos/{}/pulls/{number}/merge", self.forge.repo), &json!({ "merge_method": method, "sha": sha }))?;
        if done.merged { Ok(()) } else { Err(Error::new("forgeNotMerged").detail(done.message)) }
    }
}

fn halves(repo: &str) -> (&str, &str) {
    repo.split_once('/').unwrap_or((repo, ""))
}

// --- GitLab ------------------------------------------------------------------

/// One request for the whole list: the REST API has no pipelines nor approvals in it.
/// It leaves out what GitLab has to ask its repositories for, which is slow.
const GL_LIST: &str = "query($path: ID!) {
  currentUser { username }
  project(fullPath: $path) {
    mergeRequests(state: opened, sort: UPDATED_DESC, first: 100) {
      pageInfo { hasNextPage }
      nodes {
        iid title draft sourceBranch targetBranch webUrl updatedAt detailedMergeStatus
        author { username }
        sourceProject { fullPath }
        diffRefs { headSha }
        headPipeline { status }
        reviewers { nodes { username } }
        approvedBy { nodes { username } }
      }
    }
  }
}";

#[derive(Deserialize)]
struct GlUser {
    username: String,
}

#[derive(Deserialize)]
struct Nodes<T> {
    nodes: Vec<T>,
}

#[derive(Deserialize)]
struct GlData {
    data: Option<GlAnswer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlAnswer {
    current_user: Option<GlUser>,
    project: Option<GlProject>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlProject {
    merge_requests: GlPage,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlPage {
    page_info: GlPageInfo,
    nodes: Vec<GlListed>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlPageInfo {
    has_next_page: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlListed {
    iid: String,
    title: String,
    draft: bool,
    source_branch: String,
    target_branch: String,
    web_url: Option<String>,
    updated_at: String,
    detailed_merge_status: Option<String>,
    author: Option<GlUser>,
    source_project: Option<GlPath>,
    diff_refs: Option<GlRefs>,
    head_pipeline: Option<GlStatus>,
    reviewers: Option<Nodes<GlUser>>,
    approved_by: Option<Nodes<GlUser>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlPath {
    full_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GlRefs {
    head_sha: String,
}

#[derive(Deserialize)]
struct GlStatus {
    status: String,
}

// The REST API, for one merge request.

#[derive(Deserialize)]
struct GlMerge {
    iid: u64,
    title: String,
    description: Option<String>,
    state: String,
    #[serde(default)]
    draft: bool,
    source_branch: String,
    target_branch: String,
    source_project_id: Option<u64>,
    target_project_id: u64,
    sha: Option<String>,
    web_url: String,
    updated_at: String,
    author: Option<GlUser>,
    #[serde(default)]
    reviewers: Vec<GlUser>,
    #[serde(default)]
    has_conflicts: bool,
    #[serde(default)]
    merge_status: String,
    detailed_merge_status: Option<String>,
    head_pipeline: Option<GlPipeline>,
    user: Option<GlMay>,
}

#[derive(Deserialize)]
struct GlPipeline {
    id: u64,
    project_id: Option<u64>,
    status: String,
}

#[derive(Deserialize)]
struct GlMay {
    #[serde(default)]
    can_merge: bool,
}

#[derive(Deserialize)]
struct GlApprovals {
    #[serde(default)]
    approved: bool,
    #[serde(default)]
    approved_by: Vec<GlApproval>,
}

#[derive(Deserialize)]
struct GlApproval {
    user: GlUser,
}

#[derive(Deserialize)]
struct GlRules {
    id: u64,
    path_with_namespace: String,
    merge_method: Option<String>,
    squash_option: Option<String>,
}

#[derive(Deserialize)]
struct GlJob {
    name: String,
    status: String,
    web_url: Option<String>,
    #[serde(default)]
    allow_failure: bool,
}

/// The state of a pipeline or job. GraphQL writes it in capitals.
fn gitlab_check(status: &str) -> CheckState {
    match status.to_lowercase().as_str() {
        "success" => CheckState::Passing,
        "failed" | "canceled" | "canceling" => CheckState::Failing,
        "skipped" => CheckState::Skipped,
        _ => CheckState::Pending,
    }
}

fn gitlab_job(job: GlJob) -> Check {
    let state = match gitlab_check(&job.status) {
        CheckState::Failing if job.allow_failure => CheckState::Skipped,
        // Waiting for someone to press a button, which may never happen.
        _ if job.status == "manual" => CheckState::Skipped,
        state => state,
    };
    Check { name: job.name, state, url: job.web_url }
}

/// `approved`: somebody has, and nobody else is needed.
fn gitlab_review(status: &str, approved: bool, reviewers: bool) -> Option<Verdict> {
    match status.to_lowercase().as_str() {
        "requested_changes" => Some(Verdict::Changes),
        "not_approved" => Some(Verdict::Requested),
        _ if approved => Some(Verdict::Approved),
        _ => reviewers.then_some(Verdict::Requested),
    }
}

impl Cli {
    /// A route of this project, or of another one.
    fn gitlab_route(&self, rest: &str) -> String {
        format!("projects/{}{rest}", escaped(&self.forge.repo))
    }

    fn gitlab_list(&self) -> Result<PullList> {
        let (query, path) = (format!("query={GL_LIST}"), format!("path={}", self.forge.repo));
        let answer: GlData = self.read(&["api", "--hostname", &self.forge.host, "graphql", "-f", &query, "-f", &path])?;
        let answer = answer.data.ok_or("forgeBadAnswer")?;
        // Public projects also answer to nobody.
        let me = answer.current_user.ok_or_else(|| self.signed_out())?.username;
        let project = answer.project.ok_or_else(|| Error::new("forgeNoRepo").with("repo", &self.forge.repo).with("host", &self.forge.host))?;
        let pulls = project.merge_requests.nodes.into_iter().map(|m| {
            let names = |list: Option<Nodes<GlUser>>| list.map(|l| l.nodes.into_iter().map(|u| u.username).collect::<Vec<_>>()).unwrap_or_default();
            let (reviewers, approved_by) = (names(m.reviewers), names(m.approved_by));
            let author = m.author.map(|a| a.username).unwrap_or_default();
            let head_repo = m.source_project.map(|p| p.full_path);
            Ok(PullRequest {
                number: m.iid.parse().map_err(|_| "forgeBadAnswer")?,
                title: m.title,
                url: m.web_url.unwrap_or_default(),
                branch: m.source_branch,
                target: m.target_branch,
                fork: !head_repo.as_ref().is_some_and(|r| r.eq_ignore_ascii_case(&self.forge.repo)),
                head_repo,
                head_sha: m.diff_refs.map(|r| r.head_sha).unwrap_or_default(),
                draft: m.draft,
                review: gitlab_review(m.detailed_merge_status.as_deref().unwrap_or_default(), !approved_by.is_empty(), !reviewers.is_empty()),
                checks: m.head_pipeline.map(|p| gitlab_check(&p.status)).filter(|c| *c != CheckState::Skipped),
                updated_at: m.updated_at,
                mine: author == me,
                // Once they approve it, it isn't waiting for them any more.
                for_me: reviewers.contains(&me) && !approved_by.contains(&me),
                author,
            })
        });
        Ok(PullList { pulls: pulls.collect::<Result<_>>()?, truncated: project.merge_requests.page_info.has_next_page })
    }

    fn gitlab_detail(&self, number: u64) -> Result<PullDetail> {
        let one = self.gitlab_route(&format!("/merge_requests/{number}"));
        let (merge, (approvals, rules)) = both(
            || self.get::<GlMerge>(&one),
            || both(|| self.get::<GlApprovals>(&format!("{one}/approvals")), || self.get::<GlRules>(&self.gitlab_route(""))),
        );
        // Approvals and jobs are extras: an old server or a project without CI doesn't have them.
        let (m, approvals, rules) = (merge?, approvals.ok(), rules?);
        let jobs: Vec<GlJob> = match &m.head_pipeline {
            // From a fork, the pipeline may be in the fork.
            Some(p) => self.get(&format!("projects/{}/pipelines/{}/jobs?per_page=100", p.project_id.unwrap_or(m.target_project_id), p.id)).unwrap_or_default(),
            None => Vec::new(),
        };

        let fork = m.source_project_id != Some(m.target_project_id);
        let head_repo = match m.source_project_id {
            Some(id) if fork => self.get::<GlRules>(&format!("projects/{id}")).ok().map(|p| p.path_with_namespace),
            Some(_) => Some(rules.path_with_namespace.clone()),
            None => None,
        };
        let (approved, approved_by) = approvals.map(|a| (a.approved, a.approved_by)).unwrap_or_default();
        let mut reviews: Vec<Review> = approved_by.into_iter().map(|a| Review { author: a.user.username, state: Verdict::Approved }).collect();
        for GlUser { username: author } in m.reviewers {
            if !reviews.iter().any(|r| r.author == author) {
                reviews.push(Review { author, state: Verdict::Requested });
            }
        }

        let status = m.detailed_merge_status.unwrap_or_default();
        let checking = matches!(m.merge_status.as_str(), "unchecked" | "checking" | "cannot_be_merged_recheck") || matches!(status.as_str(), "unchecked" | "checking" | "preparing");
        let base = if rules.merge_method.as_deref() == Some("ff") { Method::Ff } else { Method::Merge };
        let methods = match rules.squash_option.as_deref() {
            Some("always") => vec![Method::Squash],
            Some("default_on") => vec![Method::Squash, base],
            Some("never") => vec![base],
            _ => vec![base, Method::Squash],
        };
        Ok(PullDetail {
            state: match m.state.as_str() {
                "merged" => PullState::Merged,
                "closed" => PullState::Closed,
                _ => PullState::Open,
            },
            body: m.description.unwrap_or_default(),
            conflicts: (!checking).then_some(m.has_conflicts),
            // The rest have a reason of their own to say, or aren't reasons.
            blocked: !checking && !["", "mergeable", "conflict", "draft_status", "not_open"].contains(&status.as_str()),
            can_merge: m.user.is_some_and(|u| u.can_merge),
            methods,
            check_list: jobs.into_iter().map(gitlab_job).collect(),
            pull: PullRequest {
                number: m.iid,
                title: m.title,
                author: m.author.map(|a| a.username).unwrap_or_default(),
                url: m.web_url,
                branch: m.source_branch,
                target: m.target_branch,
                head_repo,
                head_sha: m.sha.unwrap_or_default(),
                fork,
                draft: m.draft,
                review: gitlab_review(&status, approved && reviews.iter().any(|r| r.state == Verdict::Approved), !reviews.is_empty()),
                checks: m.head_pipeline.map(|p| gitlab_check(&p.status)).filter(|c| *c != CheckState::Skipped),
                updated_at: m.updated_at,
                mine: false,
                for_me: false,
            },
            reviews,
        })
    }

    fn gitlab_create(&self, new: &NewPull) -> Result<Created> {
        #[derive(Deserialize)]
        struct Answer {
            iid: u64,
            web_url: String,
        }
        // GitLab has no other way of saying it when creating one.
        let title = if new.draft { format!("Draft: {}", new.title.trim()) } else { new.title.trim().to_string() };
        let mut body = json!({ "title": title, "description": new.body, "source_branch": new.branch, "target_branch": new.target });
        if !new.from.eq_ignore_ascii_case(&self.forge.repo) {
            body["target_project_id"] = json!(self.get::<GlRules>(&self.gitlab_route(""))?.id);
        }
        let made: Answer = self.write("POST", &format!("projects/{}/merge_requests", escaped(&new.from)), &body)?;
        Ok(Created { number: made.iid, url: made.web_url })
    }

    fn gitlab_merge(&self, number: u64, method: Method, sha: &str) -> Result<()> {
        #[derive(Deserialize)]
        struct Answer {
            state: String,
            merge_error: Option<String>,
        }
        if method == Method::Rebase {
            return Err("badAction".into());
        }
        // Whether the merge is a commit or a fast-forward is up to the project.
        let body = json!({ "squash": method == Method::Squash, "sha": sha });
        let done: Result<Answer> = self.write("PUT", &self.gitlab_route(&format!("/merge_requests/{number}/merge")), &body);
        // Here GitLab says "401 Unauthorized" to whoever may not merge.
        let done = done.map_err(|e| if e == "forgeSignedOut" { Error::new("forgeNoPermission").detail(e.text()) } else { e })?;
        if done.state == "merged" { Ok(()) } else { Err(Error::new("forgeNotMerged").detail(done.merge_error.unwrap_or_default())) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn forge(service: Service, host: &str, repo: &str) -> Forge {
        Forge { service, host: host.into(), repo: repo.into() }
    }

    #[test]
    fn only_asks_about_repositories_it_can_name() {
        let ok = |service, host, repo| Cli::with_path(forge(service, host, repo), OsString::new()).map(drop);
        assert!(ok(Service::Github, "github.com", "ada/engine").is_ok());
        assert!(ok(Service::Gitlab, "git.example.com:8443", "group/sub/engine").is_ok());
        for (service, host, repo) in [
            (Service::Bitbucket, "bitbucket.org", "ada/engine"),
            (Service::Codeberg, "codeberg.org", "ada/engine"),
            (Service::Github, "github.com", "ada/sub/engine"),
            (Service::Github, "github.com", "ada"),
            (Service::Github, "-github.com", "ada/engine"),
            (Service::Github, "github.com/evil", "ada/engine"),
            (Service::Gitlab, "gitlab.com", "ada/../engine"),
            (Service::Gitlab, "gitlab.com", "ada/engine?x=1"),
            (Service::Gitlab, "gitlab.com", "-X/engine"),
        ] {
            assert_eq!(ok(service, host, repo).unwrap_err(), "forgeUnsupported", "{host} {repo}");
        }
    }

    #[test]
    fn tells_failures_apart() {
        let code = |service, exit, text: &str| Cli::with_path(forge(service, "example.com", "ada/engine"), OsString::new()).unwrap().explain(Some(exit), text).code;
        use Service::{Github, Gitlab};
        for (service, exit, text, expected) in [
            (Github, 4, "To get started with GitHub CLI, please run:  gh auth login", "forgeSignedOut"),
            (Github, 1, "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login", "forgeSignedOut"),
            (Gitlab, 1, "glab: 401 Unauthorized (HTTP 401)", "forgeSignedOut"),
            (Github, 1, "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com", "forgeNoNetwork"),
            (Gitlab, 1, "Get \"https://example.com/api/v4/x\": dial tcp: lookup example.com: no such host", "forgeNoNetwork"),
            (Github, 1, "GraphQL: API rate limit exceeded for user ID 1.", "forgeRateLimited"),
            (Github, 1, "gh: You have exceeded a secondary rate limit (HTTP 403)", "forgeRateLimited"),
            (Gitlab, 1, "glab: HTTP 429", "forgeRateLimited"),
            (Github, 1, "GraphQL: Could not resolve to a Repository with the name 'ada/engine'. (repository)", "forgeNoRepo"),
            (Gitlab, 1, "glab: 404 Project Not Found (HTTP 404)", "forgeNoRepo"),
            (Github, 1, "gh: Resource not accessible by personal access token (HTTP 403)", "forgeNoPermission"),
            (Github, 1, "gh: Required status check \"build\" is expected. (HTTP 405)", ""),
        ] {
            assert_eq!(code(service, exit, text), expected, "{text}");
        }
    }

    #[test]
    fn escapes_what_goes_in_an_address() {
        assert_eq!(escaped("group/my repo#1"), "group%2Fmy%20repo%231");
    }

    #[test]
    fn a_failure_only_goes_away_with_its_own_run() {
        let run = |id: &str, conclusion: &str, at: &str| GhCheck {
            name: "build".into(),
            workflow_name: Some("CI".into()),
            status: if conclusion.is_empty() { "QUEUED" } else { "COMPLETED" }.into(),
            conclusion: Some(conclusion.into()),
            started_at: Some(at.into()),
            completed_at: Some(at.replace(":00Z", ":30Z")),
            details_url: Some(if id.is_empty() { "https://ci.example.com/1".into() } else { format!("https://github.com/ada/engine/actions/runs/{id}/job/{}", at.len()) }),
            ..Default::default()
        };
        let (early, late) = ("2026-12-01T10:00:00Z", "2026-12-01T11:00:00Z");
        let (bad, good, waiting) = (Some(CheckState::Failing), Some(CheckState::Passing), Some(CheckState::Pending));
        for (first, second, expected) in [
            // Run again.
            (run("1", "FAILURE", early), run("1", "SUCCESS", late), good),
            (run("1", "SUCCESS", early), run("1", "FAILURE", late), bad),
            (run("1", "FAILURE", early), run("1", "", "0001-01-01T00:00:00Z"), waiting),
            // Two jobs with the same name, at the same time.
            (run("1", "FAILURE", early), run("1", "SUCCESS", "2026-12-01T10:00:10Z"), bad),
            // For the push and for the pull request, or who knows.
            (run("1", "FAILURE", early), run("2", "SUCCESS", late), bad),
            (run("", "FAILURE", early), run("", "SUCCESS", late), bad),
            // Cancelled because another one came.
            (run("1", "CANCELLED", early), run("2", "SUCCESS", late), good),
            (run("1", "SUCCESS", early), run("2", "CANCELLED", late), bad),
        ] {
            let again = |c: &GhCheck| GhCheck { name: c.name.clone(), workflow_name: c.workflow_name.clone(), status: c.status.clone(), conclusion: c.conclusion.clone(), started_at: c.started_at.clone(), completed_at: c.completed_at.clone(), details_url: c.details_url.clone(), ..Default::default() };
            let (a, b) = (again(&first), again(&second));
            assert_eq!(together(&github_checks(vec![first, second])), expected);
            assert_eq!(together(&github_checks(vec![b, a])), expected);
        }
        assert_eq!(together(&github_checks(vec![run("1", "SKIPPED", early)])), None);
        assert_eq!(together(&[]), None);
    }

    // With programs that stand in for gh and glab, in a folder that goes first in the PATH.
    #[cfg(unix)]
    mod fake {
        use super::*;
        use crate::ops::tests::{repo, write};
        use crate::ops::{commit, git, stage_all};
        use crate::undo::{Action, recorded};
        use std::path::Path;

        /// Answers by the first pattern its arguments match, and writes them down.
        struct Fake {
            dir: PathBuf,
            cases: String,
        }

        impl Fake {
            fn new(name: &str) -> Self {
                let dir = std::env::temp_dir().join(format!("gitopen-forge-{name}-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&dir);
                std::fs::create_dir_all(&dir).unwrap();
                Self { dir, cases: String::new() }
            }

            /// `pattern` is a shell one. `work` is what to do, as a script.
            fn runs(mut self, pattern: &str, work: &str) -> Self {
                self.cases += &format!("  {pattern}) {work} ;;\n");
                self
            }

            fn says(self, pattern: &str, answer: &str) -> Self {
                let file = self.dir.join(format!("answer-{}.json", self.cases.len()));
                std::fs::write(&file, answer).unwrap();
                self.runs(pattern, &format!("cat '{}'", file.display()))
            }

            fn fails(self, pattern: &str, exit: i32, message: &str) -> Self {
                let file = self.dir.join(format!("error-{}.txt", self.cases.len()));
                std::fs::write(&file, message).unwrap();
                self.runs(pattern, &format!("cat '{}' >&2; exit {exit}", file.display()))
            }

            fn cli(&self, service: Service, host: &str, repo: &str) -> Cli {
                let dir = self.dir.display();
                let script = format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$*\" | tr '\\n' ' ' >> '{dir}/log'\necho >> '{dir}/log'\ncase \"$*\" in\n{}  *) echo \"unexpected: $*\" >&2; exit 9 ;;\nesac\n",
                    self.cases
                );
                std::fs::write(self.dir.join("script"), script).unwrap();
                for tool in ["gh", "glab"] {
                    // Not written from here: a program can't run while anybody, such as a
                    // process that another test is starting, still has it open to write.
                    let made = Command::new("install").args(["-m", "755"]).arg(self.dir.join("script")).arg(self.dir.join(tool)).status().unwrap();
                    assert!(made.success());
                }
                let mut path = self.dir.clone().into_os_string();
                path.push(":");
                path.push(std::env::var_os("PATH").unwrap_or_default());
                Cli::with_path(forge(service, host, repo), path).unwrap()
            }

            fn github(&self) -> Cli {
                self.cli(Service::Github, "github.com", "ada/engine")
            }

            fn gitlab(&self) -> Cli {
                self.cli(Service::Gitlab, "gitlab.example.com", "group/sub/engine")
            }

            fn log(&self) -> String {
                std::fs::read_to_string(self.dir.join("log")).unwrap_or_default()
            }

            fn sent(&self) -> Value {
                serde_json::from_str(&std::fs::read_to_string(self.dir.join("sent")).unwrap()).unwrap()
            }

            /// Keeps what it is sent, then answers.
            fn takes(self, pattern: &str, answer: &str) -> Self {
                let work = format!("cat > '{}'; printf '%s' '{answer}'", self.dir.join("sent").display());
                self.runs(pattern, &work)
            }
        }

        fn gh_pull(number: u64, extra: Value) -> Value {
            let mut pull = json!({
                "number": number, "title": format!("Change {number}"), "author": { "id": "U_1", "is_bot": false, "login": "grace", "name": "Grace" },
                "url": format!("https://github.com/ada/engine/pull/{number}"), "headRefName": "fix", "headRefOid": "a".repeat(40),
                "headRepository": { "id": "R_1", "name": "engine" }, "headRepositoryOwner": { "id": "U_2", "login": "ada" }, "isCrossRepository": false,
                "baseRefName": "main", "isDraft": false, "reviewDecision": "", "statusCheckRollup": [], "updatedAt": "2026-12-01T10:00:00Z"
            });
            pull.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            pull
        }

        #[test]
        fn lists_the_ones_in_github() {
            let runs = json!([
                { "__typename": "CheckRun", "name": "build", "workflowName": "CI", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://example.com/1" },
                { "__typename": "StatusContext", "context": "deploy", "state": "PENDING", "targetUrl": "" }
            ]);
            let mine = gh_pull(7, json!({ "isDraft": true, "statusCheckRollup": runs }));
            let fork = gh_pull(8, json!({ "isCrossRepository": true, "headRepositoryOwner": { "login": "grace" }, "reviewDecision": "APPROVED" }));
            let gone = gh_pull(9, json!({ "isCrossRepository": true, "headRepository": null, "headRepositoryOwner": { "login": "" }, "author": null }));
            let old = gh_pull(2, json!({}));
            let fake = Fake::new("gh-list")
                .says("*author:@me*", &json!([mine.clone()]).to_string())
                .says("*review-requested:@me*", &json!([fork.clone(), old]).to_string())
                .says("'pr list -R github.com/ada/engine --state open'*", &json!([mine, fork, gone]).to_string());
            let list = fake.github().list().unwrap();
            assert!(!list.truncated);
            let brief: Vec<_> = list.pulls.iter().map(|p| (p.number, p.mine, p.for_me)).collect();
            assert_eq!(brief, [(7, true, false), (8, false, true), (9, false, false), (2, false, true)]);
            assert_eq!((list.pulls[0].draft, list.pulls[0].checks, list.pulls[0].fork), (true, Some(CheckState::Failing), false));
            assert_eq!((list.pulls[1].head_repo.as_deref(), list.pulls[1].review), (Some("grace/engine"), Some(Verdict::Approved)));
            assert_eq!((list.pulls[2].head_repo.as_deref(), list.pulls[2].author.as_str()), (None, ""));
        }

        #[test]
        fn reads_one_of_github() {
            let pull = gh_pull(7, json!({
                "state": "OPEN", "body": "Hello", "mergeable": "CONFLICTING", "mergeStateStatus": "BLOCKED",
                "latestReviews": [
                    { "author": { "login": "grace" }, "state": "APPROVED", "body": "" },
                    { "author": { "login": "alan" }, "state": "CHANGES_REQUESTED", "body": "" },
                    { "author": { "login": "mary" }, "state": "DISMISSED", "body": "" }
                ],
                "reviewRequests": [{ "__typename": "User", "login": "alan" }, { "__typename": "Team", "name": "Core", "slug": "ada/core" }],
                "statusCheckRollup": [{ "__typename": "CheckRun", "name": "build", "workflowName": "", "status": "IN_PROGRESS", "conclusion": "", "detailsUrl": "https://example.com/1" }]
            }));
            let rules = json!({ "mergeCommitAllowed": true, "squashMergeAllowed": true, "rebaseMergeAllowed": false, "viewerDefaultMergeMethod": "SQUASH", "viewerPermission": "WRITE" });
            let fake = Fake::new("gh-view").says("'pr view 7 -R github.com/ada/engine'*", &pull.to_string()).says("'repo view github.com/ada/engine'*", &rules.to_string());
            let d = fake.github().detail(7).unwrap();
            let of = |author: &str, state| Review { author: author.into(), state };
            assert_eq!(d.reviews, [of("grace", Verdict::Approved), of("alan", Verdict::Requested), of("ada/core", Verdict::Requested)]);
            assert_eq!(d.check_list, [Check { name: "build".into(), state: CheckState::Pending, url: Some("https://example.com/1".into()) }]);
            assert_eq!((d.state, d.conflicts, d.blocked, d.can_merge), (PullState::Open, Some(true), true, true));
            assert_eq!((d.methods, d.body.as_str(), d.pull.checks), (vec![Method::Squash, Method::Merge], "Hello", Some(CheckState::Pending)));
        }

        #[test]
        fn creates_and_merges_in_github() {
            let fake = Fake::new("gh-write")
                .takes("*'--method POST '*' repos/ada/engine/pulls '*", r#"{"number":12,"html_url":"https://github.com/ada/engine/pull/12"}"#)
                .takes("*'--method PUT '*' repos/ada/engine/pulls/12/merge '*", r#"{"merged":true,"message":"Pull Request successfully merged"}"#)
                .fails("*' repos/ada/engine/pulls/13/merge '*", 1, "gh: Head branch was modified. Review and try the merge again. (HTTP 409)");
            let cli = fake.github();
            let mut new = NewPull { title: " Añade \"comillas\" $(x) ".into(), body: "long\n".repeat(40_000), from: "grace/engine".into(), branch: "fix/año".into(), target: "main".into(), draft: true };
            let made = cli.create(&new).unwrap();
            assert_eq!(made, Created { number: 12, url: "https://github.com/ada/engine/pull/12".into() });
            let sent = fake.sent();
            assert_eq!((&sent["title"], &sent["head"], &sent["base"], &sent["draft"], sent.get("head_repo")), (&json!("Añade \"comillas\" $(x)"), &json!("grace:fix/año"), &json!("main"), &json!(true), None));
            assert_eq!(sent["body"], json!(new.body));

            new.from = "Ada/engine-fork".into();
            cli.create(&new).unwrap();
            assert_eq!(fake.sent()["head_repo"], json!("engine-fork"));
            new.from = "ada/engine".into();
            cli.create(&new).unwrap();
            assert_eq!(fake.sent()["head"], json!("fix/año"));
            new.title = "  ".into();
            assert_eq!(cli.create(&new).unwrap_err(), "forgeNoTitle");
            new.title = "x".into();
            new.target = "-x".into();
            assert_eq!(cli.create(&new).unwrap_err(), "badName");

            let sha = "b".repeat(40);
            cli.merge(12, Method::Squash, &sha).unwrap();
            assert_eq!(fake.sent(), json!({ "merge_method": "squash", "sha": sha }));
            assert_eq!(cli.merge(13, Method::Merge, &sha).unwrap_err(), "forgeHeadMoved");
            assert_eq!(cli.merge(12, Method::Ff, &sha).unwrap_err(), "badAction");
            // Without knowing what the user saw, nothing is merged.
            let before = fake.log();
            assert_eq!(cli.merge(12, Method::Merge, "").unwrap_err(), "badCommit");
            assert_eq!(fake.log(), before);
        }

        #[test]
        fn lists_the_ones_in_gitlab() {
            let node = |iid: &str, extra: Value| {
                let mut node = json!({
                    "iid": iid, "title": "Change", "draft": false, "sourceBranch": "fix", "targetBranch": "main", "webUrl": "https://gitlab.example.com/x",
                    "updatedAt": "2026-12-01T10:00:00Z", "detailedMergeStatus": "MERGEABLE", "author": { "username": "grace" }, "sourceProject": { "fullPath": "group/sub/engine" },
                    "diffRefs": { "headSha": "a".repeat(40) }, "headPipeline": null, "reviewers": { "nodes": [] }, "approvedBy": { "nodes": [] }
                });
                node.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
                node
            };
            let me = json!({ "nodes": [{ "username": "ada" }] });
            let nodes = [
                node("3", json!({ "author": { "username": "ada" }, "headPipeline": { "status": "FAILED" } })),
                node("4", json!({ "reviewers": me, "detailedMergeStatus": "NOT_APPROVED", "headPipeline": { "status": "RUNNING" } })),
                node("5", json!({ "reviewers": me, "approvedBy": me, "sourceProject": { "fullPath": "grace/engine" }, "headPipeline": { "status": "SKIPPED" } })),
                node("6", json!({ "sourceProject": null, "diffRefs": null, "author": null })),
            ];
            let answer = |user: Value, project: Value| json!({ "data": { "currentUser": user, "project": project } }).to_string();
            let page = json!({ "mergeRequests": { "pageInfo": { "hasNextPage": true }, "nodes": nodes } });
            let fake = Fake::new("gl-list").says("*'api --hostname gitlab.example.com graphql '*' -f path=group/sub/engine'", &answer(json!({ "username": "ada" }), page.clone()));
            let list = fake.gitlab().list().unwrap();
            assert!(list.truncated);
            let brief: Vec<_> = list.pulls.iter().map(|p| (p.number, p.mine, p.for_me, p.review, p.checks, p.fork)).collect();
            assert_eq!(
                brief,
                [
                    (3, true, false, None, Some(CheckState::Failing), false),
                    (4, false, true, Some(Verdict::Requested), Some(CheckState::Pending), false),
                    (5, false, false, Some(Verdict::Approved), None, true),
                    (6, false, false, None, None, true),
                ]
            );

            // It answers without a session, but then nothing is anybody's.
            let nobody = Fake::new("gl-nobody").says("*graphql*", &answer(Value::Null, page));
            assert_eq!(nobody.gitlab().list().unwrap_err(), "forgeSignedOut");
            let hidden = Fake::new("gl-hidden").says("*graphql*", &answer(json!({ "username": "ada" }), Value::Null));
            assert_eq!(hidden.gitlab().list().unwrap_err(), "forgeNoRepo");
        }

        fn gl_merge(extra: Value) -> String {
            let mut merge = json!({
                "iid": 4, "title": "Change", "description": null, "state": "opened", "draft": false, "source_branch": "fix", "target_branch": "main",
                "source_project_id": 21, "target_project_id": 20, "sha": "a".repeat(40), "web_url": "https://gitlab.example.com/x", "updated_at": "2026-12-01T10:00:00Z",
                "author": { "username": "grace" }, "reviewers": [{ "username": "ada" }, { "username": "alan" }], "has_conflicts": false, "merge_status": "can_be_merged",
                "detailed_merge_status": "discussions_not_resolved", "head_pipeline": { "id": 900, "project_id": 21, "status": "success" }, "user": { "can_merge": true }
            });
            merge.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            merge.to_string()
        }

        #[test]
        fn reads_one_of_gitlab() {
            let base = "'api --hostname gitlab.example.com projects/group%2Fsub%2Fengine";
            let jobs = json!([
                { "name": "test", "status": "success", "web_url": "https://gitlab.example.com/1" },
                { "name": "lint", "status": "failed", "allow_failure": true, "web_url": null },
                { "name": "deploy", "status": "manual" }
            ]);
            let project = |id: u64, path: &str| json!({ "id": id, "path_with_namespace": path, "merge_method": "ff", "squash_option": "default_on" }).to_string();
            let fake = Fake::new("gl-view")
                .says(&format!("{base}/merge_requests/4'"), &gl_merge(json!({})))
                .says(&format!("{base}/merge_requests/4/approvals'"), &json!({ "approved": true, "approved_by": [{ "user": { "username": "ada" } }] }).to_string())
                .says(&format!("{base}/merge_requests/5'"), &gl_merge(json!({ "iid": 5, "merge_status": "checking", "detailed_merge_status": "checking", "source_project_id": 20, "head_pipeline": null, "user": null })))
                .fails(&format!("{base}/merge_requests/5/approvals'"), 1, "glab: 404 Not Found (HTTP 404)")
                .says(&format!("{base}'"), &project(20, "group/sub/engine"))
                .says("*' projects/21'", &project(21, "grace/engine"))
                .says("*' projects/21/pipelines/900/jobs?per_page=100'", &jobs.to_string());
            let cli = fake.gitlab();
            let d = cli.detail(4).unwrap();
            assert_eq!((d.pull.fork, d.pull.head_repo.as_deref(), d.pull.review), (true, Some("grace/engine"), Some(Verdict::Approved)));
            assert_eq!((d.conflicts, d.blocked, d.can_merge, &d.methods), (Some(false), true, true, &vec![Method::Squash, Method::Ff]));
            assert_eq!(d.reviews.iter().map(|r| (r.author.as_str(), r.state)).collect::<Vec<_>>(), [("ada", Verdict::Approved), ("alan", Verdict::Requested)]);
            assert_eq!(d.check_list.iter().map(|c| c.state).collect::<Vec<_>>(), [CheckState::Passing, CheckState::Skipped, CheckState::Skipped]);

            let d = cli.detail(5).unwrap();
            assert_eq!((d.conflicts, d.blocked, d.can_merge, d.pull.fork, d.pull.checks), (None, false, false, false, None));
        }

        #[test]
        fn creates_and_merges_in_gitlab() {
            let fake = Fake::new("gl-write")
                .says("*' projects/group%2Fsub%2Fengine'", r#"{"id":20,"path_with_namespace":"group/sub/engine"}"#)
                .takes("*'--method POST '*' projects/grace%2Fengine/merge_requests '*", r#"{"iid":6,"web_url":"https://gitlab.example.com/6"}"#)
                .takes("*'--method PUT '*/merge_requests/6/merge*", r#"{"state":"merged"}"#)
                .takes("*'--method PUT '*/merge_requests/7/merge*", r#"{"state":"opened","merge_error":"Pre-receive hook declined."}"#)
                .fails("*/merge_requests/8/merge*", 1, "glab: 401 Unauthorized (HTTP 401)");
            let cli = fake.gitlab();
            let new = NewPull { title: "Change".into(), body: String::new(), from: "grace/engine".into(), branch: "fix".into(), target: "main".into(), draft: true };
            assert_eq!(cli.create(&new).unwrap().number, 6);
            let sent = fake.sent();
            assert_eq!((&sent["title"], &sent["target_project_id"]), (&json!("Draft: Change"), &json!(20)));

            let sha = "b".repeat(40);
            cli.merge(6, Method::Squash, &sha).unwrap();
            assert_eq!(fake.sent(), json!({ "squash": true, "sha": sha }));
            let refused = cli.merge(7, Method::Merge, &sha).unwrap_err();
            assert_eq!((refused.code, refused.text()), ("forgeNotMerged", "Pre-receive hook declined."));
            assert_eq!(cli.merge(8, Method::Merge, &sha).unwrap_err(), "forgeNoPermission");
        }

        #[test]
        fn says_why_it_could_not_ask() {
            let empty = Fake::new("nothing");
            let missing = Cli::with_path(forge(Service::Gitlab, "gitlab.com", "ada/engine"), empty.dir.clone().into_os_string()).unwrap().list().unwrap_err();
            assert_eq!((missing.code, missing.params["tool"].as_str()), ("forgeNotInstalled", "glab"));
            // A program in a folder that depends on where the app is doesn't count.
            let relative = Cli::with_path(forge(Service::Github, "github.com", "ada/engine"), ".:bin".into()).unwrap();
            assert_eq!(relative.list().unwrap_err(), "forgeNotInstalled");

            for (name, exit, text, code) in [
                ("out", 4, "To get started with GitHub CLI, please run:  gh auth login", "forgeSignedOut"),
                ("offline", 1, "error connecting to api.github.com", "forgeNoNetwork"),
                ("limit", 1, "HTTP 403: API rate limit exceeded", "forgeRateLimited"),
                ("unknown", 1, "GraphQL: Could not resolve to a Repository with the name 'ada/engine'.", "forgeNoRepo"),
            ] {
                let fake = Fake::new(name).fails("*", exit, text);
                let error = fake.github().list().unwrap_err();
                assert_eq!((error.code, error.text()), (code, text));
            }
            let chatty = Fake::new("chatty").says("*", "Welcome to gh!");
            assert_eq!(chatty.github().list().unwrap_err(), "forgeBadAnswer");
        }

        #[test]
        fn does_not_wait_for_ever_nor_for_an_answer() {
            let fake = Fake::new("slow").runs("*", "sleep 30 & sleep 30");
            let mut cli = fake.github();
            cli.read_limit = Duration::from_millis(300);
            let started = Instant::now();
            assert_eq!(cli.list().unwrap_err(), "forgeTimeout");
            assert!(started.elapsed() < Duration::from_secs(10));

            let asks = Fake::new("asks").runs("*", "read answer || echo \"[]\"; [ \"$GH_PROMPT_DISABLED$GLAB_NO_PROMPT\" = 1true ] || exit 1");
            assert!(asks.github().list().unwrap().pulls.is_empty());
        }

        #[test]
        fn a_checkout_can_be_undone() {
            let d = repo("forge-checkout");
            write(&d, "f.txt", "base\n");
            stage_all(&d).unwrap();
            commit(&d, "base", false).unwrap();
            git(&d, &["switch", "-q", "-c", "theirs"]).unwrap();
            write(&d, "local.env", "theirs\n");
            stage_all(&d).unwrap();
            commit(&d, "theirs", false).unwrap();
            git(&d, &["switch", "-q", "main"]).unwrap();
            // Git writes over an ignored file without asking.
            write(&d, ".git/info/exclude", "local.env\n");
            write(&d, "local.env", "mine\n");
            let fake = Fake::new("checkout")
                // In the folder of the repository, as gh would.
                .runs("'pr checkout 7 -R github.com/ada/engine --branch grace/fix'", "git switch -q -c grace/fix theirs")
                .fails("'pr checkout 8 -R github.com/ada/engine --branch fix'", 1, "error: Your local changes to the following files would be overwritten by checkout:\n\tf.txt")
                .runs("'mr checkout 9 -R https://gitlab.example.com/group/sub/engine --branch theirs'", "git switch -q theirs");
            let cli = fake.github();
            recorded(&d, Action::CheckoutPull { number: 7 }, || cli.checkout(&d, 7, "grace/fix", None)).unwrap();
            assert_eq!(git(&d, &["branch", "--show-current"]).unwrap(), "grace/fix");
            let undo = crate::undo::last(&d).unwrap().unwrap();
            assert_eq!((undo.kind, undo.subject.as_deref()), ("checkout", Some("#7")));
            crate::undo::undo(&d, undo.id).unwrap();
            assert_eq!(git(&d, &["branch", "--format", "%(refname:short)"]).unwrap(), "main\ntheirs");
            assert_eq!(std::fs::read_to_string(Path::new(&d).join("local.env")).unwrap(), "mine\n");

            assert_eq!(cli.checkout(&d, 8, "fix", None).unwrap_err(), "localChanges");
            assert_eq!(cli.checkout(&d, 7, "--detach", None).unwrap_err(), "badName");
            fake.gitlab().checkout(&d, 9, "theirs", None).unwrap();
            assert_eq!(git(&d, &["branch", "--show-current"]).unwrap(), "theirs");
        }

        #[test]
        fn a_checkout_that_fails_after_switching_can_be_undone() {
            let d = repo("forge-halfway");
            write(&d, "f.txt", "base\n");
            stage_all(&d).unwrap();
            commit(&d, "base", false).unwrap();
            git(&d, &["switch", "-q", "-c", "fix"]).unwrap();
            write(&d, "local.env", "theirs\n");
            stage_all(&d).unwrap();
            commit(&d, "mine, not in the pull request", false).unwrap();
            git(&d, &["switch", "-q", "main"]).unwrap();
            write(&d, ".git/info/exclude", "local.env\n");
            write(&d, "local.env", "mine\n");
            let fake = Fake::new("halfway").runs("'pr checkout 7 '*", "git checkout -q fix; echo 'fatal: Not possible to fast-forward, aborting.' >&2; exit 1");
            let error = recorded(&d, Action::CheckoutPull { number: 7 }, || fake.github().checkout(&d, 7, "fix", None)).unwrap_err();
            assert_eq!((error.code, error.params["branch"].as_str()), ("forgeCheckoutHalfway", "fix"));
            let local = || std::fs::read_to_string(Path::new(&d).join("local.env")).unwrap();
            assert_eq!(local(), "theirs\n");
            crate::undo::undo(&d, crate::undo::last(&d).unwrap().unwrap().id).unwrap();
            assert_eq!((git(&d, &["branch", "--show-current"]).unwrap().as_str(), local().as_str()), ("main", "mine\n"));
        }

        /// A repository with the pull request 7 in a server, on a branch named "fix".
        fn served(name: &str, attributes: &str, file: &str) -> (String, String) {
            let server = repo(&format!("{name}-server"));
            write(&server, ".gitattributes", attributes);
            write(&server, "f.txt", "base\n");
            stage_all(&server).unwrap();
            commit(&server, "base", false).unwrap();
            let d = repo(name);
            git(&d, &["pull", "-q", &server, "main"]).unwrap();
            git(&server, &["switch", "-q", "-c", "pull"]).unwrap();
            write(&server, "asset.bin", file);
            write(&server, "f.txt", "pull\n");
            stage_all(&server).unwrap();
            commit(&server, "pull", false).unwrap();
            git(&server, &["update-ref", "refs/pull/7/head", "HEAD"]).unwrap();
            (d, server)
        }

        #[test]
        fn a_hook_that_fails_after_switching_is_only_a_warning() {
            let (d, server) = served("forge-hook", "", "x\n");
            let fake = Fake::new("hook").runs("'pr checkout 7 '*", "git checkout -q -b fix FETCH_HEAD; echo 'the hook says no' >&2; exit 1");
            let checkout = || recorded(&d, Action::CheckoutPull { number: 7 }, || fake.github().checkout(&d, 7, "fix", Some(&server)));
            let follow = crate::submodules::following(&d, checkout).unwrap();
            assert_eq!((follow.notes[0].code, follow.notes[0].text()), ("hookFailed", "the hook says no"));
            assert!(crate::undo::last(&d).unwrap().is_some());
        }

        #[test]
        fn files_in_lfs_do_not_stop_it_halfway() {
            let pointer = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 5\n", "a".repeat(64));
            let (d, server) = served("forge-lfs", "*.bin filter=lfs\n", &pointer);
            for (key, value) in [("clean", "no-such-git-lfs clean"), ("smudge", "no-such-git-lfs smudge"), ("required", "true")] {
                git(&d, &["config", &format!("filter.lfs.{key}"), value]).unwrap();
            }
            // `git lfs` is there or not; what the filter runs isn't. So say that it isn't.
            git(&d, &["config", "alias.lfs", "!exit 1"]).unwrap();
            if git(&d, &["lfs", "version"]).is_ok() {
                return; // This computer has the real one.
            }
            let fake = Fake::new("lfs").runs("'pr checkout 7 '*", "git checkout -q -b fix FETCH_HEAD");
            let checkout = || recorded(&d, Action::CheckoutPull { number: 7 }, || fake.github().checkout(&d, 7, "fix", Some(&server)));
            let follow = crate::submodules::following(&d, checkout).unwrap();
            assert_eq!(follow.lfs.map(|l| (l.files, l.download)), Some((1, false)));
            assert_eq!(std::fs::read_to_string(Path::new(&d).join("asset.bin")).unwrap(), pointer);
            assert_eq!(std::fs::read_to_string(Path::new(&d).join("f.txt")).unwrap(), "pull\n");
        }

        #[test]
        fn brings_the_commits_where_it_can_be_cancelled() {
            let server = repo("forge-server");
            write(&server, "f.txt", "base\n");
            stage_all(&server).unwrap();
            commit(&server, "base", false).unwrap();
            git(&server, &["update-ref", "refs/pull/7/head", "HEAD"]).unwrap();
            let d = repo("forge-brings");
            git(&d, &["remote", "add", "home", &server]).unwrap();
            let fake = Fake::new("brings").runs("'pr checkout 7 '*", "git switch -q -c fix FETCH_HEAD");
            let cli = fake.github();
            let out = crate::progress::tracked("pull-cancelled", |_| {}, || {
                assert!(crate::progress::cancel("pull-cancelled"));
                cli.checkout(&d, 7, "fix", Some("home"))
            });
            assert_eq!((out.unwrap_err().code, fake.log()), ("cancelled", String::new()));
            let out = crate::progress::tracked("pull-brought", |_| {}, || {
                cli.checkout(&d, 7, "fix", Some("home"))?;
                // From the switch on, it can't be stopped.
                assert!(!crate::progress::cancel("pull-brought"));
                Ok(())
            });
            out.unwrap();
            assert_eq!(git(&d, &["log", "-1", "--format=%s"]).unwrap(), "base");
        }
    }
}
