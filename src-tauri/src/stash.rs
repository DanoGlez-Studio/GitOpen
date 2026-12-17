//! What a stash holds.

use git2::{Oid, Tree};
use serde::Serialize;

use crate::error::Result;
use crate::git::{self, FileChange};
use crate::worktree::{err, open};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashDetail {
    pub id: String,
    pub message: String,
    pub time: i64,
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
    let stash = repo.find_commit(Oid::from_str(id).map_err(|_| "badCommit")?).map_err(err)?;
    let files_of = |from: Option<&Tree>, commit: &git2::Commit| -> Result<Vec<StashFile>> {
        let files = git::changed_files(&repo, from, &commit.tree().map_err(err)?)?;
        Ok(files.into_iter().map(|change| StashFile { change, commit: commit.id().to_string() }).collect())
    };

    let base = stash.parent(0).ok();
    let mut files = files_of(base.as_ref().and_then(|b| b.tree().ok()).as_ref(), &stash)?;
    if let Ok(untracked) = stash.parent(2) {
        files.extend(files_of(None, &untracked)?);
        files.sort_by(|a, b| a.change.path.cmp(&b.change.path));
    }
    Ok(StashDetail {
        id: stash.id().to_string(),
        message: stash.message().unwrap_or("").trim_end().to_string(),
        time: stash.time().seconds(),
        base: base.map(|b| b.id().to_string()),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{self, git, tests::{repo, write}};
    use crate::undo::{self, Action};
    use crate::worktree::{DiffOpts, DiffSource, file_changed, file_diff, stash_list};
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

    #[test]
    fn an_ignored_file_also_counts_as_changed() {
        let d = base("stash-ignored");
        write(&d, "debug.log", "mine\n");
        write(&d, ".gitignore", "*.log\n");
        assert!(file_changed(&d, "debug.log").unwrap());
    }
}
