//! The `PATH` git runs with.
//!
//! An app opened from the Dock, Finder or a Linux launcher gets a minimal `PATH`,
//! without Homebrew or version managers such as nvm. Hooks, `git-lfs`, `gpg` and
//! credential helpers would not be found, although they work in the terminal. So
//! the login shell is asked once, in the background, for the `PATH` it would use.

use std::ffi::OsString;

/// Ask for the `PATH` ahead of time, without holding up the window.
pub fn warm_up() {
    #[cfg(unix)]
    std::thread::spawn(path);
}

/// The `PATH` for git, or `None` to keep the one the app was started with.
pub fn path() -> Option<&'static OsString> {
    #[cfg(unix)]
    {
        static PATH: std::sync::OnceLock<Option<OsString>> = std::sync::OnceLock::new();
        PATH.get_or_init(unix::resolve).as_ref()
    }
    // On Windows every program gets the same PATH, however it was started.
    #[cfg(not(unix))]
    None
}

/// The address with its real host, if it is one that the user's SSH settings call
/// another way, as "git@github.com-work:me/engine" does to use another key.
///
/// Only for the services on the web: for a server of one's own, the name that SSH uses
/// may not be the one of its website.
pub fn real_host(url: String) -> String {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static KNOWN: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);

    let Some(alias) = ssh_host(&url).filter(|host| !is_service(host)).map(str::to_string) else { return url };
    let mut known = KNOWN.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let real = known.get_or_insert_default().entry(alias.clone()).or_insert_with(|| ask_ssh(&alias, &[]).filter(|host| is_service(host)));
    match real {
        // The first time it is there: it comes before the path.
        Some(real) => url.replacen(&alias, real, 1),
        None => url,
    }
}

fn is_service(host: &str) -> bool {
    ["github.com", "ssh.github.com", "gitlab.com", "altssh.gitlab.com", "bitbucket.org", "altssh.bitbucket.org", "codeberg.org"].contains(&host) || host.ends_with(".ghe.com")
}

/// The host of an SSH address, if it can be one and nothing else, such as an option.
fn ssh_host(url: &str) -> Option<&str> {
    let rest = match url.split_once("://") {
        Some(("ssh", rest)) => rest.split('/').next()?,
        Some(_) => return None,
        // host:path, but not a folder: "C:\code", "./a:b".
        None => url.split_once(':').map(|(host, _)| host)?,
    };
    let host = rest.rsplit_once('@').map_or(rest, |(_, host)| host);
    let host = host.split(':').next()?;
    let ok = host.len() > 1 && host.starts_with(|c: char| c.is_ascii_alphanumeric()) && host.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    // `replacen` must find it there, and not in the user's name before it.
    (ok && url.find(host) == Some(host.as_ptr() as usize - url.as_ptr() as usize)).then_some(host)
}

/// What SSH would connect to. `-G` only reads the settings and prints them.
fn ask_ssh(alias: &str, options: &[&str]) -> Option<String> {
    let mut cmd = std::process::Command::new("ssh");
    if let Some(path) = path() {
        cmd.env("PATH", path);
    }
    cmd.arg("-G").args(options).args(["--", alias]);
    let out = crate::forge::output(cmd, None, std::time::Duration::from_secs(2)).ok()?;
    String::from_utf8_lossy(&out.stdout).lines().find_map(|l| l.strip_prefix("hostname ")).map(|host| host.trim().to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_host_of_an_ssh_address() {
        for (url, host) in [
            ("git@github.com-work:me/engine.git", Some("github.com-work")),
            ("work:me/engine", Some("work")),
            ("ssh://git@work:2222/me/engine", Some("work")),
            ("https://work/me/engine", None),
            ("C:\\code\\engine", None),
            ("./a:b", None),
            ("/srv/a:b", None),
            ("-oProxyCommand=x:me/engine", None),
            ("git@-oProxyCommand=x:me/engine", None),
            ("ssh://-oProxyCommand=x/me/engine", None),
            ("work@work:me/engine", None),
        ] {
            assert_eq!(ssh_host(url), host, "{url}");
        }
    }

    #[test]
    fn only_changes_a_nickname() {
        for url in ["git@github.com:me/engine", "https://example.com/me/engine", "git@no-such-nickname.invalid:me/engine"] {
            assert_eq!(real_host(url.into()), url);
        }
    }

    #[cfg(unix)]
    #[test]
    fn asks_ssh_who_a_nickname_is() {
        if std::process::Command::new("ssh").arg("-V").output().is_err() {
            return; // Nothing to ask.
        }
        let file = std::env::temp_dir().join(format!("gitopen-ssh-config-{}", std::process::id()));
        std::fs::write(&file, "Host github.com-work\n  HostName GitHub.com\n  User git\n").unwrap();
        let options = ["-F", file.to_str().unwrap()];
        assert_eq!(ask_ssh("github.com-work", &options).as_deref(), Some("github.com"));
        assert_eq!(ask_ssh("other", &options).as_deref(), Some("other"));
    }
}

#[cfg(unix)]
mod unix {
    use std::ffi::{OsStr, OsString};
    use std::io::Read;
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::os::unix::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    const TIMEOUT: Duration = Duration::from_secs(3);
    // Startup files may print anything, so the answer goes between marks.
    const START: &str = "__GITOPEN_PATH_START__";
    const END: &str = "__GITOPEN_PATH_END__";

    pub fn resolve() -> Option<OsString> {
        // Started from a terminal: the PATH is already the user's, with any changes of that session.
        if std::env::var_os("TERM").is_some() {
            return None;
        }
        let shell = std::env::var_os("SHELL").unwrap_or_else(|| if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/sh" }.into());
        let current = std::env::var_os("PATH").unwrap_or_default();
        Some(match from_shell(&shell, TIMEOUT) {
            Some(path) => join([path.as_os_str(), &current]),
            None => join([current.as_os_str(), &usual_folders()]),
        })
    }

    /// Run the login shell and read its `PATH`. `None` if it fails or takes too long.
    pub fn from_shell(shell: &OsStr, timeout: Duration) -> Option<OsString> {
        let mut child = Command::new(shell)
            .args(["-i", "-l", "-c", &format!("printf '{START}%s{END}' \"$PATH\"")])
            // oh-my-zsh would otherwise stop to ask about updates.
            .env("DISABLE_AUTO_UPDATE", "true")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            // Its own group, so whatever the startup files launch can be stopped with it.
            .process_group(0)
            .spawn()
            .ok()?;
        let mut stdout = child.stdout.take()?;
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut seen, mut buf) = (Vec::new(), [0; 4096]);
            // Stop at the mark, not at the end of the output: a background program
            // started by the shell can keep the pipe open.
            while let Ok(n) = stdout.read(&mut buf) {
                if n == 0 {
                    break;
                }
                seen.extend_from_slice(&buf[..n]);
                if let Some(path) = between_marks(&seen) {
                    let _ = tx.send(path);
                    break;
                }
            }
        });
        let path = rx.recv_timeout(timeout).ok();
        // SAFETY: `kill` only takes numbers; the group is the one created above and
        // its leader has not been waited for yet, so the id cannot have been reused.
        unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
        let _ = child.wait();
        path.filter(|p| !p.is_empty())
    }

    fn between_marks(out: &[u8]) -> Option<OsString> {
        let find = |text: &[u8], mark: &str| text.windows(mark.len()).position(|w| w == mark.as_bytes());
        let rest = &out[find(out, START)? + START.len()..];
        Some(OsString::from_vec(rest[..find(rest, END)?].to_vec()))
    }

    fn usual_folders() -> OsString {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let mut dirs: Vec<PathBuf> = ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/usr/bin", "/bin"].iter().map(PathBuf::from).collect();
        dirs.extend(home.iter().flat_map(|h| [h.join(".local/bin"), h.join("bin")]));
        dirs.retain(|d| d.is_dir());
        std::env::join_paths(dirs).unwrap_or_default()
    }

    /// One `PATH` after another, keeping the first of each repeated folder.
    fn join<const N: usize>(paths: [&OsStr; N]) -> OsString {
        let mut dirs: Vec<&Path> = Vec::new();
        for dir in paths.into_iter().flat_map(|p| p.as_bytes().split(|b| *b == b':')) {
            let dir = Path::new(OsStr::from_bytes(dir));
            // An empty entry means the current folder: never run programs from a repository.
            if dir.is_absolute() && !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
        std::env::join_paths(dirs).unwrap_or_default()
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Instant;

        fn shell(name: &str, body: &str) -> PathBuf {
            let file = std::env::temp_dir().join(format!("gitopen-shell-{name}-{}", std::process::id()));
            std::fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            file
        }

        #[test]
        fn reads_the_path_among_other_output() {
            // "$4" is the command a login shell gets after -i -l -c.
            let sh = shell("noisy", "echo Welcome; PATH=/from/rc:/usr/bin; sleep 30 & eval \"$4\"; echo bye");
            let started = Instant::now();
            assert_eq!(from_shell(sh.as_os_str(), Duration::from_secs(5)).unwrap(), "/from/rc:/usr/bin");
            assert!(started.elapsed() < Duration::from_secs(4), "waited for a background program");
        }

        #[test]
        fn gives_up_on_a_shell_that_hangs_or_fails() {
            let started = Instant::now();
            assert!(from_shell(shell("slow", "sleep 30").as_os_str(), Duration::from_millis(300)).is_none());
            assert!(started.elapsed() < Duration::from_secs(5));
            assert!(from_shell(shell("broken", "exit 1").as_os_str(), Duration::from_secs(5)).is_none());
            assert!(from_shell(OsStr::new("/does/not/exist"), Duration::from_secs(5)).is_none());
        }

        #[test]
        fn joins_without_repeats_or_relative_folders() {
            assert_eq!(join([OsStr::new("/a:/b"), OsStr::new("/b::.:/c")]), "/a:/b:/c");
        }
    }
}
