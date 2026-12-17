//! The lock files a git ended by force leaves behind. The next git finds them, takes
//! them for those of another one at work, and refuses to go on.
//!
//! Only those proven to be ours are deleted: they weren't there before, and next to
//! them is the number of a process that no longer exists. Git writes it if asked to
//! (`PIDS`); one too old to know how leaves no proof, so its locks stay.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use git2::Repository;

/// For `git -c`: next to "packed-refs.lock", write who holds it in "packed-refs~pid.lock".
pub const PIDS: &str = "core.lockfilePid=true";
const PID: &str = "~pid.lock";

/// A repository's locks before running git in it.
pub struct Locks {
    /// Shared by its worktrees; its submodules are inside.
    folder: Option<PathBuf>,
    before: HashSet<PathBuf>,
}

impl Locks {
    pub fn of(dir: &str) -> Self {
        let folder = Repository::open(dir).ok().map(|r| r.commondir().to_path_buf());
        let before = folder.iter().flat_map(|f| find(f)).collect();
        Self { folder, before }
    }

    /// Delete the new ones whose process has ended.
    pub fn clear(&self) {
        let Some(folder) = &self.folder else { return };
        // Some process may still be on its way out, and Windows keep its files a moment.
        for _ in 0..10 {
            let pids: Vec<PathBuf> = find(folder).into_iter().filter(|f| !self.before.contains(f) && name(f).ends_with(PID)).collect();
            let left = pids.iter().filter(|pid| !self.clear_one(pid)).count();
            if left == 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn clear_one(&self, pid_file: &Path) -> bool {
        let lock = pid_file.with_file_name(name(pid_file).replace(PID, ".lock"));
        let pid = std::fs::read_to_string(pid_file).ok().and_then(|text| text.trim().strip_prefix("pid ")?.parse().ok());
        if self.before.contains(&lock) || pid.is_none_or(is_alive) {
            return false;
        }
        // The proof goes last, in case the lock can't be deleted yet.
        (!lock.exists() || std::fs::remove_file(&lock).is_ok()) && std::fs::remove_file(pid_file).is_ok()
    }
}

fn name(file: &Path) -> String {
    file.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

fn find(folder: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut folders = vec![folder.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // Links aren't followed. The objects are in up to 256 folders, without locks.
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                if !(folder.ends_with("objects") && name.len() == 2) {
                    folders.push(entry.path());
                }
            } else if name.ends_with(".lock") {
                found.push(entry.path());
            }
        }
    }
    found
}

/// Whether there is a process with that number. Also if there is no telling.
#[cfg(unix)]
fn is_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else { return true };
    // SAFETY: signal 0 only asks.
    pid <= 0 || unsafe { libc::kill(pid, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(windows)]
fn is_alive(pid: u32) -> bool {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, GetLastError, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: the handle is checked before using it, and closed by its owner.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        // Someone still has it open: it exists, but it may have ended.
        let process = OwnedHandle::from_raw_handle(process);
        let mut code = 0;
        GetExitCodeProcess(process.as_raw_handle(), &mut code) == 0 || code == STILL_ACTIVE as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::tests::{repo, write};

    #[test]
    fn deletes_only_new_locks_of_processes_that_ended() {
        let d = repo("locks");
        let mut ended = std::process::Command::new("git").arg("--version").stdout(std::process::Stdio::null()).spawn().unwrap();
        ended.wait().unwrap();
        let (ended_pid, alive) = (format!("pid {}\n", ended.id()), format!("pid {}\n", std::process::id()));
        drop(ended); // Windows keeps the number while the handle is open.
        let lock = |name: &str, pid: Option<&str>| {
            write(&d, &format!(".git/{name}.lock"), "");
            if let Some(pid) = pid {
                write(&d, &format!(".git/{name}~pid.lock"), pid);
            }
        };
        lock("old", Some(&ended_pid));
        lock("older", None);
        let locks = Locks::of(&d);
        // It was there without a number, and has been given one since.
        write(&d, ".git/older~pid.lock", &ended_pid);
        lock("packed-refs", Some(&ended_pid));
        lock("refs/heads/ours", Some(&ended_pid));
        lock("theirs", Some(&alive));
        lock("unknown", None);
        lock("half", Some(""));
        write(&d, ".git/gone~pid.lock", &ended_pid);
        locks.clear();
        let mut left: Vec<String> = find(&Path::new(&d).join(".git")).iter().map(|f| name(f)).collect();
        left.sort();
        assert_eq!(left, ["half.lock", "half~pid.lock", "old.lock", "older.lock", "older~pid.lock", "old~pid.lock", "theirs.lock", "theirs~pid.lock", "unknown.lock"]);
    }
}
