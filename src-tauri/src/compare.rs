//! What differs between two branches, tags or commits.

use git2::{Commit, ErrorCode, Oid, Repository, Sort};
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::git::{self, FileChange};
use crate::history::{self, CommitBrief};
use crate::worktree::{err, open};

const MAX_COMMITS: usize = 500;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    /// What `to` brings since it left `from`, as `git diff from...to`.
    Contribution,
    /// Both as they are now, as `git diff from..to`.
    Direct,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    /// What was done, which is not what was asked if there is no common ancestor.
    pub mode: Mode,
    pub from: CommitBrief,
    pub to: CommitBrief,
    pub ancestor: Option<String>,
    /// The commit the files are compared against: `from`, or the common ancestor.
    pub base: String,
    /// Commits that `to` has and `from` doesn't.
    pub added: Commits,
    /// The other way round. Always empty when seeing only what `to` brings.
    pub removed: Commits,
    pub files: Vec<FileChange>,
}

/// Newest first.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Commits {
    pub list: Vec<CommitBrief>,
    /// True when there are more than the ones in the list.
    pub truncated: bool,
}

fn commit<'r>(repo: &'r Repository, rev: &str) -> Result<Commit<'r>> {
    Ok(repo.revparse_single(rev).and_then(|o| o.peel_to_commit()).map_err(|_| "badCommit")?)
}

fn commits_between(repo: &Repository, from: Oid, to: Oid) -> Result<Commits> {
    let mut walk = repo.revwalk().map_err(err)?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME).map_err(err)?;
    walk.push(to).map_err(err)?;
    walk.hide(from).map_err(err)?;
    let mut out = Commits::default();
    for id in walk {
        if out.list.len() == MAX_COMMITS {
            out.truncated = true;
            break;
        }
        out.list.push(history::brief(&repo.find_commit(id.map_err(err)?).map_err(err)?));
    }
    Ok(out)
}

/// Two commits with the oldest first: the one the other descends from or, if they
/// are on different branches, the one made before. The graph can't tell, since it
/// may not have them.
pub fn older_first(path: &str, a: &str, b: &str) -> Result<[String; 2]> {
    let repo = open(path)?;
    let (a, b) = (commit(&repo, a)?, commit(&repo, b)?);
    let swap = if repo.graph_descendant_of(b.id(), a.id()).map_err(err)? {
        false
    } else {
        repo.graph_descendant_of(a.id(), b.id()).map_err(err)? || a.time().seconds() > b.time().seconds()
    };
    let (a, b) = (a.id().to_string(), b.id().to_string());
    Ok(if swap { [b, a] } else { [a, b] })
}

pub fn compare(path: &str, from: &str, to: &str, mode: Mode) -> Result<Comparison> {
    let repo = open(path)?;
    let (from, to) = (commit(&repo, from)?, commit(&repo, to)?);
    let ancestor = match repo.merge_base(from.id(), to.id()) {
        Ok(id) => Some(id),
        Err(e) if e.code() == ErrorCode::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let (mode, base) = match (mode, ancestor) {
        (Mode::Contribution, Some(id)) => (Mode::Contribution, repo.find_commit(id).map_err(err)?),
        _ => (Mode::Direct, from.clone()),
    };
    let removed = if mode == Mode::Direct { commits_between(&repo, to.id(), from.id())? } else { Commits::default() };
    Ok(Comparison {
        mode,
        from: history::brief(&from),
        to: history::brief(&to),
        ancestor: ancestor.map(|id| id.to_string()),
        base: base.id().to_string(),
        added: commits_between(&repo, from.id(), to.id())?,
        removed,
        files: git::changed_files(&repo, Some(&base.tree().map_err(err)?), &to.tree().map_err(err)?)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{self, git, tests::{repo, write}};
    use crate::worktree::{DiffOpts, DiffSource, file_diff, file_sides};

    fn save(d: &str, file: &str, text: &str) -> String {
        write(d, file, text);
        ops::stage_all(d).unwrap();
        ops::commit(d, file, false).unwrap()
    }

    fn names(commits: &Commits) -> Vec<&str> {
        commits.list.iter().map(|c| c.summary.as_str()).collect()
    }

    fn files(c: &Comparison) -> Vec<(&str, &str, Option<&str>)> {
        c.files.iter().map(|f| (f.status, f.path.as_str(), f.old_path.as_deref())).collect()
    }

    const TEXT: &str = "one\ntwo\nthree\nfour\nfive\nsix\n";

    /// "feature" renames and edits a file and adds another; main adds one meanwhile.
    fn diverged(name: &str) -> String {
        let d = repo(name);
        save(&d, "old name.txt", TEXT);
        git(&d, &["switch", "-q", "-c", "feature"]).unwrap();
        git(&d, &["mv", "old name.txt", "año [x].txt"]).unwrap();
        save(&d, "año [x].txt", &TEXT.replace("six", "SIX"));
        save(&d, "feature.txt", "feature\n");
        git(&d, &["switch", "-q", "main"]).unwrap();
        save(&d, "main.txt", "main\n");
        d
    }

    #[test]
    fn what_a_branch_brings() {
        let d = diverged("compare-brings");
        let c = compare(&d, "refs/heads/main", "refs/heads/feature", Mode::Contribution).unwrap();
        assert_eq!(c.mode, Mode::Contribution);
        assert_eq!(c.ancestor.as_ref(), Some(&c.base));
        assert_eq!(c.base, git(&d, &["merge-base", "main", "feature"]).unwrap());
        assert_eq!(names(&c.added), ["feature.txt", "año [x].txt"]);
        assert!(c.removed.list.is_empty() && !c.added.truncated);
        // Nothing about main.txt: it isn't the branch's.
        assert_eq!(files(&c), [("renamed", "año [x].txt", Some("old name.txt")), ("added", "feature.txt", None)]);
        assert_eq!((c.files[0].additions, c.files[0].deletions), (1, 1));

        let diff = file_diff(&d, DiffSource::Compare, "año [x].txt", Some(&c.to.id), Some(&c.base), DiffOpts::default()).unwrap();
        assert_eq!(diff.old_path.as_deref(), Some("old name.txt"));
        assert_eq!((diff.additions, diff.deletions, diff.filtered), (1, 1, false));
        let sides = file_sides(&d, DiffSource::Compare, "año [x].txt", Some(&c.to.id), Some(&c.base)).unwrap();
        assert_eq!(sides.old.as_deref(), Some(TEXT));
        assert!(file_diff(&d, DiffSource::Compare, "feature.txt", Some(&c.to.id), None, DiffOpts::default()).is_err_and(|e| e == "badCommit"));
    }

    #[test]
    fn the_direct_difference() {
        let d = diverged("compare-direct");
        git(&d, &["tag", "-a", "v1", "-m", "v1", "main"]).unwrap();
        let c = compare(&d, "refs/tags/v1", "refs/heads/feature", Mode::Direct).unwrap();
        assert_eq!(c.base, git(&d, &["rev-parse", "main"]).unwrap());
        assert_eq!(names(&c.added), ["feature.txt", "año [x].txt"]);
        assert_eq!(names(&c.removed), ["main.txt"]);
        assert_eq!(files(&c), [
            ("renamed", "año [x].txt", Some("old name.txt")),
            ("added", "feature.txt", None),
            ("deleted", "main.txt", None),
        ]);

        // The other way round, and against itself.
        let back = compare(&d, "feature", "v1", Mode::Direct).unwrap();
        assert_eq!((names(&back.added), names(&back.removed)), (names(&c.removed), names(&c.added)));
        let same = compare(&d, "main", "main", Mode::Contribution).unwrap();
        assert!(same.added.list.is_empty() && same.files.is_empty());
        assert!(compare(&d, "main", "nothing", Mode::Direct).is_err_and(|e| e == "badCommit"));
    }

    #[test]
    fn the_oldest_goes_first() {
        let d = repo("compare-older");
        let at = |message: &str, time: i64| {
            let date = format!("@{time} +0000");
            let out = ops::git_command(&d).args(["commit", "-q", "--allow-empty", "-m", message]).env("GIT_COMMITTER_DATE", &date).output().unwrap();
            assert!(out.status.success());
            git(&d, &["rev-parse", "HEAD"]).unwrap()
        };
        let base = at("base", 2_000);
        // Its clock was wrong: the ancestor counts, not the date.
        let early = at("child with an earlier date", 1_000);
        git(&d, &["switch", "-q", "-c", "side", &base]).unwrap();
        let side = at("side", 3_000);
        // No branch has it any more, so no graph does.
        git(&d, &["switch", "-q", "--detach"]).unwrap();
        let lost = at("lost", 4_000);
        git(&d, &["switch", "-q", "main"]).unwrap();

        for (old, new) in [(&base, &early), (&base, &side), (&early, &side), (&side, &lost), (&early, &lost)] {
            let expected = [old.clone(), new.clone()];
            assert_eq!(older_first(&d, old, new).unwrap(), expected);
            assert_eq!(older_first(&d, new, old).unwrap(), expected);
        }
        assert!(older_first(&d, &base, "nope").is_err_and(|e| e == "badCommit"));
    }

    #[test]
    fn without_a_common_ancestor_only_the_direct_difference() {
        let d = diverged("compare-orphan");
        git(&d, &["switch", "-q", "--orphan", "pages"]).unwrap();
        save(&d, "index.html", "hello\n");
        let c = compare(&d, "main", "pages", Mode::Contribution).unwrap();
        assert_eq!((c.mode, c.ancestor), (Mode::Direct, None));
        assert_eq!(names(&c.added), ["index.html"]);
        assert_eq!(names(&c.removed), ["main.txt", "old name.txt"]);
        assert_eq!(c.files.len(), 3);
    }

    #[test]
    fn a_long_list_of_commits_stops() {
        let d = repo("compare-long");
        let base = save(&d, "a.txt", "a\n");
        let tree = git(&d, &["rev-parse", "HEAD^{tree}"]).unwrap();
        let r = open(&d).unwrap();
        let (who, tree) = (r.signature().unwrap(), r.find_tree(Oid::from_str(&tree).unwrap()).unwrap());
        for i in 0..=MAX_COMMITS {
            let parent = r.head().unwrap().peel_to_commit().unwrap();
            r.commit(Some("HEAD"), &who, &who, &i.to_string(), &tree, &[&parent]).unwrap();
        }
        let c = compare(&d, &base, "main", Mode::Contribution).unwrap();
        assert!(c.added.truncated);
        assert_eq!((c.added.list.len(), c.added.list[0].summary.as_str()), (MAX_COMMITS, "500"));
    }
}
