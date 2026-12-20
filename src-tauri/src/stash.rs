//! What a stash holds.

use git2::{Oid, Tree};
use serde::Serialize;

use crate::commits::{self, Commit};
use crate::error::{Error, Result};
use crate::git::{self, FileChange};
use crate::ops;
use crate::undo::{Action, recorded};
use crate::worktree::{open, stash_list};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashDetail {
    pub id: String,
    pub message: String,
    /// Null if it has no date that can be read.
    pub time: Option<i64>,
    /// The commit it was made on.
    pub base: Option<String>,
    pub files: Vec<StashFile>,
}

#[derive(Serialize)]
pub struct StashFile {
    #[serde(flatten)]
    pub change: FileChange,
    /// The commit that shows its change against its first parent: the stash, or
    /// the one it keeps apart for untracked files.
    pub commit: String,
}

pub fn detail(path: &str, id: &str) -> Result<StashDetail> {
    let repo = open(path)?;
    let stash = commits::read(&repo, Oid::from_str(id).map_err(|_| "badCommit")?)?;
    let files_of = |from: Option<&Tree>, commit: &Commit| -> Result<Vec<StashFile>> {
        let files = git::changed_files(&repo, from, &commit.tree(&repo)?)?;
        Ok(files.into_iter().map(|change| StashFile { change, commit: commit.id().to_string() }).collect())
    };

    let parents = stash.parents();
    let mut files = files_of(stash.parent_tree(&repo)?.as_ref(), &stash)?;
    if let Some(untracked) = parents.get(2) {
        files.extend(files_of(None, &commits::read(&repo, *untracked)?)?);
        files.sort_by(|a, b| a.change.path.cmp(&b.change.path));
    }
    Ok(StashDetail {
        id: stash.id().to_string(),
        message: stash.message().trim_end().to_string(),
        time: stash.time(),
        base: parents.first().map(Oid::to_string),
        files,
    })
}

/// Apply, pop or drop a stash. Its number is looked up right before: it changes
/// when anyone, such as a terminal, makes or drops another one.
pub fn act(dir: &str, action: &str, id: &str) -> Result<String> {
    let index = || stash_list(dir)?.into_iter().find(|s| s.id == id).map(|s| s.index).ok_or(Error::new("stashGone"));
    let run = || ops::stash_action(dir, action, index()?);
    if action == "drop" { recorded(dir, Action::DropStash { index: index()? }, run) } else { run() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{git, tests::{repo, write}};
    use crate::undo;
    use crate::worktree::{DiffOpts, DiffSource, file_changed, file_diff};
    use std::path::Path;

    const ODD: &str = "año nuevo [x].txt";

    fn read(d: &str, file: &str) -> Option<String> {
        std::fs::read_to_string(Path::new(d).join(file)).ok()
    }

    fn base(name: &str) -> String {
        let d = repo(name);
        for file in [ODD, "año nuevo x.txt", "deleted.txt", "old.txt"] {
            write(&d, file, format!("{file}\n1\n2\n3\n4\n5\n"));
        }
        ops::stage_all(&d).unwrap();
        ops::commit(&d, "base", false).unwrap();
        d
    }

    fn stashed(d: &str, message: Option<&str>, untracked: bool) -> StashDetail {
        ops::stash_save(d, message, untracked).unwrap();
        detail(d, &stash_list(d).unwrap()[0].id).unwrap()
    }

    fn list(s: &StashDetail) -> Vec<(&str, &str, Option<&str>)> {
        s.files.iter().map(|f| (f.change.status, f.change.path.as_str(), f.change.old_path.as_deref())).collect()
    }

    /// As the command does it.
    fn restore(d: &str, f: &StashFile) -> Result<()> {
        let file = f.change.path.clone();
        undo::recorded(d, Action::Discard { files: vec![file.clone()] }, || ops::restore_file(d, &f.commit, &file))
    }

    fn undo_it(d: &str) {
        undo::undo(d, undo::last(d).unwrap().expect("something to undo").id).unwrap();
    }

    #[test]
    fn a_stash_without_untracked_files() {
        let d = base("stash-tracked");
        write(&d, ODD, "changed\n");
        std::fs::remove_file(Path::new(&d).join("deleted.txt")).unwrap();
        git(&d, &["mv", "old.txt", "new.txt"]).unwrap();
        let s = stashed(&d, Some("my changes"), false);
        assert_eq!(s.message, "On main: my changes");
        assert_eq!(s.base, Some(git(&d, &["rev-parse", "HEAD"]).unwrap()));
        assert_eq!(list(&s), [("modified", ODD, None), ("deleted", "deleted.txt", None), ("renamed", "new.txt", Some("old.txt"))]);
        assert!(s.files.iter().all(|f| f.commit == s.id));
        let diff = file_diff(&d, DiffSource::Commit, ODD, Some(&s.files[0].commit), None, DiffOpts::default()).unwrap();
        assert_eq!((diff.additions, diff.deletions), (1, 6));
    }

    #[test]
    fn a_stash_with_untracked_files() {
        let d = base("stash-untracked");
        write(&d, "old.txt", "changed\n");
        write(&d, "nuevo [1].txt", "new\n");
        let s = stashed(&d, None, true);
        assert!(s.message.starts_with("WIP on main: "));
        assert_eq!(list(&s), [("added", "nuevo [1].txt", None), ("modified", "old.txt", None)]);
        assert_ne!(s.files[0].commit, s.id);
        let diff = file_diff(&d, DiffSource::Commit, "nuevo [1].txt", Some(&s.files[0].commit), None, DiffOpts::default()).unwrap();
        assert_eq!((diff.additions, diff.deletions), (1, 0));

        // Only untracked files.
        write(&d, "alone.txt", "new\n");
        assert_eq!(list(&stashed(&d, None, true)), [("added", "alone.txt", None)]);
    }

    #[test]
    fn restores_one_file_and_goes_back() {
        let d = base("stash-restore");
        write(&d, ODD, "stashed\n");
        write(&d, "new [x].txt", "stashed\n");
        std::fs::remove_file(Path::new(&d).join("deleted.txt")).unwrap();
        let s = stashed(&d, None, true);
        let file = |name: &str| s.files.iter().find(|f| f.change.path == name).unwrap();

        // Over local changes, staged and not. The index stays as it is, and so does
        // the file that its name would match as a pattern.
        write(&d, ODD, "staged\n");
        ops::stage(&d, &[ODD.into()]).unwrap();
        write(&d, ODD, "mine\n");
        assert!(file_changed(&d, ODD).unwrap());
        assert!(!file_changed(&d, "año nuevo x.txt").unwrap());
        let others = read(&d, "año nuevo x.txt");
        restore(&d, file(ODD)).unwrap();
        assert_eq!(read(&d, ODD).unwrap(), "stashed\n");
        assert_eq!(git(&d, &["show", &format!(":{ODD}")]).unwrap(), "staged");
        assert_eq!(read(&d, "año nuevo x.txt"), others);
        undo_it(&d);
        assert_eq!(read(&d, ODD).unwrap(), "mine\n");

        // An untracked one, over nothing and over another.
        assert!(!file_changed(&d, "new [x].txt").unwrap());
        restore(&d, file("new [x].txt")).unwrap();
        assert_eq!(read(&d, "new [x].txt").unwrap(), "stashed\n");
        undo_it(&d);
        assert_eq!(read(&d, "new [x].txt"), None);
        write(&d, "new [x].txt", "mine\n");
        assert!(file_changed(&d, "new [x].txt").unwrap());
        restore(&d, file("new [x].txt")).unwrap();
        undo_it(&d);
        assert_eq!(read(&d, "new [x].txt").unwrap(), "mine\n");
        // It isn't left in the index.
        assert!(!git(&d, &["ls-files"]).unwrap().contains("new"));

        // One the stash deleted.
        restore(&d, file("deleted.txt")).unwrap();
        assert_eq!(read(&d, "deleted.txt"), None);
        undo_it(&d);
        assert!(read(&d, "deleted.txt").unwrap().starts_with("deleted.txt\n"));
        assert_eq!(stash_list(&d).unwrap().len(), 1);

        assert!(ops::restore_file(&d, "HEAD", ODD).is_err_and(|e| e == "badCommit"));
    }

    /// Everything on disk, to see that nothing was touched.
    fn on_disk(d: &str) -> Vec<(String, Option<String>)> {
        let mut out: Vec<_> = git(d, &["ls-files", "-z", "--cached", "--others"]).unwrap().split('\0').map(|f| (f.to_string(), read(d, f))).collect();
        out.sort();
        out
    }

    fn refuses(d: &str, f: &StashFile, obstacle: &str) {
        let before = on_disk(d);
        let undo = undo::last(d).unwrap().map(|u| u.id);
        assert_eq!(restore(d, f).unwrap_err(), crate::error::Error::new("fileInTheWay").with("path", obstacle));
        assert_eq!(on_disk(d), before);
        assert_eq!(undo::last(d).unwrap().map(|u| u.id), undo);
    }

    #[test]
    fn restoring_never_takes_away_what_is_in_its_place() {
        let d = base("stash-in-the-way");
        std::fs::create_dir_all(Path::new(&d).join("notes/deep")).unwrap();
        for file in ["notes/b.txt", "notes/deep/c.txt", "data"] {
            write(&d, file, "stashed\n");
        }
        let s = stashed(&d, None, true);
        let file = |name: &str| s.files.iter().find(|f| f.change.path == name).unwrap();
        let _ = std::fs::remove_dir_all(Path::new(&d).join("notes"));

        // A file where its folder goes, and a folder where it goes.
        write(&d, "notes", "mine\n");
        std::fs::create_dir(Path::new(&d).join("data")).unwrap();
        refuses(&d, file("data"), "data");
        write(&d, "data/mine.txt", "mine\n");
        refuses(&d, file("notes/b.txt"), "notes");
        refuses(&d, file("notes/deep/c.txt"), "notes");
        refuses(&d, file("data"), "data");
        // It would be no use asking whether to replace it.
        assert!(!file_changed(&d, "data").unwrap());

        // A link to a folder is not the folder.
        #[cfg(unix)]
        {
            std::fs::remove_file(Path::new(&d).join("notes")).unwrap();
            std::os::unix::fs::symlink("data", Path::new(&d).join("notes")).unwrap();
            refuses(&d, file("notes/b.txt"), "notes");
            assert!(read(&d, "data/b.txt").is_none());
        }

        // With nothing in the way, it works.
        std::fs::remove_file(Path::new(&d).join("notes")).unwrap();
        restore(&d, file("notes/b.txt")).unwrap();
        assert_eq!(read(&d, "notes/b.txt").unwrap(), "stashed\n");
    }

    #[test]
    fn acts_on_the_stash_it_was_asked_for() {
        let d = base("stash-by-id");
        let stash = |text: &str| {
            write(&d, "old.txt", text);
            stashed(&d, Some(text.trim()), false).id
        };
        let names = || stash_list(&d).unwrap().into_iter().map(|s| s.message.replace("On main: ", "")).collect::<Vec<_>>();
        let (first, second) = (stash("first\n"), stash("second\n"));
        // As if a terminal had made it while the dialog was open.
        stash("newer\n");

        act(&d, "drop", &second).unwrap();
        assert_eq!(names(), ["newer", "first"]);
        undo_it(&d);
        assert_eq!(names(), ["newer", "second", "first"]);
        act(&d, "apply", &first).unwrap();
        assert_eq!(read(&d, "old.txt").unwrap(), "first\n");
        git(&d, &["checkout", "-q", "--", "old.txt"]).unwrap();
        act(&d, "pop", &second).unwrap();
        assert_eq!((names(), read(&d, "old.txt").unwrap()), (vec!["newer".into(), "first".into()], "second\n".into()));

        for action in ["apply", "pop", "drop"] {
            assert_eq!(act(&d, action, &second).unwrap_err(), "stashGone");
        }
        assert_eq!(names(), ["newer", "first"]);
        assert_eq!(act(&d, "clear", &first).unwrap_err(), "badAction");
    }

    #[test]
    fn an_ignored_file_also_counts_as_changed() {
        let d = base("stash-ignored");
        write(&d, "debug.log", "mine\n");
        write(&d, ".gitignore", "*.log\n");
        assert!(file_changed(&d, "debug.log").unwrap());
    }
}
