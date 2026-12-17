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
