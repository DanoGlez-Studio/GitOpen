//! The history as the graph shows it, in pages.
//!
//! Sorting the commits takes most of the time, and needs all of them, so their
//! order is worked out once and kept here, next to the state of the graph's
//! layout: each page goes on where the previous one ended, and gives the same
//! rows as reading everything at once.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use git2::{ErrorCode, ObjectType, Oid, Reference, Repository, Sort};
use serde::{Deserialize, Serialize};

use crate::commits::{self, Hidden};
use crate::error::Result;
use crate::git::open;
use crate::graph::{GraphBuilder, GraphRow};
use crate::trees;

/// How many repositories keep their state. The rest are worked out again.
const KEPT: usize = 6;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RefLabel {
    pub name: String,
    /// "head" | "local" | "remote" | "tag"
    pub kind: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRow {
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub author: String,
    pub email: String,
    /// Seconds since the Unix epoch. Null if the commit has no date that can be read.
    pub time: Option<i64>,
    pub parents: Vec<String>,
    pub refs: Vec<RefLabel>,
    pub graph: GraphRow,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitLog {
    pub commits: Vec<CommitRow>,
    /// How many commits there are, loaded or not.
    pub total: usize,
    /// The branches and tags that can't be shown, by their full name: what they point
    /// to is missing or damaged.
    pub broken: Vec<String>,
    /// `refs_state` when the order was worked out: the next pages need it.
    pub refs: String,
}

/// Which branches the graph shows, by their full name (`refs/heads/main`).
/// The ones that no longer exist don't count.
#[derive(Deserialize, Clone, Default, PartialEq, Debug)]
#[serde(default)]
pub struct RefFilter {
    /// Only these, if there are any.
    pub only: Vec<String>,
    pub hidden: Vec<String>,
}

struct Ref {
    name: String,
    commit: Oid,
}

/// Every reference as it is now, and a fingerprint of them.
struct Refs {
    state: String,
    /// Null without commits.
    head: Option<Oid>,
    /// The full name of the current branch, if HEAD is on one.
    branch: Option<String>,
    /// Branches, remote branches and tags, by name: their order decides the one of the graph.
    list: Vec<Ref>,
    broken: Vec<String>,
}

/// The branches and tags that libgit2 skips because their file can't be read, such as one
/// that a power cut left empty. They don't go in the state of the references: when one
/// breaks or is fixed, it goes or comes there.
fn unreadable(repo: &Repository, refs: &Refs) -> Vec<String> {
    let mut files = Vec::new();
    for folder in ["refs/heads", "refs/remotes", "refs/tags"] {
        ref_files(&repo.commondir().join(folder), folder, &mut files);
    }
    let known: HashSet<&str> = refs.list.iter().map(|r| r.name.as_str()).collect();
    // One that isn't there was deleted meanwhile.
    files.retain(|name| !known.contains(name.as_str()) && Reference::is_valid_name(name) && repo.find_reference(name).is_err_and(|e| e.code() != ErrorCode::NotFound));
    files
}

/// The names of the references that have a file of their own in a folder.
fn ref_files(folder: &Path, name: &str, out: &mut Vec<String>) {
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let name = format!("{name}/{}", entry.file_name().to_string_lossy());
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            ref_files(&entry.path(), &name, out);
        } else {
            out.push(name);
        }
    }
}

fn read_refs(repo: &mut Repository) -> Result<Refs> {
    let mut seen = Vec::new();
    let (mut list, mut broken) = (Vec::new(), Vec::new());
    for r in repo.references()?.flatten() {
        let Ok(name) = r.name().map(str::to_string) else { continue };
        let target = r.target().map(|t| t.to_string()).or_else(|| r.symbolic_target().ok().flatten().map(str::to_string));
        seen.push(format!("{name} {}", target.unwrap_or_default()));
        if r.is_branch() || r.is_remote() || r.is_tag() {
            // Annotated tags point at a tag object: what counts is the commit behind it.
            match commits::of_ref(repo, &r) {
                Ok(Some(commit)) => list.push(Ref { name, commit }),
                Ok(None) => {}
                Err(_) => broken.push(name),
            }
        }
    }
    seen.sort();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    broken.sort();
    // With the object back, the references are the same but the history isn't.
    seen.extend(broken.iter().map(|name| format!("broken {name}")));

    let head = commits::head_ref(repo)?;
    let branch = head.as_ref().filter(|h| h.is_branch()).and_then(|h| h.name().ok().map(str::to_string));
    // Without it there is nothing to compare the files with, and it would look like a new repository.
    let head = head.map(|h| commits::of_ref(repo, &h)).transpose()?.flatten();
    let unborn = repo.find_reference("HEAD").ok().and_then(|h| h.symbolic_target().ok().flatten().map(str::to_string));
    seen.push(format!("HEAD {head:?} {unborn:?}"));
    // The branches that other worktrees are on can't be used here.
    seen.extend(trees::fingerprint(repo));
    // `refs/stash` is only the last one.
    let _ = repo.stash_foreach(|_, _, id| {
        seen.push(format!("stash {id}"));
        true
    });

    // Remotes and upstreams are in the config, and where a shallow clone ends, in a file of its own.
    let mut bytes = seen.join("\n").into_bytes();
    for file in [repo.commondir().join("config"), repo.path().join("config.worktree"), repo.commondir().join("shallow")] {
        bytes.push(0);
        bytes.extend(std::fs::read(file).unwrap_or_default());
    }
    Ok(Refs { state: Oid::hash_object(ObjectType::Blob, &bytes)?.to_string(), head, branch, list, broken })
}

/// A fingerprint of everything the history, the branches and the stashes depend
/// on: while it is the same, there is no need to read them again.
pub fn refs_state(path: &str) -> Result<String> {
    Ok(read_refs(&mut open(path)?)?.state)
}

fn labels(refs: &Refs, filter: &RefFilter) -> HashMap<Oid, Vec<RefLabel>> {
    let mut map: HashMap<Oid, Vec<RefLabel>> = HashMap::new();
    if let (Some(head), None) = (refs.head, &refs.branch) {
        map.entry(head).or_default().push(RefLabel { name: "HEAD".into(), kind: "head" });
    }
    for r in &refs.list {
        let (kind, short) = if let Some(name) = r.name.strip_prefix("refs/heads/") {
            (if refs.branch.as_ref() == Some(&r.name) { "head" } else { "local" }, name)
        } else if let Some(name) = r.name.strip_prefix("refs/remotes/") {
            ("remote", name)
        } else if let Some(name) = r.name.strip_prefix("refs/tags/") {
            ("tag", name)
        } else {
            continue;
        };
        if (kind == "remote" && short.ends_with("/HEAD")) || (kind != "head" && filter.only.is_empty() && filter.hidden.contains(&r.name)) {
            continue;
        }
        map.entry(r.commit).or_default().push(RefLabel { name: short.to_string(), kind });
    }
    let rank = |k: &str| match k {
        "head" => 0,
        "local" => 1,
        "remote" => 2,
        _ => 3,
    };
    for labels in map.values_mut() {
        labels.sort_by_key(|l| rank(l.kind));
    }
    map
}

/// Where the graph starts from.
fn tips(repo: &Repository, refs: &Refs, filter: &RefFilter) -> Result<Vec<Oid>> {
    let chosen: Vec<Oid> = refs.list.iter().filter(|r| filter.only.contains(&r.name)).map(|r| r.commit).collect();
    if !chosen.is_empty() {
        return Ok(chosen);
    }
    let is_tag = |r: &&Ref| r.name.starts_with("refs/tags/");
    let (hidden, shown): (Vec<&Ref>, Vec<&Ref>) = refs.list.iter().partition(|r| {
        // `origin/HEAD` is another name for a branch, and would bring it back.
        filter.hidden.contains(&r.name) || (!filter.hidden.is_empty() && r.name.starts_with("refs/remotes/") && r.name.ends_with("/HEAD"))
    });
    let mut tips: Vec<Oid> = refs.head.into_iter().chain(shown.iter().filter(|r| !is_tag(r)).map(|r| r.commit)).collect();

    // A tag on a hidden branch must not bring it back.
    let mut only_hidden = HashSet::new();
    if !hidden.is_empty() {
        let hidden: Vec<Oid> = hidden.iter().map(|r| r.commit).collect();
        only_hidden.extend(commits::walk(repo, &hidden, Hidden { commits: &tips, ..Default::default() }, Sort::NONE, usize::MAX)?);
    }
    tips.extend(shown.iter().filter(|r| is_tag(r) && !only_hidden.contains(&r.commit)).map(|r| r.commit));
    Ok(tips)
}

/// The walk through a repository's history, and how far its graph is laid out.
struct Walk {
    refs: String,
    broken: Vec<String>,
    filter: RefFilter,
    /// Every commit, children before parents.
    order: Vec<Oid>,
    labels: HashMap<Oid, Vec<RefLabel>>,
    graph: GraphBuilder,
    /// Rows the graph has given.
    done: usize,
}

impl Walk {
    fn start(repo: &Repository, refs: Refs, filter: &RefFilter) -> Result<Self> {
        let broken = [&refs.broken[..], &unreadable(repo, &refs)].concat();
        let order = commits::walk(repo, &tips(repo, &refs, filter)?, Hidden::default(), Sort::TOPOLOGICAL | Sort::TIME, usize::MAX)?;
        Ok(Self { labels: labels(&refs, filter), refs: refs.state, broken, filter: filter.clone(), order, graph: GraphBuilder::new(), done: 0 })
    }

    fn page(&mut self, repo: &Repository, from: usize, count: usize) -> Result<Vec<CommitRow>> {
        let from = from.min(self.order.len());
        // Normally it goes on from the last page. If not, the rows in between are laid out again.
        if from < self.done {
            (self.graph, self.done) = (GraphBuilder::new(), 0);
        }
        for &oid in &self.order[self.done..from] {
            self.graph.push(oid, &commits::read(repo, oid)?.parents());
            self.done += 1;
        }
        let to = from.saturating_add(count).min(self.order.len());
        let mut rows = Vec::with_capacity(to - from);
        for &oid in &self.order[from..to] {
            let commit = commits::read(repo, oid)?;
            let parents = commit.parents();
            let author = commit.author();
            let id = oid.to_string();
            rows.push(CommitRow {
                short_id: id[..7].to_string(),
                summary: commit.summary(),
                author: author.name,
                email: author.email,
                time: commit.time(),
                parents: parents.iter().map(Oid::to_string).collect(),
                refs: self.labels.get(&oid).cloned().unwrap_or_default(),
                graph: self.graph.push(oid, &parents),
                id,
            });
            self.done += 1;
        }
        Ok(rows)
    }
}

type Kept = Arc<Mutex<Option<Walk>>>;

/// The last ones used go at the end.
static WALKS: Mutex<Vec<(String, Kept)>> = Mutex::new(Vec::new());

fn kept(path: &str) -> Kept {
    let mut walks = WALKS.lock().unwrap_or_else(PoisonError::into_inner);
    let found = walks.iter().position(|(p, _)| p == path).map(|i| walks.remove(i));
    let entry = found.unwrap_or_else(|| (path.to_string(), Kept::default()));
    let walk = entry.1.clone();
    walks.push(entry);
    if walks.len() > KEPT {
        walks.remove(0);
    }
    walk
}

/// Run `work` on the walk of a repository, which is started again if its
/// references or the filter are no longer the same. `expected` is the state the
/// interface has rows of: with another one, what it asks for makes no sense.
fn with_walk<T>(path: &str, filter: &RefFilter, expected: Option<&str>, work: impl FnOnce(&Repository, &mut Walk) -> Result<T>) -> Result<T> {
    let kept = kept(path);
    // One panic must not leave the repository without history until the app restarts.
    let mut slot = kept.lock().unwrap_or_else(PoisonError::into_inner);
    let mut repo = open(path)?;
    let refs = read_refs(&mut repo)?;
    if expected.is_some_and(|e| e != refs.state) {
        return Err("historyChanged".into());
    }
    // Out of its place while it is used, so a failure halfway doesn't leave a wrong layout.
    let mut walk = match slot.take() {
        Some(walk) if walk.refs == refs.state && walk.filter == *filter => walk,
        _ => Walk::start(&repo, refs, filter)?,
    };
    let result = work(&repo, &mut walk)?;
    *slot = Some(walk);
    Ok(result)
}

/// `count` commits from the position `from`. The first page goes without `refs`,
/// and the next ones with those of the first: if anything has moved since, the
/// answer is `historyChanged` and the interface has to start again.
pub fn commit_log(path: &str, filter: &RefFilter, refs: Option<&str>, from: usize, count: usize) -> Result<CommitLog> {
    with_walk(path, filter, refs, |repo, walk| {
        Ok(CommitLog { commits: walk.page(repo, from, count)?, total: walk.order.len(), broken: walk.broken.clone(), refs: walk.refs.clone() })
    })
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Place {
    pub id: String,
    /// Null if the commit is not in the graph: no branch has it, or the filter hides it.
    pub index: Option<usize>,
}

/// Find commits, given by id or by any name git understands, in the whole history.
pub fn commit_places(path: &str, filter: &RefFilter, refs: &str, targets: &[String]) -> Result<Vec<Option<Place>>> {
    with_walk(path, filter, Some(refs), |repo, walk| {
        Ok(targets
            .iter()
            .map(|target| {
                let id = commits::find(repo, target).ok()?;
                Some(Place { id: id.to_string(), index: walk.order.iter().position(|o| *o == id) })
            })
            .collect())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::tests::{repo, write};
    use crate::ops::{self, commit, git, git_stdin};

    fn all() -> RefFilter {
        RefFilter::default()
    }

    fn only(names: &[&str]) -> RefFilter {
        RefFilter { only: names.iter().map(|n| n.to_string()).collect(), hidden: vec![] }
    }

    fn hidden(names: &[&str]) -> RefFilter {
        RefFilter { only: vec![], hidden: names.iter().map(|n| n.to_string()).collect() }
    }

    fn summaries(d: &str, filter: &RefFilter) -> Vec<String> {
        commit_log(d, filter, None, 0, 1000).unwrap().commits.into_iter().map(|c| c.summary).collect()
    }

    fn json(rows: &[CommitRow]) -> Vec<String> {
        rows.iter().map(|r| serde_json::to_string(r).unwrap()).collect()
    }

    /// A history with `lanes` branches open at once, merges of two and three
    /// parents, tags, and several roots. The commits share their date now and then.
    fn tangled(name: &str, commits: usize, lanes: usize, roots: usize) -> String {
        let d = repo(name);
        let mut stream = String::new();
        let mut seed = 12345u64;
        let mut random = |n: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize % n
        };
        // The last commit of each branch. The first ones are the roots.
        let mut heads: Vec<usize> = Vec::new();
        for mark in 1..=commits {
            let root = heads.len() < roots;
            let lane = if root { heads.len() } else { random(lanes).min(heads.len()) };
            stream += &format!("commit refs/heads/b{lane}\nmark :{mark}\ncommitter Ada <ada@example.com> {} +0000\ndata 8\nc{mark:07}\n", 1_000_000 + mark / 3);
            let mut parents = Vec::new();
            if !root {
                parents.push(*heads.get(lane).unwrap_or(&heads[random(heads.len())]));
                for _ in 0..[0, 0, 0, 1, 1, 2][random(6)] {
                    let other = heads[random(heads.len())];
                    if !parents.contains(&other) {
                        parents.push(other);
                    }
                }
            }
            for (i, p) in parents.iter().enumerate() {
                stream += &format!("{} :{p}\n", if i == 0 { "from" } else { "merge" });
            }
            stream.push('\n');
            match heads.get_mut(lane) {
                Some(head) => *head = mark,
                None => heads.push(mark),
            }
            if mark % 50 == 0 {
                stream += &format!("reset refs/tags/t{mark}\nfrom :{mark}\n\n");
            }
        }
        git_stdin(&d, &["fast-import", "--quiet", "--force"], stream.as_bytes()).unwrap();
        git(&d, &["symbolic-ref", "HEAD", "refs/heads/b0"]).unwrap();
        d
    }

    #[test]
    fn pages_give_the_same_as_all_at_once() {
        for (name, commits, lanes, roots) in [("lanes", 600, 40, 1), ("roots", 300, 6, 5), ("line", 120, 1, 1)] {
            let d = tangled(name, commits, lanes, roots);
            let whole = commit_log(&d, &all(), None, 0, usize::MAX).unwrap();
            assert_eq!((whole.commits.len(), whole.total), (commits, commits), "{name}");
            assert_eq!(whole.commits.iter().filter(|c| c.parents.is_empty()).count(), roots, "{name}");
            assert_eq!(whole.commits.iter().any(|c| c.graph.column > 10), lanes > 10, "{name}");
            let expected = json(&whole.commits);
            for size in [1, 7, 50, 299, 5000] {
                // Starting again, and also without anything kept.
                if size == 50 {
                    WALKS.lock().unwrap().retain(|(p, _)| *p != d);
                }
                let first = commit_log(&d, &all(), None, 0, size).unwrap();
                let mut rows = json(&first.commits);
                while rows.len() < first.total {
                    let next = commit_log(&d, &all(), Some(&first.refs), rows.len(), size).unwrap();
                    assert_eq!((next.refs, next.total), (first.refs.clone(), first.total));
                    rows.extend(json(&next.commits));
                }
                assert_eq!(rows, expected, "{name}, {size} at a time");
                assert!(commit_log(&d, &all(), Some(&first.refs), rows.len(), size).unwrap().commits.is_empty());
            }
            // Out of order: a page asked for twice, one that skips ahead, and one after losing the state.
            for (from, forget) in [(20, false), (20, false), (90, false), (33, false), (61, true)] {
                if forget {
                    WALKS.lock().unwrap().retain(|(p, _)| *p != d);
                }
                let page = commit_log(&d, &all(), Some(&whole.refs), from, 25).unwrap();
                assert_eq!(json(&page.commits), expected[from..from + 25], "{name} from {from}");
            }
        }
    }

    #[test]
    fn a_page_is_refused_once_the_references_move() {
        let d = tangled("moved", 60, 4, 1);
        let first = commit_log(&d, &all(), None, 0, 20).unwrap();
        assert_eq!(refs_state(&d).unwrap(), first.refs);
        git(&d, &["update-ref", "refs/heads/b0", &first.commits[10].id]).unwrap();
        assert!(commit_log(&d, &all(), Some(&first.refs), 20, 20).is_err_and(|e| e == "historyChanged"));
        assert!(commit_places(&d, &all(), &first.refs, &["HEAD".into()]).is_err_and(|e| e == "historyChanged"));
        let again = commit_log(&d, &all(), None, 0, 20).unwrap();
        assert!(commit_log(&d, &all(), Some(&again.refs), 20, 20).is_ok());
    }

    #[test]
    fn the_state_changes_with_references_but_not_with_files() {
        let d = repo("state");
        let unborn = refs_state(&d).unwrap();
        write(&d, "a.txt", "a\n");
        ops::stage_all(&d).unwrap();
        assert_eq!(refs_state(&d).unwrap(), unborn);
        commit(&d, "c1", false).unwrap();

        let mut last = refs_state(&d).unwrap();
        assert_ne!(last, unborn);
        write(&d, "a.txt", "b\n");
        ops::stage_all(&d).unwrap();
        write(&d, "new ñ 🦤.txt", "b\n");
        assert_eq!(refs_state(&d).unwrap(), last);

        write(&d, "a.txt", "stash 1\n");
        let mut changes = |what: &str, args: &[&str]| {
            git(&d, args).unwrap();
            let now = refs_state(&d).unwrap();
            assert_ne!(now, last, "{what}");
            last = now;
        };
        changes("a stash", &["stash"]);
        write(&d, "a.txt", "stash 2\n");
        changes("another stash", &["stash"]);
        changes("dropping the oldest stash", &["stash", "drop", "-q", "stash@{1}"]);
        changes("a branch", &["branch", "x"]);
        changes("switching at the same commit", &["checkout", "-q", "x"]);
        changes("detaching at the same commit", &["checkout", "-q", "--detach"]);
        changes("a tag", &["tag", "-a", "v1", "-m", "v1"]);
        changes("a remote", &["remote", "add", "origin", "https://example.com/x.git"]);
        changes("an upstream", &["config", "branch.x.merge", "refs/heads/main"]);
        changes("deleting a branch", &["branch", "-q", "-D", "main"]);
        // Packing them is not a change.
        git(&d, &["pack-refs", "--all"]).unwrap();
        assert_eq!(refs_state(&d).unwrap(), last);
    }

    #[test]
    fn empty_and_detached() {
        let d = repo("empty");
        let log = commit_log(&d, &all(), None, 0, 10).unwrap();
        assert!(log.commits.is_empty() && log.total == 0);
        assert_eq!(commit_places(&d, &all(), &log.refs, &["HEAD".into()]).unwrap(), [None]);

        for m in ["c1", "c2", "c3"] {
            write(&d, "a.txt", m);
            ops::stage_all(&d).unwrap();
            commit(&d, m, false).unwrap();
        }
        // A commit that only the detached HEAD has.
        git(&d, &["checkout", "-q", "--detach", "HEAD~1"]).unwrap();
        write(&d, "a.txt", "loose");
        ops::stage_all(&d).unwrap();
        commit(&d, "loose", false).unwrap();
        let log = commit_log(&d, &all(), None, 0, 10).unwrap();
        assert_eq!(log.total, 4);
        let loose = log.commits.iter().find(|c| c.summary == "loose").unwrap();
        assert_eq!(loose.refs.iter().map(|r| (r.name.as_str(), r.kind)).collect::<Vec<_>>(), [("HEAD", "head")]);
    }

    #[test]
    fn a_commit_with_a_broken_date_is_one_more() {
        let d = repo("broken-dates");
        write(&d, "a.txt", "a\n");
        ops::stage_all(&d).unwrap();
        commit(&d, "c1", false).unwrap();
        let tree = git(&d, &["rev-parse", "main^{tree}"]).unwrap();
        for (i, (committer, time)) in [("Ada <ada@example.com>", None), ("Ada <ada@example.com> 9999999999999999 +0000", Some(9999999999999999))].iter().enumerate() {
            let parent = git(&d, &["rev-parse", "main"]).unwrap();
            let text = format!("tree {tree}\nparent {parent}\nauthor {committer}\ncommitter {committer}\n\nbroken {i}\n");
            let id = git_stdin(&d, &["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], text.as_bytes()).unwrap();
            git(&d, &["update-ref", "refs/heads/main", &id]).unwrap();
            let log = commit_log(&d, &all(), None, 0, 100).unwrap();
            assert_eq!((log.commits[0].summary.as_str(), log.commits[0].time, log.total), (format!("broken {i}").as_str(), *time, i + 2), "{committer}");
        }
        assert_eq!(summaries(&d, &all()), ["broken 1", "broken 0", "c1"]);
    }

    /// main: c1 - c2 ------------- m
    ///        \  \                /
    ///         \  feature: f1 - f2  (origin/feature at f1)
    ///          old: o1 (tag on it)
    fn branches(name: &str) -> String {
        let d = repo(name);
        let add = |m: &str| {
            write(&d, &format!("{m}.txt"), m);
            ops::stage_all(&d).unwrap();
            commit(&d, m, false).unwrap();
        };
        add("c1");
        git(&d, &["checkout", "-q", "-b", "old"]).unwrap();
        add("o1");
        git(&d, &["tag", "-a", "release-ñ", "-m", "x"]).unwrap();
        git(&d, &["checkout", "-q", "main"]).unwrap();
        add("c2");
        git(&d, &["tag", "v2"]).unwrap();
        git(&d, &["checkout", "-q", "-b", "feature"]).unwrap();
        add("f1");
        git(&d, &["update-ref", "refs/remotes/origin/feature", "HEAD"]).unwrap();
        git(&d, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feature"]).unwrap();
        add("f2");
        git(&d, &["checkout", "-q", "main"]).unwrap();
        d
    }

    #[test]
    fn filters_by_branch() {
        let d = branches("filter");
        let sorted = |f: &RefFilter| {
            let mut s = summaries(&d, f);
            s.sort();
            s
        };
        assert_eq!(sorted(&all()), ["c1", "c2", "f1", "f2", "o1"]);
        assert_eq!(summaries(&d, &only(&["refs/heads/old"])), ["o1", "c1"]);
        assert_eq!(sorted(&only(&["refs/heads/old", "refs/remotes/origin/feature"])), ["c1", "c2", "f1", "o1"]);
        // The tag on a hidden branch goes with it; the ones that others reach stay.
        assert_eq!(sorted(&hidden(&["refs/heads/old"])), ["c1", "c2", "f1", "f2"]);
        // The remote branch still holds part of it, and origin/HEAD doesn't.
        assert_eq!(sorted(&hidden(&["refs/heads/feature"])), ["c1", "c2", "f1", "o1"]);
        assert_eq!(sorted(&hidden(&["refs/heads/feature", "refs/remotes/origin/feature"])), ["c1", "c2", "o1"]);
        // The current branch can't go: it is where you are.
        assert_eq!(sorted(&hidden(&["refs/heads/main", "refs/heads/old"])), ["c1", "c2", "f1", "f2"]);
        // Branches that are gone filter nothing.
        assert_eq!(sorted(&only(&["refs/heads/nope"])), ["c1", "c2", "f1", "f2", "o1"]);
        assert_eq!(sorted(&hidden(&["refs/heads/nope"])), ["c1", "c2", "f1", "f2", "o1"]);

        // The label goes even if the commit stays.
        git(&d, &["branch", "twin"]).unwrap();
        let log = commit_log(&d, &hidden(&["refs/heads/twin"]), None, 0, 10).unwrap();
        let c2 = log.commits.iter().find(|c| c.summary == "c2").unwrap();
        assert_eq!(c2.refs.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["main", "v2"]);

        // A filtered graph also comes in pages.
        let f = hidden(&["refs/heads/old"]);
        let first = commit_log(&d, &f, None, 0, 2).unwrap();
        let rest = commit_log(&d, &f, Some(&first.refs), 2, 10).unwrap();
        let whole = commit_log(&d, &f, None, 0, 10).unwrap();
        assert_eq!([json(&first.commits), json(&rest.commits)].concat(), json(&whole.commits));
    }

    #[test]
    fn finds_a_commit_by_id_or_name() {
        let d = branches("places");
        let log = commit_log(&d, &all(), None, 0, 100).unwrap();
        let at = |m: &str| log.commits.iter().position(|c| c.summary == m).unwrap();
        let find = |f: &RefFilter, target: &str| commit_places(&d, f, &log.refs, &[target.to_string()]).unwrap().remove(0);
        let o1 = log.commits[at("o1")].id.clone();
        assert_eq!(find(&all(), &o1), Some(Place { id: o1.clone(), index: Some(at("o1")) }));
        assert_eq!(find(&all(), "refs/tags/release-ñ"), Some(Place { id: o1.clone(), index: Some(at("o1")) }));
        assert_eq!(find(&hidden(&["refs/heads/old"]), &o1), Some(Place { id: o1, index: None }));
        assert_eq!(find(&all(), "0123456789012345678901234567890123456789"), None);
        // Commits that no branch has any more.
        git(&d, &["checkout", "-q", "--detach"]).unwrap();
        git(&d, &["commit", "-q", "--allow-empty", "-m", "lost"]).unwrap();
        let lost = git(&d, &["rev-parse", "HEAD"]).unwrap();
        git(&d, &["checkout", "-q", "main"]).unwrap();
        let refs = refs_state(&d).unwrap();
        assert_eq!(commit_places(&d, &all(), &refs, &[lost.clone()]).unwrap(), [Some(Place { id: lost, index: None })]);
    }
}
