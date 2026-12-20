//! Search in the whole history: by message, author, date, file and the text a
//! commit adds or removes. It is a read that runs the user's `git`, because
//! libgit2 has nothing like `git log -S`.
//!
//! A search can take minutes, so its results are handed over as git finds them,
//! and it can be cancelled. Each repository has one at most.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, ChildStdout, ExitStatus};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use git2::Oid;
use serde::{Deserialize, Serialize};

use crate::commits;
use crate::error::{Error, Result};
use crate::git::open;
use crate::history::{self, CommitBrief};
use crate::ops::{finish, git_command};

/// Results handed over at once, at most. Git also waits when this many are unread.
const PAGE: usize = 1000;
/// How long to collect results after the first one.
const GATHER: Duration = Duration::from_millis(80);
/// How long to wait for the first one before answering that there is nothing yet.
const PATIENCE: Duration = Duration::from_secs(1);
/// How often to look whether git has ended, once it has nothing else to say.
const POLL: Duration = Duration::from_millis(5);

/// What to look for. Empty fields don't count, and the rest have to match all at once.
#[derive(Deserialize, Clone, Default)]
#[serde(default)]
pub struct Query {
    pub message: String,
    pub author: String,
    /// Days as `2026-12-31`, both included.
    pub since: String,
    pub until: String,
    /// A file or folder from the root of the repository. With `*` or `?` it is a pattern.
    pub file: String,
    /// Text that a commit adds or removes…
    pub text: String,
    /// …or a regular expression for the lines it changes.
    pub regex: bool,
}

#[derive(Serialize)]
pub struct Found {
    pub commits: Vec<CommitBrief>,
    /// There is nothing else to come.
    pub done: bool,
}

fn day(text: &str) -> Result<&str> {
    let ok = text.len() == 10 && text.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
    // Git would take anything else for today.
    if ok { Ok(text) } else { Err("searchBadDate".into()) }
}

fn pathspec(file: &str) -> String {
    let file = if cfg!(windows) { file.replace('\\', "/") } else { file.to_string() };
    let file = file.trim_start_matches("./").trim_start_matches('/');
    if !file.contains(['*', '?']) {
        return format!(":(top,literal){file}");
    }
    // "[id].tsx" is a common name, so brackets stay literal here too.
    let escaped: String = file.chars().flat_map(|c| matches!(c, '[' | ']' | '\\').then_some('\\').into_iter().chain([c])).collect();
    format!(":(top){escaped}")
}

fn arguments(query: &Query, has_head: bool) -> Result<Vec<String>> {
    let trimmed = |s: &str| Some(s.trim().to_string()).filter(|s| !s.is_empty());
    let (message, author, file) = (trimmed(&query.message), trimmed(&query.author), trimmed(&query.file));
    let mut args: Vec<String> = [
        // Settings of the user that would change the output or refuse a path.
        "-c", "log.showSignature=false", "-c", "log.follow=false",
        "log", "-z", "--format=%H%x00%an%x00%ae%x00%ct%x00%s", "--encoding=UTF-8", "--no-color",
        "--fixed-strings", "--regexp-ignore-case",
    ]
    .map(String::from)
    .to_vec();
    let fixed = args.len();
    if let Some(text) = &message {
        args.push(format!("--grep={text}"));
    }
    if let Some(text) = author {
        args.push(format!("--author={text}"));
    }
    // A day alone would mean that day at this time.
    if !query.since.is_empty() {
        args.push(format!("--since={}T00:00:00", day(&query.since)?));
    }
    if !query.until.is_empty() {
        args.push(format!("--until={}T23:59:59", day(&query.until)?));
    }
    if !query.text.is_empty() {
        args.push(format!("{}{}", if query.regex { "-G" } else { "-S" }, query.text));
    }
    if args.len() == fixed && file.is_none() {
        return Err("searchEmpty".into());
    }
    if file.is_some() {
        // By default git leaves out branches whose changes didn't make it to the end.
        args.push("--full-history".into());
        if message.is_none() {
            // With that, every merge that brought the file would show up too.
            args.push("--no-merges".into());
        }
    }
    args.extend(["--branches", "--remotes", "--tags"].map(String::from));
    if has_head {
        args.push("HEAD".into());
    }
    args.push("--".into());
    args.extend(file.map(|f| pathspec(&f)));
    Ok(args)
}

/// The process of a search.
struct Git {
    child: Mutex<Child>,
    cancelled: AtomicBool,
}

struct Search {
    path: String,
    git: Arc<Git>,
    found: Mutex<Receiver<Result<CommitBrief>>>,
}

static SEARCHES: Mutex<BTreeMap<u64, Arc<Search>>> = Mutex::new(BTreeMap::new());

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Git {
    fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        // It fails if it had already finished.
        let _ = locked(&self.child).kill();
    }

    /// Wait for it to end. The lock is free in between, so `stop` never has to wait for this.
    fn ended(&self) -> std::io::Result<ExitStatus> {
        loop {
            if let Some(status) = locked(&self.child).try_wait()? {
                return Ok(status);
            }
            std::thread::sleep(POLL);
        }
    }
}

/// The next commit, or `None` at the end. A commit with a field that is missing or
/// makes no sense is still a commit.
fn read_commit(out: &mut BufReader<ChildStdout>) -> Option<CommitBrief> {
    let mut field = || {
        let mut bytes = Vec::new();
        out.read_until(0, &mut bytes).ok()?;
        // Without its end, git was stopped halfway.
        (bytes.pop() == Some(0)).then(|| String::from_utf8_lossy(&bytes).into_owned())
    };
    let id = field()?;
    Some(CommitBrief { short_id: id.chars().take(7).collect(), id, author: field()?, email: field()?, time: field()?.parse().ok(), summary: field()? })
}

/// Pass on what git finds, and its error if it fails. Once nobody can ask for the
/// results, sending one more fails and this ends.
fn follow(git: &Git, mut out: BufReader<ChildStdout>, stderr: impl Read + Send + 'static, found: SyncSender<Result<CommitBrief>>) {
    // Apart, or git would stop if it had a lot to complain about.
    let complaints = std::thread::spawn(move || {
        let (mut stderr, mut text) = (stderr, Vec::new());
        let _ = stderr.read_to_end(&mut text);
        text
    });
    while let Some(commit) = read_commit(&mut out) {
        if found.send(Ok(commit)).is_err() {
            git.stop();
            break;
        }
    }
    // If anything is left, git would wait for ever for somebody to read it.
    drop(out);
    let status = git.ended();
    if git.cancelled.load(Ordering::SeqCst) {
        return;
    }
    let stderr = complaints.join().unwrap_or_default();
    let failure = match status {
        Ok(status) => finish(std::process::Output { status, stdout: Vec::new(), stderr }).err(),
        Err(e) => Some(e.into()),
    };
    if let Some(e) = failure {
        let _ = found.send(Err(if e.text().contains("invalid regex") { Error::new("searchBadRegex").detail(e.text()) } else { e }));
    }
}

/// Start a search, and stop the one this repository had. `next` gives its results.
pub fn start(path: &str, query: &Query) -> Result<u64> {
    let has_head = open(path)?.head().is_ok();
    let mut child = git_command(path).args(arguments(query, has_head)?).spawn().map_err(|e| Error::new("gitNotFound").detail(e))?;
    let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let (send, receive) = sync_channel(PAGE);
    let git = Arc::new(Git { child: Mutex::new(child), cancelled: AtomicBool::new(false) });

    static LAST: AtomicU64 = AtomicU64::new(0);
    let id = LAST.fetch_add(1, Ordering::SeqCst) + 1;
    let search = Arc::new(Search { path: path.to_string(), git: git.clone(), found: Mutex::new(receive) });
    let before: Vec<Arc<Search>> = {
        let mut searches = locked(&SEARCHES);
        let ids: Vec<u64> = searches.iter().filter(|(_, s)| s.path == path).map(|(id, _)| *id).collect();
        let before = ids.iter().filter_map(|id| searches.remove(id)).collect();
        searches.insert(id, search);
        before
    };
    // With the registry free: whatever happens to these, the other repositories can search.
    before.iter().for_each(|s| s.git.stop());
    std::thread::spawn(move || follow(&git, BufReader::new(stdout), stderr, send));
    Ok(id)
}

/// The next results. It waits a moment for them, and may come back with none yet.
pub fn next(id: u64) -> Result<Found> {
    let mut commits = Vec::new();
    let Some(search) = locked(&SEARCHES).get(&id).cloned() else {
        return Ok(Found { commits, done: true });
    };
    let found = locked(&search.found);
    let mut until = Instant::now() + PATIENCE;
    let done = loop {
        match found.recv_timeout(until.saturating_duration_since(Instant::now())) {
            _ if search.git.cancelled.load(Ordering::SeqCst) => {
                commits.clear();
                break true;
            }
            Ok(Ok(commit)) => {
                if commits.is_empty() {
                    until = Instant::now() + GATHER;
                }
                commits.push(commit);
                if commits.len() >= PAGE {
                    break false;
                }
            }
            Ok(Err(e)) => {
                locked(&SEARCHES).remove(&id);
                return Err(e);
            }
            Err(RecvTimeoutError::Timeout) => break false,
            Err(RecvTimeoutError::Disconnected) => break true,
        }
    };
    if done {
        locked(&SEARCHES).remove(&id);
    }
    complete(&search.path, &mut commits);
    Ok(Found { commits, done })
}

/// Git gives up on the whole line of an author that isn't well written. What can be told
/// from it is shown here too, as in the graph.
fn complete(path: &str, commits: &mut [CommitBrief]) {
    let mut unknown = commits.iter_mut().filter(|c| c.author.is_empty() || c.time.is_none()).peekable();
    if unknown.peek().is_none() {
        return;
    }
    let Ok(repo) = open(path) else { return };
    for found in unknown {
        if let Some(commit) = Oid::from_str(&found.id).ok().and_then(|id| commits::read(&repo, id).ok()) {
            *found = history::brief(&commit);
        }
    }
}

pub fn cancel(id: u64) {
    let search = locked(&SEARCHES).remove(&id);
    if let Some(search) = search {
        search.git.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::tests::{repo, write};
    use crate::ops::{commit, git, git_stdin, stage_all};

    fn commit_as(d: &str, author: &str, day: &str, message: &str) {
        stage_all(d).unwrap();
        let out = git_command(d)
            .args(["commit", "-q", "--allow-empty", "-m", message, "--author", author, "--date", day])
            .env("GIT_COMMITTER_DATE", format!("{day}T12:00:00"))
            .output()
            .unwrap();
        assert!(out.status.success());
    }

    fn wait_for(id: u64) -> Result<Vec<CommitBrief>> {
        let mut all = Vec::new();
        loop {
            let found = next(id)?;
            all.extend(found.commits);
            if found.done {
                return Ok(all);
            }
        }
    }

    fn search(d: &str, query: Query) -> Vec<String> {
        wait_for(start(d, &query).unwrap()).unwrap().into_iter().map(|c| c.summary).collect()
    }

    fn sample(name: &str) -> String {
        let d = repo(name);
        for folder in ["src", "docs"] {
            std::fs::create_dir(std::path::Path::new(&d).join(folder)).unwrap();
        }
        write(&d, "src/[x].txt", "one\n");
        write(&d, "src/x.txt", "price = 1\n");
        commit_as(&d, "José Núñez <jose@example.com>", "2024-01-10", "Añade \"precios\" 🦤");
        write(&d, "src/x.txt", "price = 2\nit's $HOME `ls` ; -S\n");
        commit_as(&d, "Ada <ada@example.com>", "2024-01-15", "Raise [x] 100% (a|b)");
        write(&d, "docs/ñandú 🦤.md", "café\n");
        commit_as(&d, "José Núñez <jose@example.com>", "2024-02-01", "Docs");
        git(&d, &["checkout", "-q", "-b", "side", "HEAD~1"]).unwrap();
        write(&d, "src/[x].txt", "two\n");
        commit_as(&d, "Ada <ada@example.com>", "2024-02-02", "On the side");
        git(&d, &["checkout", "-q", "main"]).unwrap();
        d
    }

    #[test]
    fn each_filter_and_several_at_once() {
        let d = sample("search");
        let q = Query::default;
        for (query, expected) in [
            (Query { message: "precios\"".into(), ..q() }, vec!["Añade \"precios\" 🦤"]),
            (Query { message: "🦤".into(), ..q() }, vec!["Añade \"precios\" 🦤"]),
            // Nothing in a message is a pattern, and case doesn't matter.
            (Query { message: "raise [X] 100% (a|b)".into(), ..q() }, vec!["Raise [x] 100% (a|b)"]),
            (Query { message: ".*".into(), ..q() }, vec![]),
            (Query { message: "-n1".into(), ..q() }, vec![]),
            (Query { author: "José".into(), ..q() }, vec!["Docs", "Añade \"precios\" 🦤"]),
            (Query { author: "ADA@example".into(), ..q() }, vec!["On the side", "Raise [x] 100% (a|b)"]),
            // Both days count.
            (Query { since: "2024-01-10".into(), until: "2024-01-15".into(), ..q() }, vec!["Raise [x] 100% (a|b)", "Añade \"precios\" 🦤"]),
            (Query { since: "2024-01-16".into(), ..q() }, vec!["On the side", "Docs"]),
            (Query { file: "docs/ñandú 🦤.md".into(), ..q() }, vec!["Docs"]),
            (Query { file: "src/x.txt".into(), ..q() }, vec!["Raise [x] 100% (a|b)", "Añade \"precios\" 🦤"]),
            (Query { file: "src/[x].txt".into(), ..q() }, vec!["On the side", "Añade \"precios\" 🦤"]),
            (Query { file: "/src".into(), ..q() }, vec!["On the side", "Raise [x] 100% (a|b)", "Añade \"precios\" 🦤"]),
            (Query { file: "*.md".into(), ..q() }, vec!["Docs"]),
            (Query { file: "*/[x].t?t".into(), ..q() }, vec!["On the side", "Añade \"precios\" 🦤"]),
            (Query { text: "it's $HOME `ls` ; -S".into(), ..q() }, vec!["Raise [x] 100% (a|b)"]),
            // `-S` counts how many there are: the second commit only changes the line around it.
            (Query { text: "price".into(), ..q() }, vec!["Añade \"precios\" 🦤"]),
            (Query { text: "^price = [0-9]".into(), regex: true, ..q() }, vec!["Raise [x] 100% (a|b)", "Añade \"precios\" 🦤"]),
            (Query { text: "^price = [0-9]".into(), ..q() }, vec![]),
            (Query { text: "price".into(), regex: true, author: "ada".into(), file: "src".into(), since: "2024-01-11".into(), message: "raise".into(), ..q() }, vec!["Raise [x] 100% (a|b)"]),
            (Query { text: "price".into(), regex: true, author: "ada".into(), file: "docs".into(), ..q() }, vec![]),
        ] {
            assert_eq!(search(&d, query.clone()), expected, "{:?}", arguments(&query, true));
        }

        let found = wait_for(start(&d, &Query { message: "docs".into(), ..q() }).unwrap()).unwrap().remove(0);
        assert_eq!((found.author.as_str(), found.email.as_str(), found.id.len(), found.short_id.len()), ("José Núñez", "jose@example.com", 40, 7));
        assert_eq!(found.time.unwrap().to_string(), git(&d, &["log", "-1", "--format=%ct", "main"]).unwrap());
    }

    #[test]
    fn what_cannot_be_searched() {
        let d = sample("search-bad");
        let refused = |query: Query| start(&d, &query).unwrap_err();
        assert!(refused(Query { message: "  ".into(), regex: true, ..Default::default() }) == "searchEmpty");
        assert!(refused(Query { since: "yesterday".into(), ..Default::default() }) == "searchBadDate");
        let failed = wait_for(start(&d, &Query { text: "(".into(), regex: true, ..Default::default() }).unwrap());
        assert!(failed.is_err_and(|e| e == "searchBadRegex"));
    }

    #[test]
    fn empty_and_detached() {
        let d = repo("search-empty");
        let everything = || Query { since: "2000-01-01".into(), ..Default::default() };
        assert!(search(&d, everything()).is_empty());
        write(&d, "a.txt", "a\n");
        stage_all(&d).unwrap();
        commit(&d, "c1", false).unwrap();
        git(&d, &["checkout", "-q", "--detach"]).unwrap();
        git(&d, &["commit", "-q", "--allow-empty", "-m", "loose"]).unwrap();
        assert_eq!(search(&d, everything()).len(), 2);
        // The user's own settings don't get in the way.
        git(&d, &["config", "log.follow", "true"]).unwrap();
        git(&d, &["config", "log.showSignature", "true"]).unwrap();
        git(&d, &["config", "i18n.logOutputEncoding", "ISO-8859-1"]).unwrap();
        assert_eq!(search(&d, Query { file: "a.txt".into(), ..Default::default() }), ["c1"]);
    }

    /// More results than git can write without somebody reading them, so it is still running.
    fn long(name: &str) -> String {
        let d = repo(name);
        let stream: String = (1..=6000).map(|i| format!("commit refs/heads/main\ncommitter Ada <ada@example.com> {} +0000\ndata 5\nc{i:04}\n\n", 1_700_000_000 + i)).collect();
        git_stdin(&d, &["fast-import", "--quiet"], stream.as_bytes()).unwrap();
        d
    }

    fn ended(git: &Git) -> bool {
        let limit = Instant::now() + Duration::from_secs(10);
        while Instant::now() < limit {
            if locked(&git.child).try_wait().unwrap().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    #[test]
    fn comes_in_parts_and_can_be_cancelled() {
        let d = long("search-long");
        let ada = || Query { author: "Ada".into(), ..Default::default() };
        let all = search(&d, ada());
        assert_eq!((all.len(), all[0].as_str(), all[5999].as_str()), (6000, "c6000", "c0001"));

        let id = start(&d, &ada()).unwrap();
        let part = next(id).unwrap();
        assert!(!part.done && !part.commits.is_empty() && part.commits.len() <= PAGE);
        let running = locked(&SEARCHES)[&id].clone();
        assert!(locked(&running.git.child).try_wait().unwrap().is_none());
        cancel(id);
        assert!(ended(&running.git));
        let after = next(id).unwrap();
        assert!(after.done && after.commits.is_empty());
        cancel(id);
    }

    /// Run it apart, so that a deadlock fails instead of hanging the tests.
    fn soon<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || send.send(work()));
        receive.recv_timeout(Duration::from_secs(20)).expect("it is stuck")
    }

    #[test]
    fn a_broken_date_stops_nothing() {
        // Without a date, and with one that fits in no number.
        for (name, committer) in [("search-no-date", "Ada <ada@example.com>"), ("search-huge-date", "Ada <ada@example.com> 99999999999999999999999 +0000")] {
            let d = long(name);
            let tree = git(&d, &["rev-parse", "main^{tree}"]).unwrap();
            let parent = git(&d, &["rev-parse", "main"]).unwrap();
            let text = format!("tree {tree}\nparent {parent}\nauthor Ada <ada@example.com> 1700000000 +0000\ncommitter {committer}\n\nbroken ñ\n");
            let broken = git_stdin(&d, &["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], text.as_bytes()).unwrap();
            git(&d, &["update-ref", "refs/heads/main", &broken]).unwrap();

            let found = soon(move || wait_for(start(&d, &Query { author: "Ada".into(), ..Default::default() }).unwrap()).unwrap());
            assert_eq!((found.len(), found[0].summary.as_str(), found[0].time), (6001, "broken ñ", None), "{name}");
            assert_eq!(found[6000].summary, "c0001");
        }
    }

    /// Whatever git does after its last result, stopping it doesn't have to wait.
    #[cfg(unix)]
    #[test]
    fn nobody_waits_for_a_process_that_goes_on() {
        let mut child = std::process::Command::new("sh")
            .args(["-c", "exec >&-; exec sleep 60"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let process = Arc::new(Git { child: Mutex::new(child), cancelled: AtomicBool::new(false) });
        let (send, receive) = sync_channel(PAGE);
        let following = process.clone();
        std::thread::spawn(move || follow(&following, BufReader::new(stdout), stderr, send));
        std::thread::sleep(Duration::from_millis(300));
        let stopped = process.clone();
        soon(move || stopped.stop());
        assert!(ended(&process));
        assert!(soon(move || receive.recv().is_err()));
    }

    #[test]
    fn a_new_search_stops_the_one_before() {
        let d = long("search-again");
        let first = start(&d, &Query { author: "Ada".into(), ..Default::default() }).unwrap();
        next(first).unwrap();
        let running = locked(&SEARCHES)[&first].clone();
        let second = start(&d, &Query { message: "c0042".into(), ..Default::default() }).unwrap();
        assert!(ended(&running.git));
        // Not even what it had already found.
        assert!(next(first).unwrap().commits.is_empty());
        assert_eq!(wait_for(second).unwrap().iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(), ["c0042"]);
    }
}
