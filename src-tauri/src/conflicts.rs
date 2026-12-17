//! The conflict editor: the three versions of a conflicted file merged line by
//! line, and the resolved text written back and staged.
//!
//! The versions come from the index (stages 1, 2 and 3), never from the markers
//! in the file, which the user may have edited.

use std::fs::{self, Permissions};
use std::io::{ErrorKind, Write};
use std::ops::Range;
use std::path::{Component, Path, PathBuf};

use git2::{AttrCheckFlags, AttrValue, DiffOptions, ObjectType, Oid, Patch, Repository};
use serde::Serialize;

use crate::error::{Error, Result};
use crate::{ops, submodules};

const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_LINES: usize = 50_000;
const SYMLINK: u32 = 0o120000;
const BOM: char = '\u{feff}';

fn err(e: git2::Error) -> Error {
    e.into()
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    pub segments: Vec<Segment>,
    /// Fingerprint of the file on disk, to hand back to `save`; "" if it isn't there.
    pub disk: String,
    /// The file on disk is not what git left: the user already worked on it.
    pub edited: bool,
    /// The file on disk, if `edited`. `None` if it was deleted or isn't text.
    pub disk_text: Option<String>,
    /// The file on disk uses CRLF. Only to show it: `save` works the endings out by itself.
    pub crlf: bool,
    /// Whether the merged file ends with a line break. `save` writes the end of
    /// the text as it comes, so the interface adds that line break or not.
    pub final_newline: bool,
}

/// Lines go without their line ending.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Segment {
    Clean { lines: Vec<String> },
    Conflict { base: Vec<String>, ours: Vec<String>, theirs: Vec<String> },
}

// --- The three versions ------------------------------------------------------

type Lines<'a> = (Oid, Vec<&'a str>);

struct Side {
    oid: Oid,
    /// As committed.
    raw: String,
    /// Without byte order mark and with "\n" only: what is merged and shown.
    text: String,
}

impl Side {
    fn read(repo: &Repository, oid: Oid) -> Result<Side> {
        let blob = repo.find_blob(oid).map_err(err)?;
        let bytes = blob.content();
        if bytes.len() > MAX_BYTES || bytes.iter().filter(|b| **b == b'\n').count() > MAX_LINES {
            return Err("conflictTooLarge".into());
        }
        if bytes.contains(&0) {
            return Err("conflictBinary".into());
        }
        let raw = std::str::from_utf8(bytes).map_err(|_| "conflictNotText")?.to_string();
        let text = plain(&raw);
        // A lone "\r" counts as a line break for editors but not for git: it would come back changed.
        if text.contains('\r') {
            return Err("conflictNotText".into());
        }
        Ok(Side { oid, raw, text })
    }

    fn bom(&self) -> bool {
        self.raw.starts_with(BOM)
    }

    fn final_newline(&self) -> bool {
        self.raw.is_empty() || self.raw.ends_with('\n')
    }

    /// The blob and its lines, line endings included.
    fn stored_lines(&self) -> Lines<'_> {
        (self.oid, self.raw.split_inclusive('\n').collect())
    }

    /// A blob with the text that is shown, and its lines.
    fn shown_lines(&self, repo: &Repository) -> Result<Lines<'_>> {
        let oid = if self.raw == self.text { self.oid } else { repo.blob(self.text.as_bytes()).map_err(err)? };
        Ok((oid, self.text.lines().collect()))
    }

    /// Whether each line ends in CRLF; `None` for a last line without a line break.
    fn endings(&self) -> Vec<Option<bool>> {
        self.raw.split_inclusive('\n').map(|l| l.ends_with('\n').then(|| l.ends_with("\r\n"))).collect()
    }
}

struct Sides {
    /// Missing when both sides added the file.
    base: Option<Side>,
    ours: Side,
    theirs: Side,
    executable: bool,
}

impl Sides {
    fn read(repo: &Repository, file: &str) -> Result<Sides> {
        let index = repo.index().map_err(err)?;
        let conflict = index
            .conflicts()
            .map_err(err)?
            .flatten()
            .find(|c| [&c.our, &c.their, &c.ancestor].into_iter().flatten().any(|e| e.path == file.as_bytes()))
            .ok_or("conflictGone")?;
        if submodules::in_conflict(repo, file) {
            return Err("conflictSubmodule".into());
        }
        let (Some(our), Some(their)) = (conflict.our, conflict.their) else {
            return Err("conflictDeleted".into());
        };
        if our.mode == SYMLINK || their.mode == SYMLINK {
            return Err("conflictNotText".into());
        }
        // The repository says not to merge it as text, or the content is a pointer to a file elsewhere.
        let merge = attribute(repo, file, "merge");
        if merge == Attribute::Unset || merge == Attribute::Value("binary".into()) || attribute(repo, file, "filter") == Attribute::Value("lfs".into()) {
            return Err("conflictBinary".into());
        }
        Ok(Sides {
            base: conflict.ancestor.filter(|e| e.mode != SYMLINK).map(|e| Side::read(repo, e.id)).transpose()?,
            ours: Side::read(repo, our.id)?,
            theirs: Side::read(repo, their.id)?,
            executable: our.mode & 0o111 != 0,
        })
    }

    /// What the merged file has, for something each version has as a whole.
    fn pick<T: PartialEq>(&self, of: impl Fn(&Side) -> T) -> T {
        let (ours, theirs) = (of(&self.ours), of(&self.theirs));
        match &self.base {
            Some(base) if of(base) == ours => theirs,
            _ => ours,
        }
    }

    /// The text as git would store it: with the byte order mark and the line
    /// endings the three versions have.
    fn stored(&self, text: &str) -> Result<String> {
        let text = plain(text);
        let endings = self.endings(&text)?;
        let mut out = String::with_capacity(text.len() + endings.len() + BOM.len_utf8());
        if self.pick(Side::bom) {
            out.push(BOM);
        }
        for (line, crlf) in text.split_inclusive('\n').zip(endings) {
            match line.strip_suffix('\n') {
                Some(line) if crlf => {
                    out.push_str(line);
                    out.push_str("\r\n");
                }
                _ => out.push_str(line),
            }
        }
        Ok(out)
    }

    /// Whether each line of the resolved text ends in CRLF.
    fn endings(&self, text: &str) -> Result<Vec<bool>> {
        let count = text.split_inclusive('\n').count();
        // CRLF or not, if every line is the same; the outer `None` is a mixed file.
        let uniform = |side: &Side| {
            let mut all = side.endings().into_iter().flatten();
            let first = all.next();
            all.all(|e| Some(e) == first).then_some(first)
        };
        let versions = [self.base.as_ref(), Some(&self.ours), Some(&self.theirs)];
        if versions.into_iter().flatten().all(|s| uniform(s).is_some()) {
            let any = || versions.into_iter().flatten().find_map(|s| uniform(s).flatten());
            return Ok(vec![self.pick(uniform).flatten().or_else(any).unwrap_or(false); count]);
        }
        // Mixed: each line keeps the ending it had, so the commit only touches what was resolved.
        let mut known = vec![None; count];
        for side in [&self.ours, &self.theirs] {
            let had = side.endings();
            for (old, new) in unchanged(&myers(&side.text, text)?, had.len()) {
                known[new] = known[new].or(had[old]);
            }
        }
        let mut last = self.ours.endings().into_iter().flatten().next().unwrap_or(false);
        Ok(known
            .into_iter()
            .map(|e| {
                last = e.unwrap_or(last);
                last
            })
            .collect())
    }
}

fn plain(text: &str) -> String {
    text.strip_prefix(BOM).unwrap_or(text).replace("\r\n", "\n")
}

#[derive(PartialEq)]
enum Attribute {
    Unspecified,
    Unset,
    Value(String),
}

fn attribute(repo: &Repository, file: &str, name: &str) -> Attribute {
    match AttrValue::from_string(repo.get_attr(Path::new(file), name, AttrCheckFlags::default()).ok().flatten()) {
        AttrValue::False => Attribute::Unset,
        AttrValue::String(s) => Attribute::Value(s.to_string()),
        _ => Attribute::Unspecified,
    }
}

// --- Comparing two versions --------------------------------------------------

/// Lines `old` of one version replaced by lines `new` of the other.
/// Between two changes there is always some line they have in common.
#[derive(Clone, PartialEq, Debug)]
struct Change {
    old: Range<usize>,
    new: Range<usize>,
}

/// The first line of a hunk, from 0. With no lines, git gives the line before it.
fn first_line(start: usize, count: usize) -> usize {
    if count == 0 { start } else { start - 1 }
}

fn myers(old: &str, new: &str) -> Result<Vec<Change>> {
    let mut opts = DiffOptions::new();
    opts.context_lines(0).interhunk_lines(0).force_text(true);
    let patch = Patch::from_buffers(old.as_bytes(), None, new.as_bytes(), None, Some(&mut opts)).map_err(err)?;
    (0..patch.num_hunks())
        .map(|i| {
            let (h, _) = patch.hunk(i).map_err(err)?;
            let range = |start: u32, count: u32| {
                let first = first_line(start as usize, count as usize);
                first..first + count as usize
            };
            Ok(Change { old: range(h.old_start(), h.old_lines()), new: range(h.new_start(), h.new_lines()) })
        })
        .collect()
}

/// The lines two versions have in common, as pairs of positions.
fn unchanged(changes: &[Change], old_len: usize) -> Vec<(usize, usize)> {
    let mut pairs = Vec::new();
    let (mut old, mut new) = (0, 0);
    for c in changes {
        pairs.extend((old..c.old.start).zip(new..c.new.start));
        (old, new) = (c.old.end, c.new.end);
    }
    pairs.extend((old..old_len).zip(new..));
    pairs
}

fn git_bytes(dir: &str, args: &[&str]) -> Result<Vec<u8>> {
    let out = ops::git_command(dir).args(args).output().map_err(|e| Error::new("gitNotFound").detail(e))?;
    if out.status.success() { Ok(out.stdout) } else { ops::finish(out).map(String::into_bytes) }
}

/// Compare two blobs with the user's git: its merges use the "histogram"
/// algorithm, which libgit2 doesn't have, and another one can find other conflicts.
fn compare(dir: &str, algorithm: &str, old: Oid, new: Oid) -> Result<Vec<Change>> {
    if old == new {
        return Ok(Vec::new());
    }
    let (algorithm, old, new) = (format!("--diff-algorithm={algorithm}"), old.to_string(), new.to_string());
    let diff = git_bytes(
        dir,
        &[
            "diff",
            &algorithm,
            "--no-indent-heuristic", // as in a merge
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--text",
            // Without context, git skips the common end of the files first and may match other lines.
            "-U1",
            "--inter-hunk-context=0",
            &old,
            &new,
            "--",
        ],
    )?;
    parse_diff(&diff).ok_or_else(|| "git diff".into())
}

fn parse_diff(diff: &[u8]) -> Option<Vec<Change>> {
    let mut changes: Vec<Change> = Vec::new();
    let (mut old, mut new, mut old_left, mut new_left) = (0, 0, 0, 0);
    for line in diff.split(|b| *b == b'\n') {
        if old_left + new_left == 0 {
            // "@@ -12,3 +12,4 @@ function"; the count is left out when it is 1.
            let Some(header) = line.strip_prefix(b"@@ -") else { continue };
            let header = String::from_utf8_lossy(header);
            let mut ranges = header.split(' ').map(|r| {
                let (start, count) = r.trim_start_matches('+').split_once(',').unwrap_or((r.trim_start_matches('+'), "1"));
                Some((start.parse::<usize>().ok()?, count.parse::<usize>().ok()?))
            });
            let (old_start, old_count) = ranges.next()??;
            let (new_start, new_count) = ranges.next()??;
            (old, new) = (first_line(old_start, old_count), first_line(new_start, new_count));
            (old_left, new_left) = (old_count, new_count);
            continue;
        }
        let (removed, added) = match line.first() {
            Some(b'-') => (1, 0),
            Some(b'+') => (0, 1),
            Some(b'\\') => continue,
            _ => (1, 1),
        };
        if removed + added == 1 {
            match changes.last_mut().filter(|c| c.old.end == old && c.new.end == new) {
                Some(c) => (c.old.end, c.new.end) = (old + removed, new + added),
                None => changes.push(Change { old: old..old + removed, new: new..new + added }),
            }
        }
        (old, new) = (old + removed, new + added);
        (old_left, new_left) = (old_left.checked_sub(removed)?, new_left.checked_sub(added)?);
    }
    Some(changes)
}

// --- Three-way merge ---------------------------------------------------------

fn strings(lines: &[&str]) -> Vec<String> {
    lines.iter().map(|l| l.to_string()).collect()
}

fn push_clean(out: &mut Vec<Segment>, new: &[&str]) {
    if new.is_empty() {
        return;
    }
    match out.last_mut() {
        Some(Segment::Clean { lines }) => lines.extend(strings(new)),
        _ => out.push(Segment::Clean { lines: strings(new) }),
    }
}

/// Lines both sides start or end with are not in dispute, as in git's "zealous" merge.
fn push_conflict(out: &mut Vec<Segment>, base: &[&str], ours: &[&str], theirs: &[&str]) {
    let start = ours.iter().zip(theirs).take_while(|(a, b)| a == b).count();
    let (o, t) = (&ours[start..], &theirs[start..]);
    let end = o.iter().rev().zip(t.iter().rev()).take_while(|(a, b)| a == b).count();
    let (o, t) = (&o[..o.len() - end], &t[..t.len() - end]);
    push_clean(out, &ours[..start]);
    if !o.is_empty() || !t.is_empty() {
        out.push(Segment::Conflict { base: strings(base), ours: strings(o), theirs: strings(t) });
    }
    push_clean(out, &ours[ours.len() - end..]);
}

/// Merge by lines, like git: changes that overlap or touch are a conflict.
/// `a` and `b` are the changes from the base to each side.
fn merge(base: &[&str], ours: &[&str], theirs: &[&str], a: &[Change], b: &[Change]) -> Vec<Segment> {
    // Where line `line` of the base is in a side, after its first `n` changes.
    let place = |changes: &[Change], n: usize, line: usize| match n.checked_sub(1).map(|i| &changes[i]) {
        Some(c) => c.new.end + (line - c.old.end),
        None => line,
    };
    let mut out = Vec::new();
    let (mut i, mut j, mut done) = (0, 0, 0);
    while let Some(start) = [a.get(i), b.get(j)].into_iter().flatten().map(|c| c.old.start).min() {
        push_clean(&mut out, &base[done..start]);
        let (first_a, first_b, mut end) = (i, j, start);
        loop {
            if let Some(c) = a.get(i).filter(|c| c.old.start <= end) {
                end = end.max(c.old.end);
                i += 1;
            } else if let Some(c) = b.get(j).filter(|c| c.old.start <= end) {
                end = end.max(c.old.end);
                j += 1;
            } else {
                break;
            }
        }
        let o = &ours[place(a, first_a, start)..place(a, i, end)];
        let t = &theirs[place(b, first_b, start)..place(b, j, end)];
        if first_b == j {
            push_clean(&mut out, o);
        } else if first_a == i {
            push_clean(&mut out, t);
        } else {
            push_conflict(&mut out, &base[start..end], o, t);
        }
        done = end;
    }
    push_clean(&mut out, &base[done..]);
    out
}

/// Split the conflicts where both sides only add lines (a whole file, often) by
/// the lines they share. With a base that can't be done: its lines would have to
/// be shared out too.
fn split_additions(segments: Vec<Segment>) -> Result<Vec<Segment>> {
    // As git does: fewer common lines than this between two conflicts make them one.
    const MIN_GAP: usize = 4;
    let mut out = Vec::new();
    for segment in segments {
        let (ours, theirs) = match &segment {
            Segment::Clean { lines } => {
                push_clean(&mut out, &refs(lines));
                continue;
            }
            Segment::Conflict { base, ours, theirs } if base.is_empty() => (refs(ours), refs(theirs)),
            _ => {
                out.push(segment);
                continue;
            }
        };
        let text = |lines: &[&str]| lines.iter().flat_map(|l| [l, "\n"]).collect::<String>();
        let mut parts: Vec<Change> = Vec::new();
        for c in myers(&text(&ours), &text(&theirs))? {
            match parts.last_mut().filter(|p| c.old.start - p.old.end < MIN_GAP) {
                Some(p) => (p.old.end, p.new.end) = (c.old.end, c.new.end),
                None => parts.push(c),
            }
        }
        let mut done = 0;
        for c in parts {
            push_clean(&mut out, &ours[done..c.old.start]);
            done = c.old.end;
            push_conflict(&mut out, &[], &ours[c.old], &theirs[c.new]);
        }
        push_clean(&mut out, &ours[done..]);
    }
    Ok(out)
}

fn refs(lines: &[String]) -> Vec<&str> {
    lines.iter().map(String::as_str).collect()
}

fn merge_blobs(dir: &str, algorithm: &str, base: Option<Lines>, ours: Lines, theirs: Lines) -> Result<Vec<Segment>> {
    let Some(base) = base else {
        let mut out = Vec::new();
        push_conflict(&mut out, &[], &ours.1, &theirs.1);
        return Ok(out);
    };
    let (a, b) = (compare(dir, algorithm, base.0, ours.0)?, compare(dir, algorithm, base.0, theirs.0)?);
    Ok(merge(&base.1, &ours.1, &theirs.1, &a, &b))
}

// --- The file on disk --------------------------------------------------------

/// The whole path of the file, if nothing in it leads out of the repository:
/// the folders and the file must not be symbolic links.
fn locate(repo: &Repository, file: &str) -> Result<PathBuf> {
    let mut path = repo.workdir().ok_or("Repositorio sin directorio de trabajo")?.to_path_buf();
    for part in Path::new(file).components() {
        let Component::Normal(part) = part else { return Err("conflictNotText".into()) };
        path.push(part);
        if path.is_symlink() {
            return Err("conflictNotText".into());
        }
    }
    Ok(path)
}

/// `None` if it isn't there.
fn read_disk(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(m) if !m.is_file() => Err("conflictNotText".into()),
        // With its markers it holds both sides, and the base in some configurations.
        Ok(m) if m.len() > 4 * MAX_BYTES as u64 => Err("conflictTooLarge".into()),
        Ok(_) => fs::read(path).map(Some).map_err(Error::from),
    }
}

fn fingerprint(disk: Option<&[u8]>) -> Result<String> {
    disk.map_or(Ok(String::new()), |b| Ok(Oid::hash_object(ObjectType::Blob, b).map_err(err)?.to_string()))
}

/// Both sides of a file with conflict markers. `None` if the markers are broken.
fn read_markers(text: &str, size: usize) -> Option<(String, String)> {
    let marker = |line: &str, c: char| {
        let rest = line.trim_start_matches(c);
        line.len() - rest.len() == size && (rest.is_empty() || rest.starts_with([' ', '\n']))
    };
    let (mut ours, mut theirs, mut inside) = (String::new(), String::new(), ' ');
    for line in text.split_inclusive('\n') {
        inside = match inside {
            ' ' if marker(line, '<') => '<',
            '<' if marker(line, '|') => '|',
            '<' | '|' if marker(line, '=') => '>',
            '>' if marker(line, '>') => ' ',
            side => {
                if side != '>' && side != '|' {
                    ours.push_str(line);
                }
                if side != '<' && side != '|' {
                    theirs.push_str(line);
                }
                side
            }
        };
    }
    (inside == ' ').then_some((ours, theirs))
}

/// The algorithm git merged the file with, if it is still as git left it.
fn untouched(repo: &Repository, dir: &str, file: &str, sides: &Sides, disk: &str) -> Result<Option<&'static str>> {
    let size = match attribute(repo, file, "conflict-marker-size") {
        Attribute::Value(n) => n.parse().unwrap_or(7),
        _ => 7,
    };
    // Line breaks don't count: git adds the missing one before a marker, and converts them on checkout.
    let same = |a: &str, b: &str| {
        let (a, b) = (a.replace("\r\n", "\n"), b.replace("\r\n", "\n"));
        a.strip_suffix('\n').unwrap_or(&a) == b.strip_suffix('\n').unwrap_or(&b)
    };
    let Some((ours, theirs)) = read_markers(&disk.replace("\r\n", "\n"), size) else { return Ok(None) };
    // Merges use the first one; `git checkout --merge` and others, the second.
    let mut algorithms = vec!["histogram", "myers"];
    if let Ok(set) = repo.config().and_then(|c| c.get_string("diff.algorithm")) {
        algorithms.extend(["patience", "minimal"].into_iter().filter(|a| set.eq_ignore_ascii_case(a)));
    }
    for algorithm in algorithms {
        let segments = merge_blobs(dir, algorithm, sides.base.as_ref().map(Side::stored_lines), sides.ours.stored_lines(), sides.theirs.stored_lines())?;
        if same(&ours, &joined(&segments, Pick::Ours)) && same(&theirs, &joined(&segments, Pick::Theirs)) {
            return Ok(Some(algorithm));
        }
    }
    Ok(None)
}

#[derive(Clone, Copy)]
enum Pick {
    Ours,
    Theirs,
}

/// The text with every conflict resolved with the same side.
fn joined(segments: &[Segment], pick: Pick) -> String {
    segments
        .iter()
        .flat_map(|s| match (s, pick) {
            (Segment::Clean { lines }, _) => lines,
            (Segment::Conflict { ours, .. }, Pick::Ours) => ours,
            (Segment::Conflict { theirs, .. }, Pick::Theirs) => theirs,
        })
        .map(String::as_str)
        .collect()
}

/// Replace a file in one step, so that nobody ever sees half of it. A new file
/// gets the usual permissions, and can be run if `executable`.
fn replace(path: &Path, bytes: &[u8], permissions: Option<Permissions>, executable: bool, ready: impl FnOnce() -> Result<()>) -> Result<()> {
    let folder = path.parent().ok_or("conflictGone")?;
    fs::create_dir_all(folder).map_err(Error::from)?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let temp = folder.join(format!(".gitopen-{}-{now}.tmp", std::process::id()));
    let write = || -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        let _ = executable;
        #[cfg(unix)]
        if permissions.is_none() && executable {
            use std::os::unix::fs::PermissionsExt;
            let mode = file.metadata()?.permissions().mode();
            // Whoever can read it can run it, as git does.
            fs::set_permissions(&temp, Permissions::from_mode(mode | (mode & 0o444) >> 2))?;
        }
        if let Some(p) = permissions {
            fs::set_permissions(&temp, p)?;
        }
        Ok(())
    };
    let done = write()
        .map_err(Error::from)
        .and_then(|_| ready())
        .and_then(|_| fs::rename(&temp, path).map_err(Error::from));
    if done.is_err() {
        let _ = fs::remove_file(&temp);
    }
    done
}

// --- What the interface asks for ---------------------------------------------

/// The paths in conflict, in order.
#[cfg(test)]
pub fn list(dir: &str) -> Result<Vec<String>> {
    let index = Repository::open(dir).and_then(|r| r.index()).map_err(err)?;
    let mut paths: Vec<String> = index
        .conflicts()
        .map_err(err)?
        .flatten()
        .filter_map(|c| c.our.or(c.their).or(c.ancestor))
        .map(|e| String::from_utf8_lossy(&e.path).into_owned())
        .collect();
    paths.sort();
    paths.dedup();
    Ok(paths)
}

pub fn load(dir: &str, file: &str) -> Result<ConflictFile> {
    let repo = Repository::open(dir).map_err(err)?;
    let sides = Sides::read(&repo, file)?;
    let disk = read_disk(&locate(&repo, file)?)?;

    let (mut algorithm, mut disk_text) = (None, None);
    if let Some(bytes) = &disk {
        let text = std::str::from_utf8(bytes).ok().map(str::to_string);
        if let Some(text) = &text {
            algorithm = untouched(&repo, dir, file, &sides, text)?;
        }
        if algorithm.is_none() {
            // As git would store it: the repository may convert the file on checkout (its encoding, for example).
            let stored = ops::git(dir, &["hash-object", "-w", "--", file])
                .ok()
                .and_then(|id| repo.find_blob(Oid::from_str(&id).ok()?).ok())
                .and_then(|b| String::from_utf8(b.content().to_vec()).ok())
                .or(text.clone())
                .filter(|t| !t.contains('\0'));
            if let Some(stored) = stored.as_ref().filter(|s| Some(*s) != text.as_ref()) {
                algorithm = untouched(&repo, dir, file, &sides, stored)?;
            }
            disk_text = stored.filter(|_| algorithm.is_none()).map(|t| plain(&t));
        }
    }

    let base = sides.base.as_ref().map(|s| s.shown_lines(&repo)).transpose()?;
    let segments = merge_blobs(dir, algorithm.unwrap_or("histogram"), base, sides.ours.shown_lines(&repo)?, sides.theirs.shown_lines(&repo)?)?;
    let sample = disk.as_deref().unwrap_or(sides.ours.raw.as_bytes());
    Ok(ConflictFile {
        path: file.into(),
        segments: split_additions(segments)?,
        disk: fingerprint(disk.as_deref())?,
        edited: algorithm.is_none(),
        disk_text,
        crlf: sample.windows(2).any(|w| w == b"\r\n"),
        final_newline: sides.pick(Side::final_newline),
    })
}

/// Write the resolved file and stage it. `disk` is the fingerprint `load` gave:
/// if the file changed since then, nothing is touched.
pub fn save(dir: &str, file: &str, text: &str, disk: &str) -> Result<()> {
    let repo = Repository::open(dir).map_err(err)?;
    let sides = Sides::read(&repo, file)?;
    // Also when it can't be read as before: it may be a symbolic link or a folder now.
    let current = || {
        locate(&repo, file)
            .and_then(|path| read_disk(&path).map(|bytes| (path, bytes)))
            .ok()
            .filter(|(_, bytes)| fingerprint(bytes.as_deref()).is_ok_and(|f| f == disk))
            .ok_or_else(|| Error::new("conflictChangedOnDisk"))
    };
    let (path, before) = current()?;

    // git itself converts it as in a checkout: line endings, encoding and filters.
    let id = ops::git_stdin(dir, &["hash-object", "-w", "--stdin"], sides.stored(text)?.as_ref())?;
    let bytes = git_bytes(dir, &["cat-file", "--filters", &format!("--path={file}"), &id])?;

    let permissions = fs::metadata(&path).ok().map(|m| m.permissions());
    replace(&path, &bytes, permissions.clone(), sides.executable, || current().map(drop))?;
    // Literal: "[a].txt" must not match "a.txt" too.
    ops::git(dir, &["add", "--", &format!(":(top,literal){file}")]).map(drop).inspect_err(|_| {
        // Another git may be running. Leave the file as it was, so saving again works.
        let _ = match before {
            Some(before) => replace(&path, &before, permissions, false, || Ok(())),
            None => fs::remove_file(&path).map_err(Error::from),
        };
    })
}

/// How many conflicted files to look at before taking that there is work in them.
const LOOKED_AT: usize = 2000;

/// Whether there is work in the conflicts of the operation in progress, which aborting
/// would lose: files already settled, which git remembers until the commit; files changed
/// since git left them; or commits already made by a rebase, or by a cherry-pick or a
/// revert of several commits. Quick, and stops at the first.
pub fn has_resolved(dir: &str) -> Result<bool> {
    let repo = Repository::open(dir).map_err(err)?;
    let git_dir = repo.path();
    let step = |file: &str| fs::read_to_string(git_dir.join(file)).ok().and_then(|n| n.trim().parse::<u32>().ok());
    if step("rebase-merge/msgnum").or_else(|| step("rebase-apply/next")).is_some_and(|n| n > 1) {
        return Ok(true);
    }
    // A cherry-pick or revert of several commits goes back to where it started.
    let started = fs::read_to_string(git_dir.join("sequencer/head")).ok();
    let now = repo.head().ok().and_then(|h| h.target()).map(|id| id.to_string());
    if started.is_some_and(|s| Some(s.trim().to_string()) != now) {
        return Ok(true);
    }
    if !ops::git(dir, &["ls-files", "--resolve-undo"])?.is_empty() {
        return Ok(true);
    }
    // Git writes the files before saying what it is doing: one changed after that has been edited.
    let Some(stopped) = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"].iter().find_map(|f| fs::metadata(git_dir.join(f)).and_then(|m| m.modified()).ok()) else {
        return Ok(true);
    };
    let index = repo.index().map_err(err)?;
    let workdir = repo.workdir().ok_or("Repositorio sin directorio de trabajo")?;
    let mut paths: Vec<PathBuf> = Vec::new();
    for conflict in index.conflicts().map_err(err)? {
        let conflict = conflict.map_err(err)?;
        if let Some(entry) = conflict.our.or(conflict.their).or(conflict.ancestor) {
            paths.push(workdir.join(String::from_utf8_lossy(&entry.path).as_ref()));
        }
        if paths.len() > LOOKED_AT {
            return Ok(true);
        }
    }
    Ok(paths.iter().any(|path| fs::symlink_metadata(path).and_then(|m| m.modified()).is_ok_and(|changed| changed > stopped)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{commit, create_branch, git, sequence, stage_all};
    use crate::worktree::working_status;

    fn repo(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("gitopen-conflicts-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let d = dir.to_str().unwrap().to_string();
        ops::init(&d).unwrap();
        for (key, value) in [("user.name", "Ada"), ("user.email", "ada@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            git(&d, &["config", key, value]).unwrap();
        }
        git(&d, &["checkout", "-q", "-b", "main"]).unwrap();
        d
    }

    fn write(dir: &str, file: &str, text: &str) {
        let path = Path::new(dir).join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn read(dir: &str, file: &str) -> String {
        fs::read_to_string(Path::new(dir).join(file)).unwrap()
    }

    fn commit_all(dir: &str, message: &str) {
        stage_all(dir).unwrap();
        commit(dir, message, false).unwrap();
    }

    /// `main` with our version and `feature` with theirs, ready to merge. Without a base, both add the file.
    fn branches(name: &str, files: &[(&str, Option<&str>, &str, &str)]) -> String {
        let d = repo(name);
        write(&d, "other.txt", "x\n");
        files.iter().for_each(|(f, base, ..)| base.iter().for_each(|b| write(&d, f, b)));
        commit_all(&d, "base");
        create_branch(&d, "feature", None, true).unwrap();
        files.iter().for_each(|(f, _, _, theirs)| write(&d, f, theirs));
        commit_all(&d, "theirs");
        git(&d, &["switch", "-q", "main"]).unwrap();
        files.iter().for_each(|(f, _, ours, _)| write(&d, f, ours));
        commit_all(&d, "ours");
        d
    }

    fn conflict(name: &str, file: &str, base: Option<&str>, ours: &str, theirs: &str) -> String {
        let d = branches(name, &[(file, base, ours, theirs)]);
        ops::merge(&d, "feature", false).unwrap_err();
        d
    }

    /// What the interface sends when every conflict is resolved with `choose(base, ours, theirs)`.
    fn resolved(c: &ConflictFile, choose: impl Fn(&[String], &[String], &[String]) -> Vec<String>) -> String {
        let lines: Vec<String> = c
            .segments
            .iter()
            .flat_map(|s| match s {
                Segment::Clean { lines } => lines.clone(),
                Segment::Conflict { base, ours, theirs } => choose(base, ours, theirs),
            })
            .collect();
        lines.join("\n") + if c.final_newline && !lines.is_empty() { "\n" } else { "" }
    }

    fn all_ours(c: &ConflictFile) -> String {
        resolved(c, |_, ours, _| ours.to_vec())
    }

    fn all_theirs(c: &ConflictFile) -> String {
        resolved(c, |_, _, theirs| theirs.to_vec())
    }

    fn both(c: &ConflictFile) -> String {
        resolved(c, |_, ours, theirs| [ours, theirs].concat())
    }

    fn conflicts(c: &ConflictFile) -> usize {
        c.segments.iter().filter(|s| matches!(s, Segment::Conflict { .. })).count()
    }

    fn clean(lines: &[&str]) -> Segment {
        Segment::Clean { lines: strings(lines) }
    }

    fn disputed(base: &[&str], ours: &[&str], theirs: &[&str]) -> Segment {
        Segment::Conflict { base: strings(base), ours: strings(ours), theirs: strings(theirs) }
    }

    const BASE: &str = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";

    /// Two conflicts, and a change of each side that isn't one.
    fn two_conflicts(name: &str) -> String {
        let ours = BASE.replace("one", "ONE").replace("three", "our 3").replace("seven", "our 7");
        let theirs = BASE.replace("three", "their 3").replace("five", "FIVE").replace("seven", "their 7\nand more");
        conflict(name, "f.txt", Some(BASE), &ours, &theirs)
    }

    /// xorshift: the same files in every run.
    struct Random(u64);

    impl Random {
        fn below(&mut self, n: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 % n as u64) as usize
        }

        /// Few different lines, so that they repeat and diffs have to choose.
        fn line(&mut self) -> String {
            ["{", "}", "", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m"][self.below(16)].to_string()
        }

        fn lines(&mut self, count: usize) -> Vec<String> {
            (0..count).map(|_| self.line()).collect()
        }

        fn edited(&mut self, lines: &[String]) -> Vec<String> {
            let mut lines = lines.to_vec();
            for _ in 0..=self.below(4) {
                let at = self.below(lines.len() + 1);
                let end = (at + self.below(4)).min(lines.len());
                let count = self.below(4);
                let new = self.lines(count);
                lines.splice(at..end, new);
            }
            lines
        }
    }

    /// The merge, written as git writes it with `merge.conflictStyle=zdiff3`.
    fn with_markers(segments: &[Segment], labels: [&str; 3]) -> String {
        let mut out = Vec::new();
        for s in segments {
            match s {
                Segment::Clean { lines } => out.extend(lines.clone()),
                Segment::Conflict { base, ours, theirs } => {
                    out.push(format!("<<<<<<< {}", labels[0]));
                    out.extend(ours.clone());
                    out.push(format!("||||||| {}", labels[1]));
                    out.extend(base.clone());
                    out.push("=======".into());
                    out.extend(theirs.clone());
                    out.push(format!(">>>>>>> {}", labels[2]));
                }
            }
        }
        out.iter().map(|l| format!("{}\n", l.trim_end())).collect()
    }

    /// Hundreds of files merged at once by git itself, which is the one to match.
    #[test]
    fn knows_whether_aborting_would_lose_something() {
        let d = repo("abort");
        write(&d, "a.txt", "one\n");
        write(&d, "b.txt", "one\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        create_branch(&d, "other", None, true).unwrap();
        write(&d, "a.txt", "theirs\n");
        write(&d, "b.txt", "theirs\n");
        stage_all(&d).unwrap();
        commit(&d, "other", false).unwrap();
        git(&d, &["checkout", "-q", "main"]).unwrap();
        write(&d, "a.txt", "ours\n");
        write(&d, "b.txt", "ours\n");
        stage_all(&d).unwrap();
        commit(&d, "ours", false).unwrap();

        let merge = || assert!(git(&d, &["merge", "other"]).is_err());
        merge();
        assert!(!has_resolved(&d).unwrap());
        // Changed in an editor, and not staged yet.
        std::thread::sleep(std::time::Duration::from_millis(20));
        write(&d, "a.txt", "both\n");
        assert!(has_resolved(&d).unwrap());
        sequence(&d, "abort").unwrap();

        merge();
        ops::resolve(&d, "b.txt", "ours").unwrap();
        assert!(has_resolved(&d).unwrap());
        sequence(&d, "abort").unwrap();

        merge();
        assert!(!has_resolved(&d).unwrap());
        sequence(&d, "abort").unwrap();

        // The second commit of a rebase: the first is done again already.
        write(&d, "c.txt", "new\n");
        stage_all(&d).unwrap();
        commit(&d, "new file", false).unwrap();
        git(&d, &["checkout", "-q", "-b", "two", "main~2"]).unwrap();
        write(&d, "d.txt", "new\n");
        stage_all(&d).unwrap();
        commit(&d, "no conflict", false).unwrap();
        write(&d, "a.txt", "mine\n");
        stage_all(&d).unwrap();
        commit(&d, "conflict", false).unwrap();
        assert!(git(&d, &["rebase", "main"]).is_err());
        assert!(has_resolved(&d).unwrap());
        sequence(&d, "abort").unwrap();

        // The same with a cherry-pick of several commits, and a revert.
        git(&d, &["checkout", "-q", "main"]).unwrap();
        assert!(git(&d, &["cherry-pick", "two~1", "two"]).is_err());
        assert!(has_resolved(&d).unwrap());
        sequence(&d, "abort").unwrap();
        assert!(git(&d, &["cherry-pick", "two"]).is_err());
        assert!(!has_resolved(&d).unwrap());
        sequence(&d, "abort").unwrap();
        for (file, text) in [("e.txt", "extra\n"), ("a.txt", "second\n"), ("a.txt", "third\n")] {
            write(&d, file, text);
            stage_all(&d).unwrap();
            commit(&d, text, false).unwrap();
        }
        // The first goes back cleanly; the second clashes with the third.
        assert!(git(&d, &["revert", "--no-edit", "HEAD~2", "HEAD~1"]).is_err());
        assert!(has_resolved(&d).unwrap());
        sequence(&d, "abort").unwrap();
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn tells_quickly_about_many_conflicts() {
        let d = repo("abort-many");
        let all = |text: &str| (0..400).for_each(|i| write(&d, &format!("f{i}.txt"), text));
        all("one\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        create_branch(&d, "other", None, true).unwrap();
        all("theirs\n");
        stage_all(&d).unwrap();
        commit(&d, "other", false).unwrap();
        git(&d, &["checkout", "-q", "main"]).unwrap();
        all("ours\n");
        stage_all(&d).unwrap();
        commit(&d, "ours", false).unwrap();
        assert!(git(&d, &["merge", "other"]).is_err());
        let start = std::time::Instant::now();
        assert!(!has_resolved(&d).unwrap());
        assert!(start.elapsed() < std::time::Duration::from_secs(2), "{:?}", start.elapsed());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn merges_like_git() {
        let mut random = Random(0x2545_f491_4f6c_dd1d);
        let files: Vec<(String, Option<String>, String, String)> = (0..250)
            .map(|i| {
                let text = |lines: &[String]| lines.iter().map(|l| format!("{l}\n")).collect::<String>();
                let count = random.below(25);
                let base = random.lines(count);
                let (ours, theirs) = (random.edited(&base), random.edited(&base));
                // One in ten is added by both sides.
                (format!("{i:03}.txt"), (i % 10 > 0).then(|| text(&base)), text(&ours), text(&theirs))
            })
            .collect();
        let files: Vec<_> = files.iter().map(|(f, b, o, t)| (f.as_str(), b.as_deref(), o.as_str(), t.as_str())).collect();
        let d = branches("random", &files);

        // git's own answers, each one in a branch.
        let answer = |branch: &str, options: &[&str]| -> Vec<String> {
            create_branch(&d, branch, Some("main"), true).unwrap();
            let _ = git(&d, &[&["merge", "-q"], options, &["feature"]].concat());
            let texts = files.iter().map(|(f, ..)| read(&d, f)).collect();
            git(&d, &["reset", "-q", "--hard"]).unwrap();
            texts
        };
        let (ours, theirs) = (answer("all-ours", &["-Xours"]), answer("all-theirs", &["-Xtheirs"]));

        git(&d, &["switch", "-q", "main"]).unwrap();
        git(&d, &["config", "merge.conflictStyle", "zdiff3"]).unwrap();
        // The exact reason: failing for another one would look like a merge without conflicts.
        let mut error = ops::merge(&d, "feature", false).unwrap_err();
        // With the computer very busy, git itself sometimes can't write one of the many
        // objects ("Invalid argument", seen on macOS) and gives up before merging.
        if error.text().contains("unable to create temporary file") {
            git(&d, &["reset", "-q", "--hard"]).unwrap();
            error = ops::merge(&d, "feature", false).unwrap_err();
        }
        assert_eq!(error, "conflicts");

        let in_conflict = list(&d).unwrap();
        assert!(in_conflict.len() > 120, "{}", in_conflict.len());
        let repo = Repository::open(&d).unwrap();
        for (i, (file, ..)) in files.iter().enumerate().filter(|(_, f)| in_conflict.iter().any(|c| c == f.0)) {
            let c = load(&d, file).unwrap();
            assert!(!c.edited, "{file}");
            assert!(conflicts(&c) > 0, "{file}");
            assert_eq!(all_ours(&c), ours[i], "{file}");
            assert_eq!(all_theirs(&c), theirs[i], "{file}");

            let disk = read(&d, file);
            let label = disk.lines().find_map(|l| l.strip_prefix("||||||| ")).unwrap_or_default().to_string();
            let sides = Sides::read(&repo, file).unwrap();
            let merged = merge_blobs(&d, "histogram", sides.base.as_ref().map(Side::stored_lines), sides.ours.stored_lines(), sides.theirs.stored_lines()).unwrap();
            assert_eq!(with_markers(&merged, ["HEAD", &label, "feature"]), disk, "{file}");
        }
    }

    /// The same with git's other algorithm, which the module uses inside one process.
    #[test]
    fn merges_like_git_merge_file() {
        let d = repo("merge-file");
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        for i in 0..200 {
            let count = random.below(25);
            let base = random.lines(count);
            let (ours, theirs) = (random.edited(&base), random.edited(&base));
            let versions = [&base, &ours, &theirs].map(|v| v.iter().map(|l| format!("{l}\n")).collect::<String>());
            let names = ["base", "ours", "theirs"];
            names.iter().zip(&versions).for_each(|(n, v)| write(&d, n, v));
            let (a, b) = (myers(&versions[0], &versions[1]).unwrap(), myers(&versions[0], &versions[2]).unwrap());
            let [base, ours, theirs] = versions.each_ref().map(|v| v.split_inclusive('\n').collect::<Vec<_>>());
            let merged = merge(&base, &ours, &theirs, &a, &b);
            for (flag, pick) in [("--ours", Pick::Ours), ("--theirs", Pick::Theirs)] {
                let expected = git_bytes(&d, &["merge-file", "-p", flag, "ours", "base", "theirs"]).unwrap();
                assert_eq!(joined(&merged, pick), String::from_utf8(expected).unwrap(), "{flag} {i}");
            }
        }
    }

    #[test]
    fn changes_that_touch_are_a_conflict() {
        let merged = |base: &str, ours: &str, theirs: &str| {
            let [base, ours, theirs] = [base, ours, theirs].map(|t| t.split_whitespace().map(|w| format!("{w}\n")).collect::<String>());
            let lines = |t: &str| t.lines().map(String::from).collect::<Vec<_>>();
            let (b, o, t) = (lines(&base), lines(&ours), lines(&theirs));
            merge(&refs(&b), &refs(&o), &refs(&t), &myers(&base, &ours).unwrap(), &myers(&base, &theirs).unwrap())
        };
        // Only one side, or both the same.
        assert_eq!(merged("a b c d", "A b c d", "a b c D e"), [clean(&["A", "b", "c", "D", "e"])]);
        assert_eq!(merged("a b c", "a X c", "a X c"), [clean(&["a", "X", "c"])]);
        assert_eq!(merged("a b c", "a c", "a c"), [clean(&["a", "c"])]);
        // Next to each other, with no line between them.
        assert_eq!(merged("a b c d", "a B c d", "a b C d"), [clean(&["a"]), disputed(&["b", "c"], &["B", "c"], &["b", "C"]), clean(&["d"])]);
        // What both sides share at the ends is out of the conflict.
        assert_eq!(merged("a b c", "a X 1 Y c", "a X 2 Y c"), [clean(&["a", "X"]), disputed(&["b"], &["1"], &["2"]), clean(&["Y", "c"])]);
        // Removed by one side, changed by the other.
        assert_eq!(merged("a b c", "a c", "a B c"), [clean(&["a"]), disputed(&["b"], &[], &["B"]), clean(&["c"])]);
        assert_eq!(merged("", "", ""), []);
    }

    #[test]
    fn merge_with_several_conflicts() {
        let d = two_conflicts("merge");
        assert_eq!(list(&d).unwrap(), ["f.txt"]);
        let c = load(&d, "f.txt").unwrap();
        assert_eq!(
            c.segments,
            [
                clean(&["ONE", "two"]),
                disputed(&["three"], &["our 3"], &["their 3"]),
                clean(&["four", "FIVE", "six"]),
                disputed(&["seven"], &["our 7"], &["their 7", "and more"]),
                clean(&["eight", "nine"]),
            ]
        );
        assert!(!c.edited && c.disk_text.is_none() && !c.crlf && c.final_newline);
        let json = serde_json::to_value(&c).unwrap();
        assert_eq!(json["segments"][1], serde_json::json!({ "type": "conflict", "base": ["three"], "ours": ["our 3"], "theirs": ["their 3"] }));
        assert_eq!(json["finalNewline"], true);

        save(&d, "f.txt", &both(&c), &c.disk).unwrap();
        assert_eq!(load(&d, "f.txt").unwrap_err(), "conflictGone");
        assert_eq!(save(&d, "f.txt", "late\n", &c.disk).unwrap_err(), "conflictGone");
        assert!(list(&d).unwrap().is_empty());
        sequence(&d, "continue").unwrap();
        assert_eq!(working_status(&d).unwrap().state, "clean");
        assert_eq!(git(&d, &["show", "HEAD:f.txt"]).unwrap(), "ONE\ntwo\nour 3\ntheir 3\nfour\nFIVE\nsix\nour 7\ntheir 7\nand more\neight\nnine");
        // No temporary files left behind.
        assert!(working_status(&d).unwrap().unstaged.is_empty());
    }

    #[test]
    fn rebase_with_several_conflicts() {
        let d = two_conflicts("rebase");
        sequence(&d, "abort").unwrap();
        git(&d, &["switch", "-q", "feature"]).unwrap();
        write(&d, "f.txt", &read(&d, "f.txt").replace("their", "THEIR"));
        commit_all(&d, "theirs again");

        ops::rebase(&d, "main").unwrap_err();
        // In a rebase, "ours" is the branch it goes onto.
        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited);
        assert_eq!(conflicts(&c), 2);
        assert!(all_ours(&c).contains("our 3"));
        save(&d, "f.txt", &both(&c), &c.disk).unwrap();

        // The second commit stops too.
        sequence(&d, "continue").unwrap_err();
        let c = load(&d, "f.txt").unwrap();
        assert_eq!(conflicts(&c), 2);
        save(&d, "f.txt", &all_theirs(&c), &c.disk).unwrap();
        sequence(&d, "continue").unwrap();
        assert_eq!(working_status(&d).unwrap().state, "clean");
        assert_eq!(read(&d, "f.txt"), "ONE\ntwo\nTHEIR 3\nfour\nFIVE\nsix\nTHEIR 7\nand more\neight\nnine\n");
    }

    #[test]
    fn crlf_in_the_repository() {
        let crlf = |t: &str| t.replace('\n', "\r\n");
        let d = conflict("crlf", "f.txt", Some(&crlf("a\nb\nc\n")), &crlf("a\nours\nc\n"), &crlf("a\ntheirs\nc\n"));
        let c = load(&d, "f.txt").unwrap();
        assert!(c.crlf && !c.edited);
        assert_eq!(c.segments, [clean(&["a"]), disputed(&["b"], &["ours"], &["theirs"]), clean(&["c"])]);
        save(&d, "f.txt", &both(&c), &c.disk).unwrap();
        assert_eq!(read(&d, "f.txt"), "a\r\nours\r\ntheirs\r\nc\r\n");
        assert_eq!(git(&d, &["diff", "--cached", "--numstat"]).unwrap(), "1\t0\tf.txt");

        // A side that only changed the line endings keeps them, and that is not a conflict.
        let d = conflict("to-crlf", "f.txt", Some("a\nb\nc\n"), "a\nours\nc\n", &crlf("a\nb\nc\nd\n"));
        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited);
        assert_eq!(c.segments, [clean(&["a", "ours", "c", "d"])]);
        save(&d, "f.txt", &all_ours(&c), &c.disk).unwrap();
        assert_eq!(read(&d, "f.txt"), "a\r\nours\r\nc\r\nd\r\n");
    }

    #[test]
    fn crlf_only_on_checkout() {
        let d = repo("crlf-checkout");
        write(&d, ".gitattributes", "* text=auto eol=crlf\n");
        write(&d, "f.txt", "a\nb\nc\n");
        commit_all(&d, "base");
        create_branch(&d, "feature", None, true).unwrap();
        write(&d, "f.txt", "a\ntheirs\nc\n");
        commit_all(&d, "theirs");
        git(&d, &["switch", "-q", "main"]).unwrap();
        write(&d, "f.txt", "a\nours\nc\n");
        commit_all(&d, "ours");
        ops::merge(&d, "feature", false).unwrap_err();

        assert!(read(&d, "f.txt").contains("ours\r\n"));
        let c = load(&d, "f.txt").unwrap();
        assert!(c.crlf && !c.edited);
        save(&d, "f.txt", &both(&c), &c.disk).unwrap();
        assert_eq!(read(&d, "f.txt"), "a\r\nours\r\ntheirs\r\nc\r\n");
        assert_eq!(git(&d, &["show", ":f.txt"]).unwrap(), "a\nours\ntheirs\nc");
        assert!(working_status(&d).unwrap().unstaged.is_empty());
    }

    #[test]
    fn mixed_line_endings_stay_where_they_were() {
        let base = "a\r\nb\nc\r\nd\ne\r\n";
        let d = conflict("mixed", "f.txt", Some(base), &base.replace("c\r", "ours\r"), &base.replace("c\r", "theirs\r").replace("e\r", "E\r"));
        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited);
        save(&d, "f.txt", &both(&c).replace("theirs\n", "theirs\nmine\n"), &c.disk).unwrap();
        assert_eq!(read(&d, "f.txt"), "a\r\nb\nours\r\ntheirs\r\nmine\r\nd\nE\r\n");
    }

    #[test]
    fn other_encoding_on_checkout() {
        let d = repo("encoding");
        let utf16 = |t: &str| [&[0xff, 0xfe][..], &t.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>()].concat();
        let put = |t: &str| fs::write(Path::new(&d).join("f.txt"), utf16(t)).unwrap();
        write(&d, ".gitattributes", "f.txt text working-tree-encoding=UTF-16LE-BOM eol=lf\n");
        put("a\nb\nc\n");
        commit_all(&d, "base");
        create_branch(&d, "feature", None, true).unwrap();
        put("a\nñ\nc\n");
        commit_all(&d, "theirs");
        git(&d, &["switch", "-q", "main"]).unwrap();
        put("a\n🎉\nc\n");
        commit_all(&d, "ours");
        ops::merge(&d, "feature", false).unwrap_err();

        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited);
        assert_eq!(c.segments, [clean(&["a"]), disputed(&["b"], &["🎉"], &["ñ"]), clean(&["c"])]);
        put("a\nmío\nc\n");
        let c = load(&d, "f.txt").unwrap();
        assert_eq!((c.edited, c.disk_text.as_deref()), (true, Some("a\nmío\nc\n")));
        save(&d, "f.txt", "a\nñ🎉\nc\n", &c.disk).unwrap();
        assert_eq!(fs::read(Path::new(&d).join("f.txt")).unwrap(), utf16("a\nñ🎉\nc\n"));
    }

    #[test]
    fn byte_order_mark_and_no_final_newline() {
        let d = conflict("bom", "f.txt", Some("\u{feff}a\nb\nc"), "\u{feff}ours\nb\nc", "\u{feff}theirs\nb\nc");
        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited && !c.final_newline);
        assert_eq!(c.segments, [disputed(&["a"], &["ours"], &["theirs"]), clean(&["b", "c"])]);
        save(&d, "f.txt", &both(&c), &c.disk).unwrap();
        assert_eq!(read(&d, "f.txt"), "\u{feff}ours\ntheirs\nb\nc");

        // In the last line, where git has to add a line break before its marker.
        let d = conflict("no-newline", "f.txt", Some("a\nb"), "a\nours", "a\ntheirs");
        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited && !c.final_newline);
        save(&d, "f.txt", &all_theirs(&c), &c.disk).unwrap();
        assert_eq!(read(&d, "f.txt"), "a\ntheirs");

        // One side adds the line break and the other changes the line.
        let d = conflict("add-newline", "f.txt", Some("a\nb"), "a\nours", "a\nb\n");
        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited && c.final_newline);
        assert_eq!(all_ours(&c), "a\nours\n");
    }

    #[test]
    fn notices_the_users_edits() {
        let d = two_conflicts("edited");
        let left = read(&d, "f.txt");
        for edited in [
            left.replace("two", "2"),
            left.replace("our 3", "my 3"),
            left.replace(">>>>>>> feature\n", ""),
            left.replace("=======\n", ""),
            BASE.to_string(),
            String::new(),
        ] {
            write(&d, "f.txt", &edited);
            let c = load(&d, "f.txt").unwrap();
            assert_eq!((c.edited, c.disk_text.as_deref()), (true, Some(edited.as_str())));
            // The conflicts still come from the index.
            assert_eq!(conflicts(&c), 2);
        }
        fs::write(Path::new(&d).join("f.txt"), b"caf\xe9\n").unwrap();
        let c = load(&d, "f.txt").unwrap();
        assert_eq!((c.edited, c.disk_text), (true, None));

        fs::remove_file(Path::new(&d).join("f.txt")).unwrap();
        let c = load(&d, "f.txt").unwrap();
        assert_eq!((c.edited, c.disk_text.as_deref(), c.disk.as_str()), (true, None, ""));
        save(&d, "f.txt", "back\n", "").unwrap();
        assert_eq!(read(&d, "f.txt"), "back\n");
    }

    /// The file git leaves looks different with each setting; none of them is an edit.
    #[test]
    fn git_settings_are_not_edits() {
        let d = two_conflicts("settings");
        for style in ["merge", "diff3"] {
            // This one merges with another algorithm, and writes other labels.
            git(&d, &["checkout", "-q", &format!("--conflict={style}"), "--", "f.txt"]).unwrap();
            assert!(!load(&d, "f.txt").unwrap().edited, "{style}");
        }
        fs::write(Path::new(&d).join(".git/info/attributes"), "f.txt conflict-marker-size=12\n").unwrap();
        git(&d, &["checkout", "-q", "--merge", "--", "f.txt"]).unwrap();
        assert!(read(&d, "f.txt").contains("<<<<<<<<<<<< "));
        assert!(!load(&d, "f.txt").unwrap().edited);
    }

    #[test]
    fn refuses_a_file_that_changed_on_disk() {
        let d = two_conflicts("changed");
        let c = load(&d, "f.txt").unwrap();
        write(&d, "f.txt", "meanwhile\n");
        assert_eq!(save(&d, "f.txt", "mine\n", &c.disk).unwrap_err(), "conflictChangedOnDisk");
        assert_eq!(read(&d, "f.txt"), "meanwhile\n");
        fs::remove_file(Path::new(&d).join("f.txt")).unwrap();
        assert_eq!(save(&d, "f.txt", "mine\n", &c.disk).unwrap_err(), "conflictChangedOnDisk");
        assert_eq!(list(&d).unwrap(), ["f.txt"]);
    }

    #[test]
    fn leaves_the_file_as_it_was_if_it_cannot_be_staged() {
        let d = two_conflicts("locked");
        let (c, left) = (load(&d, "f.txt").unwrap(), read(&d, "f.txt"));
        let lock = Path::new(&d).join(".git/index.lock");
        fs::write(&lock, "").unwrap();
        assert!(save(&d, "f.txt", "mine\n", &c.disk).unwrap_err().text().contains("index.lock"));
        assert_eq!(read(&d, "f.txt"), left);
        fs::remove_file(lock).unwrap();
        save(&d, "f.txt", "mine\n", &c.disk).unwrap();
    }

    #[test]
    fn both_added_with_odd_names() {
        let names = ["con espacios y eñe 🎉.txt", "sub dir/[a].txt", "sub dir/a.txt", "-n.txt"];
        let files: Vec<_> = names.iter().map(|n| (*n, None, "1\n2\n3\n4\nours\n", "1\n2\n3\n4\ntheirs\n")).collect();
        let d = branches("added", &files);
        // Tracked, although it is ignored.
        write(&d, ".git/info/exclude", "*.txt\n");
        ops::merge(&d, "feature", false).unwrap_err();
        let mut left = list(&d).unwrap();
        assert_eq!(left, ["-n.txt", "con espacios y eñe 🎉.txt", "sub dir/[a].txt", "sub dir/a.txt"]);
        while !left.is_empty() {
            let name = left.remove(0);
            let c = load(&d, &name).unwrap();
            assert!(!c.edited, "{name}");
            assert_eq!(c.segments, [clean(&["1", "2", "3", "4"]), disputed(&[], &["ours"], &["theirs"])]);
            save(&d, &name, &both(&c), &c.disk).unwrap();
            assert_eq!(list(&d).unwrap(), left);
        }
        sequence(&d, "continue").unwrap();
    }

    #[test]
    fn both_added_is_split_by_what_they_share() {
        let shared = "1\n2\n3\n4\n";
        let (ours, theirs) = (format!("our a\n{shared}our b\n5\nour c\n"), format!("their a\n{shared}their b\n5\ntheir c\n"));
        let d = conflict("added-split", "f.txt", None, &ours, &theirs);
        let c = load(&d, "f.txt").unwrap();
        assert!(!c.edited);
        // A single line in common is not worth two conflicts.
        assert_eq!(c.segments, [disputed(&[], &["our a"], &["their a"]), clean(&["1", "2", "3", "4"]), disputed(&[], &["our b", "5", "our c"], &["their b", "5", "their c"])]);
        assert_eq!((all_ours(&c), all_theirs(&c)), (ours, theirs));
    }

    #[test]
    fn codes_for_what_is_not_text() {
        let latin = |dir: &str, b: &[u8]| fs::write(Path::new(dir).join("latin.txt"), b).unwrap();
        let d = repo("codes");
        let long = "x\n".repeat(MAX_LINES + 1);
        let versions: [(&str, &[u8]); 3] = [("base", b"\xe9\n"), ("ours", b"\xe1\n"), ("theirs", b"\xed\n")];
        let put = |v: usize| {
            let (word, bytes) = versions[v];
            latin(&d, bytes);
            write(&d, "bin", &format!("\0{word}"));
            write(&d, "long.txt", &format!("{word}\n{long}"));
            write(&d, "big.txt", &format!("{word}{}", "x".repeat(MAX_BYTES)));
            write(&d, "mac.txt", &format!("{word}\rold\n"));
            write(&d, "whole.lock", &format!("{word}\n"));
            write(&d, "gone.txt", &format!("{word}\n"));
        };
        put(0);
        write(&d, ".gitattributes", "*.lock -merge\n");
        commit_all(&d, "base");
        create_branch(&d, "feature", None, true).unwrap();
        put(2);
        fs::remove_file(Path::new(&d).join("gone.txt")).unwrap();
        commit_all(&d, "theirs");
        git(&d, &["switch", "-q", "main"]).unwrap();
        put(1);
        commit_all(&d, "ours");
        ops::merge(&d, "feature", false).unwrap_err();

        assert_eq!(list(&d).unwrap().len(), 7);
        for (file, code) in [
            ("latin.txt", "conflictNotText"),
            ("bin", "conflictBinary"),
            ("long.txt", "conflictTooLarge"),
            ("big.txt", "conflictTooLarge"),
            ("mac.txt", "conflictNotText"),
            ("whole.lock", "conflictBinary"),
            ("gone.txt", "conflictDeleted"),
            (".gitattributes", "conflictGone"),
        ] {
            assert_eq!(load(&d, file).unwrap_err(), code, "{file}");
            assert_eq!(save(&d, file, "x\n", "").unwrap_err(), code, "{file}");
        }
    }

    #[test]
    fn submodule_in_conflict() {
        let d = repo("submodule");
        let point = |sha: &str| git(&d, &["update-index", "--add", "--cacheinfo", &format!("160000,{},lib", sha.repeat(40))]).unwrap();
        point("1");
        commit(&d, "base", false).unwrap();
        git(&d, &["branch", "feature"]).unwrap();
        point("2");
        commit(&d, "ours", false).unwrap();
        git(&d, &["symbolic-ref", "HEAD", "refs/heads/feature"]).unwrap();
        point("3");
        commit(&d, "theirs", false).unwrap();
        git(&d, &["merge", "main"]).unwrap_err();
        assert_eq!(load(&d, "lib").unwrap_err(), "conflictSubmodule");
    }

    #[cfg(unix)]
    #[test]
    fn keeps_the_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let d = repo("exec");
        let path = Path::new(&d).join("run.sh");
        let mode = || fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        write(&d, "run.sh", "base\n");
        fs::set_permissions(&path, Permissions::from_mode(0o755)).unwrap();
        commit_all(&d, "base");
        create_branch(&d, "feature", None, true).unwrap();
        write(&d, "run.sh", "theirs\n");
        commit_all(&d, "theirs");
        git(&d, &["switch", "-q", "main"]).unwrap();
        write(&d, "run.sh", "ours\n");
        commit_all(&d, "ours");
        ops::merge(&d, "feature", false).unwrap_err();

        fs::set_permissions(&path, Permissions::from_mode(0o750)).unwrap();
        let c = load(&d, "run.sh").unwrap();
        save(&d, "run.sh", "both\n", &c.disk).unwrap();
        assert_eq!(mode(), 0o750);
        assert!(git(&d, &["ls-files", "-s"]).unwrap().starts_with("100755"));

        // Also when the file has to be created again.
        git(&d, &["merge", "--abort"]).unwrap();
        ops::merge(&d, "feature", false).unwrap_err();
        fs::remove_file(&path).unwrap();
        save(&d, "run.sh", "both\n", "").unwrap();
        assert_eq!(mode() & 0o100, 0o100);
    }

    #[cfg(unix)]
    #[test]
    fn never_writes_through_a_symbolic_link() {
        let outside = repo("outside");
        write(&outside, "f.txt", "outside\n");
        let d = conflict("symlink", "dir/f.txt", Some("a\n"), "ours\n", "theirs\n");
        let c = load(&d, "dir/f.txt").unwrap();
        let (dir, file) = (Path::new(&d).join("dir"), Path::new(&d).join("dir/f.txt"));
        let fingerprint = fingerprint(Some(b"outside\n")).unwrap();

        fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(Path::new(&outside).join("f.txt"), &file).unwrap();
        for disk in [&c.disk, &fingerprint, ""] {
            assert_eq!(save(&d, "dir/f.txt", "mine\n", disk).unwrap_err(), "conflictChangedOnDisk");
        }
        assert_eq!(load(&d, "dir/f.txt").unwrap_err(), "conflictNotText");

        fs::remove_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(&outside, &dir).unwrap();
        for disk in [&c.disk, &fingerprint, ""] {
            assert_eq!(save(&d, "dir/f.txt", "mine\n", disk).unwrap_err(), "conflictChangedOnDisk");
        }
        assert_eq!(read(&outside, "f.txt"), "outside\n");
    }
}
