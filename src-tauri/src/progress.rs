//! Git commands that can take long: they say how far along they are, and can be
//! cancelled with everything they started.
//!
//! A command of the interface runs inside `tracked`. From there on, `git` reports to
//! it and stops when it is cancelled, without the functions in between knowing.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Output};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError, mpsc};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::error::Result;
use crate::locks::{self, Locks};
use crate::ops::{finish, git_command, no_git};

/// Ten times a second is as much as anyone can read.
const GAP: Duration = Duration::from_millis(100);
const TICK: Duration = Duration::from_millis(50);
/// What a cancelled git gets to delete its temporary files and locks.
const MERCY: Duration = Duration::from_secs(3);
/// How long to wait for more output once git has ended. Something it left running,
/// such as a shared ssh connection, can keep its output open for hours.
const TAIL: Duration = Duration::from_millis(500);

pub const CANCELLED: &str = "cancelled";

#[derive(Serialize, Clone, PartialEq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// Git's own name for what it is doing, such as "Receiving objects".
    pub phase: String,
    /// `None` while git doesn't know how much there is.
    pub percent: Option<u8>,
    pub count: u64,
    /// Size and speed as git writes them: "1.20 MiB | 3.00 MiB/s".
    pub transfer: Option<String>,
    pub cancellable: bool,
}

// --- Operations --------------------------------------------------------------

struct Operation {
    state: Mutex<State>,
    send: Box<dyn Fn(Progress) + Send + Sync>,
}

#[derive(Default)]
struct State {
    cancelled: Option<Instant>,
    /// What is running now must not be left halfway.
    locked: bool,
    group: Option<Group>,
    throttle: Throttle,
}

static RUNNING: LazyLock<Mutex<HashMap<String, Arc<Operation>>>> = LazyLock::new(Default::default);

thread_local! {
    static CURRENT: RefCell<Option<Arc<Operation>>> = const { RefCell::new(None) };
}

fn hold<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn current() -> Option<Arc<Operation>> {
    CURRENT.with_borrow(Clone::clone)
}

/// Run `work` as the operation `id`, which `cancel` can stop.
pub fn tracked<T>(id: &str, send: impl Fn(Progress) + Send + Sync + 'static, work: impl FnOnce() -> Result<T>) -> Result<T> {
    // On drop, so a panic doesn't leave the thread, which is used again, inside this operation.
    struct Leave<'a>(&'a str);
    impl Drop for Leave<'_> {
        fn drop(&mut self) {
            CURRENT.set(None);
            hold(&RUNNING).remove(self.0);
        }
    }
    let op = Arc::new(Operation { state: Mutex::default(), send: Box::new(send) });
    let _leave = Leave(id);
    hold(&RUNNING).insert(id.to_string(), op.clone());
    CURRENT.set(Some(op));
    work()
}

/// Stop an operation and every process it started. False if it has already ended, or
/// is at a step that can't be left halfway.
pub fn cancel(id: &str) -> bool {
    let Some(op) = hold(&RUNNING).get(id).cloned() else { return false };
    let mut state = hold(&op.state);
    if state.locked {
        return false;
    }
    state.cancelled.get_or_insert_with(Instant::now);
    if let Some(group) = &state.group {
        group.stop();
    }
    true
}

/// From here on the current operation can't be cancelled. Fails if it already was, so
/// what comes next never starts.
pub fn no_way_back() -> Result<()> {
    set_locked(true)
}

/// Run a step that can't be cancelled in an operation that can.
pub fn in_one_go<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    set_locked(true)?;
    let out = work();
    set_locked(false)?;
    out
}

fn set_locked(locked: bool) -> Result<()> {
    let Some(op) = current() else { return Ok(()) };
    {
        let mut state = hold(&op.state);
        if state.cancelled.is_some() {
            return Err(CANCELLED.into());
        }
        state.locked = locked;
        state.throttle.waiting = None;
    }
    (op.send)(Progress { cancellable: !locked, ..Progress::default() });
    Ok(())
}

/// `ops::git` for what can take long. Commands that have it need `--progress`.
pub fn git(dir: &str, args: &[&str]) -> Result<String> {
    let locks = Locks::of(dir);
    let mut cmd = git_command(dir);
    // Git LFS only says how far along it is in a terminal, unless told to.
    cmd.env("GIT_LFS_FORCE_PROGRESS", "1");
    cmd.args(["-c", locks::PIDS]).args(args);
    let out = run(cmd);
    if current().is_some_and(|op| hold(&op.state).cancelled.is_some()) {
        locks.clear();
    }
    finish(out?)
}

pub fn run(mut cmd: Command) -> Result<Output> {
    let op = current().unwrap_or_else(|| Arc::new(Operation { state: Mutex::default(), send: Box::new(|_| {}) }));
    Group::prepare(&mut cmd);
    let mut child = {
        // Held while it starts: a `cancel` comes either before it or once it can be stopped.
        let mut state = hold(&op.state);
        if state.cancelled.is_some() {
            return Err(CANCELLED.into());
        }
        let child = cmd.spawn().map_err(no_git)?;
        state.group = Some(Group::of(&child));
        child
    };

    // One thread each: git stops if either fills up while the other is being read.
    let (tx, rx) = mpsc::channel();
    read(child.stdout.take(), tx.clone(), Chunk::Out);
    read(child.stderr.take(), tx, Chunk::Err);

    // Git LFS writes its progress in the first one.
    let (mut stdout, mut messages) = (Messages::default(), Messages::default());
    let (mut ended, mut closed) = (false, false);
    let mut heard = Instant::now();
    loop {
        match rx.recv_timeout(TICK) {
            Ok(chunk) => {
                heard = Instant::now();
                let progress = match chunk {
                    Chunk::Out(bytes) => stdout.feed(&bytes),
                    Chunk::Err(bytes) => messages.feed(&bytes),
                };
                if let Some(progress) = progress {
                    hold(&op.state).throttle.waiting = Some(progress);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                closed = true;
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        let now = Instant::now();
        let (due, cancelled) = {
            let mut state = hold(&op.state);
            let due = state.throttle.due(now).map(|p| Progress { cancellable: !state.locked, ..p });
            (due, state.cancelled)
        };
        if let Some(progress) = due {
            (op.send)(progress);
        }
        if !ended && has_ended(&mut child) {
            ended = true;
            heard = now;
        }
        let done = match cancelled {
            None => ended && (closed || now - heard >= TAIL),
            // Its children may still be deleting their files.
            Some(at) => (ended && closed) || now - at >= MERCY,
        };
        if done {
            break;
        }
    }

    let cancelled = {
        let mut state = hold(&op.state);
        // Out of reach of `cancel` before the process is waited for: after that, its
        // number may belong to another one.
        let group = state.group.take();
        if state.cancelled.is_some() {
            if let Some(group) = group {
                group.kill();
            }
            let _ = child.kill();
        }
        state.cancelled.is_some()
    };
    let status = child.wait()?;
    if cancelled && !status.success() {
        return Err(CANCELLED.into());
    }
    Ok(Output { status, stdout: stdout.finish(), stderr: messages.finish() })
}

enum Chunk {
    Out(Vec<u8>),
    Err(Vec<u8>),
}

fn read(pipe: Option<impl Read + Send + 'static>, tx: mpsc::Sender<Chunk>, chunk: fn(Vec<u8>) -> Chunk) {
    let Some(mut pipe) = pipe else { return };
    std::thread::spawn(move || {
        let mut buf = [0; 8192];
        loop {
            match pipe.read(&mut buf) {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Ok(n) if n > 0 && tx.send(chunk(buf[..n].to_vec())).is_ok() => {}
                _ => break,
            }
        }
    });
}

#[derive(Default)]
struct Throttle {
    waiting: Option<Progress>,
    sent: Option<Instant>,
}

impl Throttle {
    /// The latest progress, if it is time to send it.
    fn due(&mut self, now: Instant) -> Option<Progress> {
        if self.sent.is_some_and(|sent| now - sent < GAP) {
            return None;
        }
        let progress = self.waiting.take()?;
        self.sent = Some(now);
        Some(progress)
    }
}

// --- What git says -----------------------------------------------------------

/// Git's messages, with its progress taken out: what is left is what it says
/// without `--progress`.
#[derive(Default)]
struct Messages {
    line: Vec<u8>,
    kept: Vec<u8>,
}

impl Messages {
    /// The latest progress in `bytes`, if there is any.
    fn feed(&mut self, bytes: &[u8]) -> Option<Progress> {
        let mut latest = None;
        for &byte in bytes {
            // Only now it is known not to be the "\r\n" of a program of Windows.
            if byte != b'\n' && self.line.last() == Some(&b'\r') {
                self.end_line(true);
            }
            self.line.push(byte);
            if matches!(byte, b'\r' | b'\n') {
                latest = parse(&String::from_utf8_lossy(&self.line)).or(latest);
            }
            if byte == b'\n' {
                self.end_line(false);
            }
        }
        latest
    }

    fn finish(mut self) -> Vec<u8> {
        self.end_line(self.line.last() == Some(&b'\r'));
        self.kept
    }

    /// `rewritten`: it ended in "\r", so the next one goes on top of it.
    fn end_line(&mut self, rewritten: bool) {
        let line = std::mem::take(&mut self.line);
        let text = String::from_utf8_lossy(&line);
        let text = text.strip_prefix("remote: ").unwrap_or(&text).trim_end();
        // A hook may also print "Coverage: 45% (9/20)", and that has to stay.
        let progress = (rewritten || text.ends_with(", done.")) && parse(text).is_some();
        let summary = text.starts_with("Delta compression using ") || (text.starts_with("Total ") && text.contains(" (delta "));
        if !progress && !summary {
            self.kept.extend(line);
        }
    }
}

/// Read "Receiving objects:  45% (9/20), 1.20 MiB | 3.00 MiB/s" or, while the total is
/// unknown, "Enumerating objects: 9". Either can end in ", done.".
fn parse(line: &str) -> Option<Progress> {
    let line = line.strip_prefix("remote: ").unwrap_or(line);
    let (phase, rest) = line.split_once(':')?;
    let mut parts = rest.trim().split(", ");
    let amount = parts.next()?;
    let (percent, count) = match amount.split_once("% (") {
        Some((percent, of)) => {
            let (done, total) = of.strip_suffix(')')?.split_once('/')?;
            total.parse::<u64>().ok()?;
            (Some(percent.parse::<u8>().ok()?.min(100)), done.parse().ok()?)
        }
        None => (None, amount.parse().ok()?),
    };
    // Git LFS writes "1.2 MB | 3.0 MB/s".
    let transfer = parts.find(|p| p.contains("iB") || p.contains(" bytes") || p.contains(" | ")).map(str::to_string);
    (!phase.trim().is_empty()).then(|| Progress { phase: phase.trim().to_string(), percent, count, transfer, cancellable: true })
}

// --- Processes ---------------------------------------------------------------

#[cfg(unix)]
use unix::{Group, has_ended};
#[cfg(windows)]
use windows::{Group, has_ended};

#[cfg(unix)]
mod unix {
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command};

    /// Git and what it starts (`ssh`, `git-remote-https`, hooks), as a process group.
    pub struct Group(i32);

    impl Group {
        /// A session of its own, not only a group: opened from a terminal, a group in the
        /// background that asks for a password there (ssh does) stops forever.
        pub fn prepare(cmd: &mut Command) {
            // SAFETY: `setsid` is safe to call between fork and exec.
            unsafe {
                cmd.pre_exec(|| if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
            }
        }

        pub fn of(child: &Child) -> Self {
            Self(child.id() as i32)
        }

        pub fn stop(&self) {
            self.signal(libc::SIGTERM);
        }

        pub fn kill(&self) {
            self.signal(libc::SIGKILL);
        }

        fn signal(&self, signal: i32) {
            // SAFETY: `kill` only takes numbers. The group's leader has not been waited for
            // while this exists, so the number is still its own.
            unsafe { libc::kill(-self.0, signal) };
        }
    }

    /// Whether the process has ended, without letting go of its number as `try_wait` does.
    pub fn has_ended(child: &mut Child) -> bool {
        // SAFETY: an all-zero `siginfo_t` is valid, and `waitid` only writes to it.
        unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            let result = libc::waitid(libc::P_PID, child.id() as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT);
            result == 0 && info.si_signo != 0
        }
    }
}

#[cfg(windows)]
mod windows {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::{Child, Command};

    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};

    /// Git and what it starts (`ssh`, `git-remote-https`, hooks), as a job.
    pub struct Group(Option<OwnedHandle>);

    impl Group {
        pub fn prepare(_: &mut Command) {}

        /// Git has only just been created, long before it can start anything: everything
        /// it starts is born inside the job. Closing the job doesn't end what is in it.
        pub fn of(child: &Child) -> Self {
            // SAFETY: the job has no name or attributes, and its handle is closed only by its owner.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Self(None);
                }
                let job = OwnedHandle::from_raw_handle(job);
                AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle());
                Self(Some(job))
            }
        }

        /// Windows has no gentle way to end a program without windows.
        pub fn stop(&self) {
            if let Some(job) = &self.0 {
                // SAFETY: the handle is open while this exists.
                unsafe { TerminateJobObject(job.as_raw_handle(), 1) };
            }
        }

        pub fn kill(&self) {
            self.stop();
        }
    }

    pub fn has_ended(child: &mut Child) -> bool {
        // The open handle keeps the process's number.
        matches!(child.try_wait(), Ok(Some(_)))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::ops::{self, git as plain, tests::{repo, write}};
    use crate::worktree::working_status;
    use std::net::{TcpListener, TcpStream};
    use std::path::{Path, PathBuf};

    fn at(phase: &str, percent: Option<u8>, count: u64, transfer: Option<&str>) -> Option<Progress> {
        Some(Progress { phase: phase.into(), percent, count, transfer: transfer.map(str::to_string), cancellable: true })
    }

    #[test]
    fn reads_the_progress_of_git() {
        for (line, expected) in [
            ("Receiving objects:  45% (9/20), 1.20 MiB | 3.00 MiB/s\r", at("Receiving objects", Some(45), 9, Some("1.20 MiB | 3.00 MiB/s"))),
            ("Receiving objects: 100% (20/20), 812 bytes | 812.00 KiB/s, done.\n", at("Receiving objects", Some(100), 20, Some("812 bytes | 812.00 KiB/s"))),
            ("Resolving deltas:   0% (0/51)\r", at("Resolving deltas", Some(0), 0, None)),
            ("Updating files:  12% (120/1000)\r", at("Updating files", Some(12), 120, None)),
            ("remote: Counting objects:  88% (45/51)        \r", at("Counting objects", Some(88), 45, None)),
            ("remote: Enumerating objects: 454, done.        \n", at("Enumerating objects", None, 454, None)),
            ("Enumerating objects: 17\r", at("Enumerating objects", None, 17, None)),
            ("Receiving objects: 17, 2.00 MiB | 1.00 MiB/s\r", at("Receiving objects", None, 17, Some("2.00 MiB | 1.00 MiB/s"))),
            ("Filtrando contenido: 50% (1/2)\r", at("Filtrando contenido", Some(50), 1, None)),
            ("fatal: early EOF\n", None),
            ("   0946b4c..2869464  main       -> origin/main\n", None),
            ("ssh: connect to host example.com port 22: Operation timed out\n", None),
            ("\r", None),
            (": 5\r", None),
            ("Downloading LFS objects:  50% (1/2), 1.2 MB | 3.0 MB/s   \r", at("Downloading LFS objects", Some(50), 1, Some("1.2 MB | 3.0 MB/s"))),
            ("Uploading LFS objects: 100% (2/2), 5 B | 0 B/s, done.\n", at("Uploading LFS objects", Some(100), 2, Some("5 B | 0 B/s"))),
        ] {
            assert_eq!(parse(line), expected, "{line:?}");
        }
    }

    #[test]
    fn takes_the_progress_out_of_the_messages() {
        let text = "Enumerating objects: 5, done.\nCounting objects:  50% (1/2)\rCounting objects: 100% (2/2)\rCounting objects: 100% (2/2), done.\n\
            Delta compression using up to 8 threads\nTotal 3 (delta 1), reused 0 (delta 0), pack-reused 0 (from 0)\n\
            remote: Resolving deltas: 100% (1/1)        \rremote: Resolving deltas: 100% (1/1), done.        \n\
            remote: Coverage: 45% (9/20)        \nCoverage: 45% (9/20)\r\nFailed: 5\nTotal 3 errors\n\
            To /srv/r.git\n ! [rejected]        main -> main (fetch first)\nReceiving objects:  10% (1/10)\rfatal: early EOF";
        let left = "remote: Coverage: 45% (9/20)        \nCoverage: 45% (9/20)\r\nFailed: 5\nTotal 3 errors\n\
            To /srv/r.git\n ! [rejected]        main -> main (fetch first)\nfatal: early EOF";
        // However the pipe cuts it.
        for size in [1, 7, 64, text.len()] {
            let mut messages = Messages::default();
            let seen: Vec<Progress> = text.as_bytes().chunks(size).filter_map(|c| messages.feed(c)).collect();
            assert_eq!(String::from_utf8(messages.finish()).unwrap(), left, "{size}");
            assert_eq!(seen.last().unwrap().percent, Some(10));
        }
        // As soon as it is there, without waiting for the next line.
        assert_eq!(Messages::default().feed(b"Writing objects: 10% (1/10)\r").unwrap().percent, Some(10));
        // Not text.
        let mut messages = Messages::default();
        messages.feed(b"caf\xe9\n");
        assert_eq!(messages.finish(), b"caf\xe9\n");
    }

    #[test]
    fn sends_ten_a_second_and_always_the_latest() {
        let (start, mut throttle) = (Instant::now(), Throttle::default());
        let mut sent = Vec::new();
        // One every 5 ms, for a second.
        for i in 0..200 {
            throttle.waiting = at("Receiving objects", None, i, None);
            sent.extend(throttle.due(start + Duration::from_millis(5 * i)).map(|p| p.count));
        }
        assert_eq!(sent, [0, 20, 40, 60, 80, 100, 120, 140, 160, 180]);
        // The last one isn't lost if nothing comes after it.
        assert_eq!(throttle.due(start + Duration::from_secs(1)).unwrap().count, 199);
        assert_eq!(throttle.due(start + Duration::from_secs(9)), None);
    }

    /// A folder for a test, and in it a remote with some files and a commit.
    fn remote(name: &str) -> (PathBuf, String) {
        let source = repo(&format!("progress-{name}"));
        for i in 0..40 {
            write(&source, &format!("{i}.txt"), format!("{i}\n").repeat(50 + i));
        }
        ops::stage_all(&source).unwrap();
        ops::commit(&source, "files", false).unwrap();
        let base = std::env::temp_dir().join(format!("gitopen-progress-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let bare = base.join("remote.git");
        plain(&source, &["clone", "-q", "--bare", "--no-local", ".", bare.to_str().unwrap()]).unwrap();
        // With a scheme, or git copies the files without any progress.
        let path = bare.to_str().unwrap().replace('\\', "/");
        let url = format!("file://{}{path}", if path.starts_with('/') { "" } else { "/" });
        (base, url)
    }

    fn clone_of(base: &Path, url: &str, name: &str) -> String {
        let d = base.join(name).to_str().unwrap().to_string();
        ops::clone(url, &d).unwrap();
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false")] {
            plain(&d, &["config", key, value]).unwrap();
        }
        d
    }

    fn change(dir: &str, file: &str, message: &str) {
        write(dir, file, format!("{message}\n"));
        ops::stage_all(dir).unwrap();
        ops::commit(dir, message, false).unwrap();
    }

    #[test]
    fn follows_real_commands_and_leaves_their_errors_alone() {
        let (base, url) = remote("real");
        let seen = Arc::new(Mutex::new(Vec::new()));
        let follow = |work: &dyn Fn() -> Result<String>| {
            let log = seen.clone();
            hold(&seen).clear();
            let out = tracked("real", move |p| hold(&log).push(p), work);
            (out, hold(&seen).iter().map(|p| p.phase.clone()).collect::<Vec<_>>())
        };
        let d = base.join("a b").to_str().unwrap().to_string();
        let (out, phases) = follow(&|| ops::clone(&url, &d));
        out.unwrap();
        assert!(phases.iter().any(|p| !p.is_empty()), "{phases:?}");

        let (a, b) = (clone_of(&base, &url, "a"), clone_of(&base, &url, "b"));
        change(&a, "new.txt", "from a");
        let (out, phases) = follow(&|| ops::push(&a, false));
        out.unwrap();
        assert!(phases.iter().any(|p| !p.is_empty()), "{phases:?}");

        change(&b, "other.txt", "from b");
        let (out, _) = follow(&|| ops::push(&b, false));
        let error = out.unwrap_err();
        assert_eq!(error, "pushRejected");
        assert_eq!(error, plain(&b, &["push"]).unwrap_err());
        let (out, _) = follow(&|| ops::pull(&b, "ff").map(|_| String::new()));
        assert_eq!(out.unwrap_err(), "diverged");
        assert_eq!(ops::clone(&format!("{url}x"), &d).unwrap_err().code, "", "the folder is not empty");
        assert!(base.join("a b/0.txt").exists());
    }

    /// With several remotes, `git fetch --all` says nothing about its progress.
    #[test]
    fn fetches_every_remote() {
        let (base, url) = remote("remotes");
        let d = clone_of(&base, &url, "a");
        for (name, url) in [("two", url.as_str()), ("gone", "file:///does/not/exist"), ("skipped", "file:///nor/this"), ("last", &url)] {
            ops::add_remote(&d, name, url).unwrap();
        }
        plain(&d, &["config", "remote.skipped.skipFetchAll", "yes"]).unwrap();
        let error = ops::fetch(&d).unwrap_err();
        assert!(error.text().starts_with("gone: ") && !error.text().contains("nor/this"), "{error}");
        let refs = plain(&d, &["for-each-ref", "--format=%(refname)", "refs/remotes"]).unwrap();
        assert!(refs.contains("refs/remotes/two/main") && refs.contains("refs/remotes/last/main"));
        ops::remove_remote(&d, "gone").unwrap();
        ops::fetch(&d).unwrap();
    }

    #[test]
    fn reads_both_outputs_at_once() {
        let d = repo("progress-noisy");
        let script = "alias.noise=!i=0; while [ $i -lt 9000 ]; do echo 0123456789; echo 'error: 0123456789' >&2; i=$((i+1)); done; exit 3";
        let mut cmd = git_command(&d);
        cmd.args(["-c", script, "noise"]);
        let out = run(cmd).unwrap();
        assert_eq!((out.status.code(), out.stdout.len(), out.stderr.len()), (Some(3), 9000 * 11, 9000 * 18));
    }

    /// A remote that accepts the connection and then says nothing.
    pub(crate) struct Silent {
        pub url: String,
        calls: mpsc::Receiver<TcpStream>,
    }

    impl Silent {
        pub fn new() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/r.git", listener.local_addr().unwrap());
            let (tx, calls) = mpsc::channel();
            std::thread::spawn(move || listener.incoming().flatten().try_for_each(|s| tx.send(s)));
            Self { url, calls }
        }

        /// Run `work`, cancel it once it is waiting for this remote, and check that the
        /// program that was waiting (a child of git) is gone.
        pub fn cancels<T: Send + 'static>(&self, id: &'static str, work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
            let running = std::thread::spawn(move || tracked(id, |_| {}, work));
            let mut call = self.calls.recv_timeout(Duration::from_secs(30)).expect("git never called");
            let started = Instant::now();
            assert!(cancel(id));
            let out = running.join().unwrap();
            assert!(started.elapsed() < Duration::from_secs(10), "took {:?}", started.elapsed());
            // The end of the connection: whoever had it open no longer exists.
            call.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut buf = [0; 4096];
            loop {
                match call.read(&mut buf) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(e) if matches!(e.kind(), std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted) => break,
                    Err(e) => panic!("{id}: still connected ({e})"),
                }
            }
            assert!(!cancel(id), "it has ended");
            out
        }
    }

    #[test]
    fn a_cancelled_clone_deletes_only_what_it_made() {
        let silent = Silent::new();
        let base = std::env::temp_dir().join(format!("gitopen-progress-cancel-clone-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("empty")).unwrap();
        std::fs::create_dir_all(base.join("full")).unwrap();
        std::fs::write(base.join("full/mine.txt"), "mine").unwrap();
        std::fs::write(base.join("beside.txt"), "mine").unwrap();

        for (name, stays) in [("new", false), ("empty", true)] {
            let (url, dest) = (silent.url.clone(), base.join(name).to_str().unwrap().to_string());
            assert_eq!(silent.cancels("clone", move || ops::clone(&url, &dest)).unwrap_err(), CANCELLED);
            assert_eq!(base.join(name).exists(), stays, "{name}");
        }
        assert_eq!(std::fs::read_dir(base.join("empty")).unwrap().count(), 0);
        // This one is never even started.
        assert!(ops::clone(&silent.url, base.join("full").to_str().unwrap()).is_err());
        assert_eq!(std::fs::read_to_string(base.join("full/mine.txt")).unwrap(), "mine");
        assert!(base.join("beside.txt").exists());
        // Nor does one that fails leave a folder behind.
        assert!(ops::clone("file:///does/not/exist", base.join("failed").to_str().unwrap()).is_err());
        assert!(!base.join("failed").exists());
    }

    #[test]
    fn cancels_a_fetch_a_pull_and_a_push() {
        let silent = Silent::new();
        let (base, url) = remote("cancel-sync");
        let d = clone_of(&base, &url, "a");
        change(&d, "0.txt", "mine");
        write(&d, "1.txt", "not committed\n");
        plain(&d, &["remote", "set-url", "origin", &silent.url]).unwrap();
        let head = plain(&d, &["rev-parse", "HEAD"]).unwrap();
        type Work = fn(&str) -> Result<String>;
        let cases: [(&str, Work); 4] = [
            ("fetch", ops::fetch),
            ("pull", |d| ops::pull(d, "merge").map(|_| String::new())),
            ("pull-rebase", |d| ops::pull(d, "rebase").map(|_| String::new())),
            ("push", |d| ops::push(d, false)),
        ];
        for (id, work) in cases {
            let dir = d.clone();
            assert_eq!(silent.cancels(id, move || work(&dir)).unwrap_err(), CANCELLED, "{id}");
            let status = working_status(&d).unwrap();
            assert_eq!((status.state, status.unstaged.len()), ("clean", 1));
            assert_eq!(plain(&d, &["rev-parse", "HEAD"]).unwrap(), head);
            assert!(!Path::new(&d).join(".git/index.lock").exists());
        }
    }

    #[test]
    fn a_cancelled_operation_starts_nothing_else() {
        let d = repo("progress-late");
        let out = tracked("late", |_| {}, || {
            assert!(cancel("late"));
            assert_eq!(git(&d, &["tag", "-l"]).unwrap_err(), CANCELLED);
            assert_eq!(in_one_go(|| -> Result<()> { panic!("started") }).unwrap_err(), CANCELLED);
            no_way_back()
        });
        assert_eq!(out.unwrap_err(), CANCELLED);
        let out = tracked("locked", |_| {}, || {
            in_one_go(|| Ok(assert!(!cancel("locked"))))?;
            no_way_back()?;
            assert!(!cancel("locked"));
            git(&d, &["status"])
        });
        out.unwrap();
        assert!(!cancel("locked") && !cancel("nobody"));
        // The thread is out of it: what comes next runs.
        git(&d, &["status"]).unwrap();
    }

    #[cfg(unix)]
    mod unix {
        use super::*;

        fn pids(file: &Path) -> Vec<i32> {
            std::fs::read_to_string(file).unwrap_or_default().lines().filter_map(|l| l.parse().ok()).collect()
        }

        fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
            let started = Instant::now();
            while !ready() {
                assert!(started.elapsed() < Duration::from_secs(20), "{what}");
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        fn exists(pid: i32) -> bool {
            unsafe { libc::kill(pid, 0) == 0 }
        }

        /// Also an ssh that won't hear of ending, with children of its own.
        #[test]
        fn leaves_no_process_behind() {
            let d = repo("progress-stubborn");
            let dir = Path::new(&d);
            let file = dir.join("pids");
            write(&d, "ssh.sh", format!("trap '' TERM\nsleep 300 & echo $! >> '{0}'\necho $$ >> '{0}'\nwhile :; do sleep 1; done\n", file.display()));
            plain(&d, &["config", "core.sshCommand", &format!("sh '{}'", dir.join("ssh.sh").display())]).unwrap();
            ops::add_remote(&d, "origin", "ssh://example.invalid/r.git").unwrap();
            let running = std::thread::spawn({
                let d = d.clone();
                move || tracked("stubborn", |_| {}, || ops::fetch(&d))
            });
            wait_for("ssh never started", || pids(&file).len() == 2);
            assert!(pids(&file).into_iter().all(exists));
            assert!(cancel("stubborn"));
            assert_eq!(running.join().unwrap().unwrap_err(), CANCELLED);
            wait_for("something is still running", || !pids(&file).into_iter().any(exists));
        }

        /// A git that has to be killed doesn't delete its locks, and with them there no
        /// other one could fetch.
        #[test]
        fn a_killed_fetch_leaves_no_locks() {
            use std::os::unix::fs::PermissionsExt;
            let (base, url) = remote("killed");
            let d = clone_of(&base, &url, "a");
            let other = clone_of(&base, &url, "b");
            plain(&other, &["switch", "-q", "-c", "new"]).unwrap();
            ops::push(&other, false).unwrap();
            // With the locks taken, its git is stopped: it won't hear of ending.
            let hook = Path::new(&d).join(".git/hooks/reference-transaction");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            std::fs::write(&hook, "#!/bin/sh\n[ $1 = prepared ] || exit 0\nkill -STOP $PPID\ntouch .git/ready\nsleep 60\n").unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
            write(&d, ".git/refs/remotes/origin/mine.lock", "");
            let running = std::thread::spawn({
                let d = d.clone();
                move || tracked("killed", |_| {}, || ops::fetch(&d))
            });
            wait_for("the fetch never got to the branches", || Path::new(&d).join(".git/ready").exists());
            let (locks, pids) = (".git/refs/remotes/origin/new.lock", ".git/refs/remotes/origin/new~pid.lock");
            assert!(Path::new(&d).join(locks).exists());
            let proven = Path::new(&d).join(pids).exists();
            assert!(cancel("killed"));
            assert_eq!(running.join().unwrap().unwrap_err(), CANCELLED);
            std::fs::remove_file(&hook).unwrap();
            assert!(Path::new(&d).join(".git/refs/remotes/origin/mine.lock").exists());
            // An older git doesn't say whose they are.
            if proven {
                ops::fetch(&d).unwrap();
                assert!(plain(&d, &["rev-parse", "origin/new"]).is_ok());
            }
        }

        #[test]
        fn does_not_wait_for_what_git_leaves_running() {
            let d = repo("progress-daemon");
            let started = Instant::now();
            assert_eq!(git(&d, &["-c", "alias.linger=!sleep 15 & echo ready", "linger"]).unwrap(), "ready");
            assert!(started.elapsed() < Duration::from_secs(10));
        }

        /// Once the download is over, joining the changes goes on to the end.
        #[test]
        fn a_pull_can_not_be_cancelled_halfway_through_a_merge() {
            use std::os::unix::fs::PermissionsExt;
            let (base, url) = remote("merge");
            let (a, b) = (clone_of(&base, &url, "a"), clone_of(&base, &url, "b"));
            change(&a, "a.txt", "from a");
            ops::push(&a, false).unwrap();
            change(&b, "b.txt", "from b");
            let hook = Path::new(&b).join(".git/hooks/pre-merge-commit");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            std::fs::write(&hook, "#!/bin/sh\necho $$ > pids\nsleep 1\n").unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let running = std::thread::spawn({
                let (b, seen) = (b.clone(), seen.clone());
                move || tracked("merge", move |p: Progress| hold(&seen).push(p.cancellable), || ops::pull(&b, "merge"))
            });
            wait_for("the merge never started", || !pids(&Path::new(&b).join("pids")).is_empty());
            assert!(!cancel("merge"));
            running.join().unwrap().unwrap();
            assert_eq!(hold(&seen).last(), Some(&false));
            assert_eq!(working_status(&b).unwrap().state, "clean");
            assert!(Path::new(&b).join("a.txt").exists());
        }
    }
}
