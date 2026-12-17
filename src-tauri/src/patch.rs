//! Patches with only some of a file's changed lines, ready for `git apply`.
//!
//! Everything here is bytes: a file may not be UTF-8, and one converted
//! character is enough for the patch to change lines nobody chose.

use std::collections::BTreeMap;

use git2::{Delta, ObjectType, Oid, Patch};

use crate::git::Result;
use crate::ops::{self, LinePick};
use crate::worktree::{DiffOpts, DiffSource, build_diff, delta_index, delta_paths, err, open};

const STALE: &str = "El archivo ha cambiado desde que viste este diff. Revísalo y vuelve a intentarlo.";
const NOTHING: &str = "No has elegido ninguna línea cambiada.";
const FILTERED: &str = "Este archivo pasa por un filtro de Git, así que solo se puede preparar entero.";
const NO_NEWLINE: &[u8] = b"\\ No newline at end of file\n";

pub struct Line<'p> {
    /// b'+', b'-', b' ' or b'\\' (the line before has no newline)
    pub kind: u8,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
    /// With its line ending, if it has one.
    pub content: &'p [u8],
}

pub struct Hunk<'p> {
    pub header: String,
    /// First line and number of lines, as in the header.
    old: (u32, u32),
    new: (u32, u32),
    pub lines: Vec<Line<'p>>,
}

pub fn hash(bytes: &[u8]) -> Result<String> {
    Ok(Oid::hash_object(ObjectType::Blob, bytes).map_err(err)?.to_string())
}

impl Hunk<'_> {
    pub fn fingerprint(&self) -> Result<String> {
        let mut bytes = format!("{:?}{:?}\n", self.old, self.new).into_bytes();
        for line in &self.lines {
            bytes.push(line.kind);
            bytes.extend_from_slice(line.content);
        }
        hash(&bytes)
    }
}

/// The only reader of hunks, so that the positions and fingerprints the interface
/// gets are the same ones a pick is checked against.
pub fn read_hunk<'p>(patch: &'p Patch, index: usize) -> Result<Hunk<'p>> {
    let (hunk, n) = patch.hunk(index).map_err(err)?;
    let mut lines = Vec::with_capacity(n);
    for l in 0..n {
        let line = patch.line_in_hunk(index, l).map_err(err)?;
        let content = line.content();
        let (kind, content) = match line.origin() {
            '+' => (b'+', content),
            '-' => (b'-', content),
            // libgit2 tells apart which side lacks the newline, and puts the one
            // that ends the line before at the start of the mark.
            '=' | '<' | '>' => (b'\\', content.strip_prefix(b"\n").unwrap_or(content)),
            _ => (b' ', content),
        };
        lines.push(Line { kind, old_no: line.old_lineno(), new_no: line.new_lineno(), content });
    }
    Ok(Hunk {
        header: String::from_utf8_lossy(hunk.header()).trim_end().to_string(),
        old: (hunk.old_start(), hunk.old_lines()),
        new: (hunk.new_start(), hunk.new_lines()),
        lines,
    })
}

/// Which lines of a hunk the picks choose. The same hunk may come in several.
fn choose(hunk: &Hunk, picks: &[&LinePick]) -> Result<Vec<bool>> {
    let mut chosen = vec![false; hunk.lines.len()];
    for pick in picks {
        let lines = pick.lines.clone().unwrap_or_else(|| (0..chosen.len()).collect());
        let mut any = false;
        for i in lines {
            if matches!(hunk.lines.get(i).ok_or(STALE)?.kind, b'+' | b'-') {
                chosen[i] = true;
                any = true;
            }
        }
        if !any {
            return Err(NOTHING.into());
        }
    }
    Ok(chosen)
}

/// The lines left of a run of changes, in order, with the ones that became context.
///
/// The base has to stay exactly as it is. Going forward it is the old version,
/// so a "-" left out becomes context and a "+" left out is dropped. In a patch
/// applied with `-R` the base is the new version, and it is the other way round.
///
/// A diff lists every "-" of the run before every "+". Kept in that order, choosing
/// the first of two lines edited together would move it below the second. So each
/// chosen line goes next to the one chosen on the other side: the one it replaces.
fn keep_chosen<'p>(run: &[(&Line<'p>, bool)], reverse: bool) -> Vec<(u8, &'p [u8])> {
    let (base, result) = if reverse { (b'+', b'-') } else { (b'-', b'+') };
    let mut produced = run.iter().filter(|(l, chosen)| *chosen && l.kind == result).map(|(l, _)| (result, l.content));
    let mut replaced = run.iter().filter(|(l, chosen)| *chosen && l.kind == base).count();
    let mut kept = Vec::with_capacity(run.len());
    if replaced == 0 && reverse {
        kept.extend(produced.by_ref());
    }
    for (line, chosen) in run.iter().filter(|(l, _)| l.kind == base) {
        kept.push((if *chosen { base } else { b' ' }, line.content));
        if *chosen {
            replaced -= 1;
            // The last one takes whatever is left.
            kept.extend(produced.by_ref().take(if replaced == 0 { usize::MAX } else { 1 }));
        }
    }
    kept.extend(produced);
    kept
}

/// The body of a hunk with only the chosen changes, and how many lines it has on
/// each side: the one the patch is applied to (`base`) and the one it produces.
fn partial(hunk: &Hunk, chosen: &[bool], reverse: bool) -> (Vec<u8>, u32, u32) {
    let (base, result) = if reverse { (b'+', b'-') } else { (b'-', b'+') };
    let lines: Vec<(&Line, bool)> = hunk.lines.iter().zip(chosen.iter().copied()).filter(|(l, _)| l.kind != b'\\').collect();
    let mut kept = Vec::with_capacity(lines.len());
    for run in lines.chunk_by(|(a, _), (b, _)| (a.kind == b' ') == (b.kind == b' ')) {
        if run[0].0.kind == b' ' {
            kept.extend(run.iter().map(|(l, _)| (b' ', l.content)));
        } else {
            kept.extend(keep_chosen(run, reverse));
        }
    }

    let crlf = lines.iter().find(|(l, _)| l.content.ends_with(b"\n")).is_some_and(|(l, _)| l.content.ends_with(b"\r\n"));
    let newline: &[u8] = if crlf { b"\r\n" } else { b"\n" };
    let last = kept.iter().rposition(|(kind, _)| *kind != base);

    let (mut body, mut base_lines, mut result_lines) = (Vec::new(), 0, 0);
    let mut push = |kind: u8, content: &[u8], ending: &[u8]| {
        body.push(kind);
        body.extend_from_slice(content);
        body.extend_from_slice(ending);
        if !body.ends_with(b"\n") {
            body.push(b'\n');
            body.extend_from_slice(NO_NEWLINE);
        }
        base_lines += u32::from(kind != result);
        result_lines += u32::from(kind != base);
    };
    for (i, &(kind, content)) in kept.iter().enumerate() {
        // The last line of one version can end up in the middle of the result,
        // where it needs a newline or the next line would be glued to it.
        let glued = kind != base && !content.ends_with(b"\n") && last.is_some_and(|last| i < last);
        match (glued, kind) {
            (false, _) => push(kind, content, b""),
            (true, b' ') => {
                push(base, content, b"");
                push(result, content, newline);
            }
            (true, _) => push(kind, content, newline),
        }
    }
    (body, base_lines, result_lines)
}

/// A path for the patch's header, always in git's quoted form: it is the one that
/// has no exceptions for spaces, accents or quotes.
fn quoted(side: &str, path: &[u8]) -> String {
    let mut out = format!("\"{side}/");
    for &b in path {
        match b {
            b'"' | b'\\' => out.extend(['\\', b as char]),
            b' '..=b'~' => out.push(b as char),
            _ => out.push_str(&format!("\\{b:03o}")),
        }
    }
    out.push('"');
    out
}

/// The patch with the chosen lines of a file, to apply forward or with `-R`.
pub fn build(dir: &str, source: DiffSource, file: &str, picks: &[LinePick], reverse: bool, opts: DiffOpts) -> Result<Vec<u8>> {
    let repo = open(dir)?;
    let diff = build_diff(&repo, source, file, None, opts)?;
    let i = delta_index(&diff, file).ok_or(STALE)?;
    let delta = diff.get_delta(i).ok_or(STALE)?;
    if delta.status() == Delta::Conflicted {
        return Err("El archivo tiene conflictos. Resuélvelos antes de elegir líneas.".into());
    }
    // The diff has the file as it is on disk, without the filter. Staging those bytes
    // would store what the filter is there to keep out, and discarding needs its
    // output to match them. Unstaging would mix two outputs, and half of a Git LFS
    // pointer is a broken one.
    if ops::filtered(dir, &delta_paths(&delta))? {
        return Err(FILTERED.into());
    }
    let patch = Patch::from_diff(&diff, i).map_err(err)?.ok_or(STALE)?;

    let mut by_hunk: BTreeMap<usize, Vec<&LinePick>> = BTreeMap::new();
    for pick in picks {
        by_hunk.entry(pick.hunk).or_default().push(pick);
    }
    if by_hunk.is_empty() {
        return Err(NOTHING.into());
    }

    let (mut hunks, mut shift, mut result_total) = (Vec::new(), 0i64, 0);
    for (index, picks) in by_hunk {
        if index >= patch.num_hunks() {
            return Err(STALE.into());
        }
        let hunk = read_hunk(&patch, index)?;
        let fingerprint = hunk.fingerprint()?;
        if picks.iter().any(|p| p.fingerprint != fingerprint) {
            return Err(STALE.into());
        }
        let (body, base_lines, result_lines) = partial(&hunk, &choose(&hunk, &picks)?, reverse);

        // Lines before the hunk. In a header, an empty side gives that number and
        // any other the one of its first line.
        let (start, count) = if reverse { hunk.new } else { hunk.old };
        let before = i64::from(start) - i64::from(count > 0);
        let range = |before: i64, lines: u32| format!("{},{lines}", before + i64::from(lines > 0));
        let base = range(before, base_lines);
        // git looks for the hunk at the line this says. Without context, the usual
        // way to write a side with no lines points it to the one before, and if
        // that one reads the same it is the one that goes.
        let nowhere = i64::from(opts.context == 0 && result_lines == 0);
        let result = range(before + shift + nowhere, result_lines);
        let (old, new) = if reverse { (result, base) } else { (base, result) };
        hunks.extend_from_slice(format!("@@ -{old} +{new} @@\n").as_bytes());
        hunks.extend_from_slice(&body);
        shift += i64::from(result_lines) - i64::from(base_lines);
        result_total += result_lines;
    }

    // The patch edits the file that holds the base. So the rest of what changed
    // in it (its name, its permissions) stays as it is: nobody chose that.
    let holder = if reverse { delta.new_file() } else { delta.old_file() };
    let path = holder.path_bytes().ok_or(STALE)?;
    let (old, new) = (quoted("a", path), quoted("b", path));
    let added = matches!(delta.status(), Delta::Added | Delta::Untracked);
    let deleted = delta.status() == Delta::Deleted;
    // A file that only one version has: the patch creates it, or deletes it once
    // none of its lines are left. With some left, it is a change like any other.
    let whole = |base_is_missing: bool| base_is_missing || result_total == 0;
    let header = if added && whole(!reverse) {
        let mode = u32::from(delta.new_file().mode());
        format!("diff --git {old} {new}\nnew file mode {mode:o}\n--- /dev/null\n+++ {new}\n")
    } else if deleted && whole(reverse) {
        let mode = u32::from(delta.old_file().mode());
        format!("diff --git {old} {new}\ndeleted file mode {mode:o}\n--- {old}\n+++ /dev/null\n")
    } else {
        format!("diff --git {old} {new}\n--- {old}\n+++ {new}\n")
    };
    Ok([header.into_bytes(), hunks].concat())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::ops::tests::{repo, write};
    use crate::ops::{HunkAction, apply_lines, commit, git, stage_all};
    use crate::worktree::{FileDiff, file_diff, file_sides, working_status};
    use HunkAction::{Discard, Stage, Unstage};

    const OPTS: DiffOpts = DiffOpts { context: 3, ignore_whitespace: false };

    /// A repository whose only commit has `file` with these bytes.
    fn committed(name: &str, file: &str, bytes: &[u8]) -> String {
        let d = repo(&format!("lines-{name}"));
        write(&d, file, bytes);
        // Something else to commit, so HEAD exists and has another file.
        write(&d, "other.txt", "other\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        d
    }

    fn source(action: HunkAction) -> DiffSource {
        if matches!(action, Unstage) { DiffSource::Staged } else { DiffSource::Unstaged }
    }

    fn diff(d: &str, file: &str, action: HunkAction, opts: DiffOpts) -> FileDiff {
        file_diff(d, source(action), file, None, opts).unwrap()
    }

    /// Picks every line written here as "+text" or "-text".
    fn picks(diff: &FileDiff, wanted: &[&str]) -> Vec<LinePick> {
        let mut found = 0;
        let mut picks = Vec::new();
        for (hunk, h) in diff.hunks.iter().enumerate() {
            let chosen = |(i, l): (usize, &crate::worktree::DiffLine)| wanted.contains(&format!("{}{}", l.kind, l.text).as_str()).then_some(i);
            let lines: Vec<usize> = h.lines.iter().enumerate().filter_map(chosen).collect();
            found += lines.len();
            if !lines.is_empty() {
                picks.push(LinePick { hunk, fingerprint: h.fingerprint.clone(), lines: Some(lines) });
            }
        }
        assert_eq!(found, wanted.len(), "{wanted:?}");
        picks
    }

    fn apply_with(d: &str, file: &str, action: HunkAction, wanted: &[&str], opts: DiffOpts) {
        let picks = picks(&diff(d, file, action, opts), wanted);
        apply_lines(d, file, &picks, action, opts).unwrap();
    }

    fn apply(d: &str, file: &str, action: HunkAction, wanted: &[&str]) {
        apply_with(d, file, action, wanted, OPTS);
    }

    fn all(d: &str, file: &str, action: HunkAction) {
        let hunks = diff(d, file, action, OPTS).hunks.into_iter().enumerate();
        let picks: Vec<_> = hunks.map(|(hunk, h)| LinePick { hunk, fingerprint: h.fingerprint, lines: None }).collect();
        apply_lines(d, file, &picks, action, OPTS).unwrap();
    }

    fn index(d: &str, file: &str) -> Option<Vec<u8>> {
        let repo = open(d).unwrap();
        let entry = repo.index().unwrap().get_path(Path::new(file), 0)?;
        Some(repo.find_blob(entry.id).unwrap().content().to_vec())
    }

    fn disk(d: &str, file: &str) -> Option<Vec<u8>> {
        std::fs::read(Path::new(d).join(file)).ok()
    }

    fn tree(d: &str) -> String {
        git(d, &["write-tree"]).unwrap()
    }

    #[track_caller]
    fn same(got: Option<Vec<u8>>, want: &[u8]) {
        let got = got.expect("the file is missing");
        assert_eq!(got, want, "{:?} != {:?}", String::from_utf8_lossy(&got), String::from_utf8_lossy(want));
    }

    /// Stages `stage`, checks the index, and unstages it all back.
    #[track_caller]
    fn round_trip(name: &str, old: &[u8], new: &[u8], stage: &[&str], want: &[u8]) {
        let d = committed(name, "f.txt", old);
        let before = tree(&d);
        write(&d, "f.txt", new);
        apply(&d, "f.txt", Stage, stage);
        same(index(&d, "f.txt"), want);
        same(disk(&d, "f.txt"), new);
        all(&d, "f.txt", Unstage);
        assert_eq!(tree(&d), before);
    }

    #[track_caller]
    fn undone(name: &str, old: &[u8], new: &[u8], lines: &[&str], want: &[u8]) {
        let d = committed(&format!("{name}-u"), "f.txt", old);
        write(&d, "f.txt", new);
        stage_all(&d).unwrap();
        apply(&d, "f.txt", Unstage, lines);
        same(index(&d, "f.txt"), want);
        same(disk(&d, "f.txt"), new);

        let d = committed(&format!("{name}-d"), "f.txt", old);
        write(&d, "f.txt", new);
        apply(&d, "f.txt", Discard, lines);
        same(disk(&d, "f.txt"), want);
        same(index(&d, "f.txt"), old);
    }

    #[test]
    fn some_lines_of_a_hunk() {
        let (old, new) = (b"a\nb\nc\nd\n", b"a\nB\nC\nd\nnew\n");
        round_trip("some", old, new, &["-b", "+B"], b"a\nB\nc\nd\n");
        round_trip("some-second", old, new, &["-c", "+C"], b"a\nb\nC\nd\n");
        round_trip("some-add", old, new, &["+new"], b"a\nb\nc\nd\nnew\n");
        round_trip("some-del", old, new, &["-c"], b"a\nb\nd\n");
        undone("some", old, new, &["-b", "+B"], b"a\nb\nC\nd\nnew\n");
        undone("some-second", old, new, &["-c", "+C"], b"a\nB\nc\nd\nnew\n");
        undone("some-add", old, new, &["+new"], b"a\nB\nC\nd\n");
        undone("some-del", old, new, &["-c"], b"a\nc\nB\nC\nd\nnew\n");
    }

    /// In a run of edited lines, each one replaces its own and not a neighbour.
    #[test]
    fn lines_edited_together_keep_their_order() {
        let (old, new) = (b"1\n2\n3\n", b"A\nB\nC");
        round_trip("order-ends", old, new, &["-1", "-3", "+A", "+C"], b"A\n2\nC");
        undone("order-ends", old, new, &["-1", "-3", "+A", "+C"], b"1\nB\n3\n");
        round_trip("order-first", old, new, &["-1", "+A"], b"A\n2\n3\n");
        undone("order-first", old, new, &["-1", "+A"], b"1\nB\nC");
        // One line becomes two, and two become one.
        round_trip("order-more", old, new, &["-2", "+B", "+C"], b"1\nB\nC\n3\n");
        round_trip("order-less", old, new, &["-1", "-2", "+B"], b"B\n3\n");
        undone("order-more", old, new, &["-1", "-2", "+B"], b"A\n1\n2\nC");
        undone("order-less", old, new, &["-3", "+B", "+C"], b"A\n3\n");
    }

    #[test]
    fn several_hunks_at_once() {
        let lines = |f: &dyn Fn(usize) -> String| (1..=60).map(f).collect::<String>();
        let old = lines(&|n| format!("{n}\n"));
        let new = lines(&|n| match n {
            5 => "5\nfive\nV\n".into(),
            30 => String::new(),
            55 => "55\nend\n".into(),
            _ => format!("{n}\n"),
        });
        let want = old.replace("\n5\n", "\n5\nV\n").replace("\n55\n", "\n55\nend\n");
        for context in [0, 1, 3, 10, 100] {
            let opts = DiffOpts { context, ..OPTS };
            let d = committed(&format!("several-{context}"), "f.txt", old.as_bytes());
            let before = tree(&d);
            write(&d, "f.txt", &new);
            apply_with(&d, "f.txt", Stage, &["+V", "+end"], opts);
            same(index(&d, "f.txt"), want.as_bytes());
            apply_with(&d, "f.txt", Stage, &["-30"], opts);
            same(index(&d, "f.txt"), want.replace("\n30\n", "\n").as_bytes());
            apply_with(&d, "f.txt", Unstage, &["-30", "+end"], opts);
            apply_with(&d, "f.txt", Unstage, &["+V"], opts);
            assert_eq!(tree(&d), before);
            apply_with(&d, "f.txt", Discard, &["+five", "-30", "+end"], opts);
            same(disk(&d, "f.txt"), old.replace("\n5\n", "\n5\nV\n").as_bytes());
        }
    }

    /// The right copy must change when the same lines repeat all over the file.
    #[test]
    fn repeated_lines_keep_their_place() {
        let old = "x\n}\n".repeat(20);
        let at = |n: usize, text: &str| format!("{}{text}{}", "x\n}\n".repeat(n), "x\n}\n".repeat(20 - n));
        for context in [0, 1, 3] {
            let opts = DiffOpts { context, ..OPTS };
            let d = committed(&format!("repeated-{context}"), "f.txt", old.as_bytes());
            write(&d, "f.txt", at(3, "one\n") + "two\n");
            apply_with(&d, "f.txt", Stage, &["+two"], opts);
            same(index(&d, "f.txt"), (old.clone() + "two\n").as_bytes());
            apply_with(&d, "f.txt", Stage, &["+one"], opts);
            apply_with(&d, "f.txt", Unstage, &["+two"], opts);
            let staged = String::from_utf8(index(&d, "f.txt").unwrap()).unwrap();
            assert_eq!(staged.find("one"), disk(&d, "f.txt").unwrap().windows(3).position(|w| w == b"one"));
        }

        // Without context, the last line reads like the one before but for its newline.
        let d = committed("repeated-last", "f.txt", b"a\n}\n}");
        write(&d, "f.txt", "a\n}\n");
        apply_with(&d, "f.txt", Stage, &["-}"], DiffOpts { context: 0, ..OPTS });
        same(index(&d, "f.txt"), b"a\n}\n");
    }

    #[test]
    fn a_missing_final_newline() {
        // The old file lacks it.
        round_trip("eof-old-both", b"a\nb", b"a\nB\n", &["-b", "+B"], b"a\nB\n");
        round_trip("eof-old-add", b"a\nb", b"a\nB\n", &["+B"], b"a\nb\nB\n");
        round_trip("eof-old-del", b"a\nb", b"a\nB\n", &["-b"], b"a\n");
        round_trip("eof-old-after", b"a\nb", b"a\nb\nc\nd\n", &["+d"], b"a\nb\nd\n");
        undone("eof-old-add", b"a\nb", b"a\nB\n", &["+B"], b"a\n");
        undone("eof-old-del", b"a\nb", b"a\nB\n", &["-b"], b"a\nb\nB\n");
        // The new one does.
        round_trip("eof-new-both", b"a\nb\n", b"a\nB", &["-b", "+B"], b"a\nB");
        round_trip("eof-new-add", b"a\nb\n", b"a\nB", &["+B"], b"a\nb\nB");
        round_trip("eof-new-del", b"a\nb\n", b"a\nB", &["-b"], b"a\n");
        undone("eof-new-add", b"a\nb\n", b"a\nB", &["+B"], b"a\n");
        undone("eof-new-del", b"a\nb\n", b"a\nB", &["-b"], b"a\nb\nB");
        // Neither has it, and the last line changes or not.
        round_trip("eof-none-add", b"a\nb", b"a\nB", &["+B"], b"a\nb\nB");
        round_trip("eof-none-del", b"a\nb", b"a\nB", &["-b"], b"a\n");
        undone("eof-none-del", b"a\nb", b"a\nB", &["-b"], b"a\nb\nB");
        round_trip("eof-none-same", b"a\nb", b"A\nb", &["-a", "+A"], b"A\nb");
        // Only the newline changes.
        round_trip("eof-only-add", b"a\nb", b"a\nb\n", &["-b", "+b"], b"a\nb\n");
        undone("eof-only-drop", b"a\nb\n", b"a\nb", &["-b", "+b"], b"a\nb\n");
        // The newline that has to be added is like the others in the file.
        round_trip("eof-crlf", b"a\r\nb", b"a\r\nB\r\n", &["+B"], b"a\r\nb\r\nB\r\n");

        let d = committed("eof-mark", "f.txt", b"a\nb");
        write(&d, "f.txt", "a\nB\n");
        let diff = diff(&d, "f.txt", Stage, OPTS);
        let kinds: String = diff.hunks[0].lines.iter().map(|l| l.kind.as_str()).collect();
        assert_eq!(kinds, " -\\+");
        let mark = LinePick { hunk: 0, fingerprint: diff.hunks[0].fingerprint.clone(), lines: Some(vec![0, 2]) };
        assert_eq!(apply_lines(&d, "f.txt", &[mark], Stage, OPTS).unwrap_err(), NOTHING);
    }

    #[test]
    fn a_new_file() {
        let d = committed("new", "other", b"");
        let before = tree(&d);
        write(&d, "n.txt", b"1\n2\n3");
        apply(&d, "n.txt", Stage, &["+1", "+3"]);
        same(index(&d, "n.txt"), b"1\n3");
        assert_eq!(working_status(&d).unwrap().staged[0].status, "added");
        apply(&d, "n.txt", Stage, &["+2"]);
        same(index(&d, "n.txt"), b"1\n2\n3");
        // Part of an added file leaves it added; the last lines take the file away.
        apply(&d, "n.txt", Unstage, &["+1", "+3"]);
        same(index(&d, "n.txt"), b"2\n");
        apply(&d, "n.txt", Unstage, &["+2"]);
        assert_eq!(tree(&d), before);
        // The same on disk.
        apply(&d, "n.txt", Discard, &["+2"]);
        same(disk(&d, "n.txt"), b"1\n3");
        all(&d, "n.txt", Discard);
        assert!(disk(&d, "n.txt").is_none());

        // Also before the first commit, and with `git add -N`.
        let d = repo("lines-unborn");
        write(&d, "n.txt", "1\n2\n");
        apply(&d, "n.txt", Stage, &["+2"]);
        same(index(&d, "n.txt"), b"2\n");
        apply(&d, "n.txt", Unstage, &["+2"]);
        assert!(index(&d, "n.txt").is_none());
        git(&d, &["add", "-N", "n.txt"]).unwrap();
        apply(&d, "n.txt", Stage, &["+1"]);
        same(index(&d, "n.txt"), b"1\n");
    }

    #[test]
    fn a_deleted_file() {
        let d = committed("deleted", "f.txt", b"1\n2\n3");
        let before = tree(&d);
        std::fs::remove_file(Path::new(&d).join("f.txt")).unwrap();
        apply(&d, "f.txt", Stage, &["-1", "-3"]);
        same(index(&d, "f.txt"), b"2\n");
        assert!(disk(&d, "f.txt").is_none());
        apply(&d, "f.txt", Stage, &["-2"]);
        assert!(index(&d, "f.txt").is_none());
        // Back from nothing, in parts.
        apply(&d, "f.txt", Unstage, &["-2"]);
        same(index(&d, "f.txt"), b"2\n");
        apply(&d, "f.txt", Unstage, &["-1", "-3"]);
        assert_eq!(tree(&d), before);
        apply(&d, "f.txt", Discard, &["-1"]);
        same(disk(&d, "f.txt"), b"1\n");
        same(index(&d, "f.txt"), b"1\n2\n3");
    }

    #[test]
    fn a_renamed_file() {
        let old: String = (1..=20).map(|n| format!("line {n}\n")).collect();
        let new = old.replace("line 2\n", "line 2\nextra\n").replace("line 18\n", "");
        let d = committed("renamed", "old name.txt", old.as_bytes());
        let before = tree(&d);
        std::fs::remove_file(Path::new(&d).join("old name.txt")).unwrap();
        write(&d, "new.txt", &new);

        let renamed = |entry: &crate::worktree::StatusEntry| (entry.status, entry.old_path.clone()) == ("renamed", Some("old name.txt".into()));
        assert!(renamed(&working_status(&d).unwrap().unstaged[0]));

        // Not staged yet: the lines go to the file the index has, the rename stays.
        let seen = diff(&d, "new.txt", Stage, OPTS);
        assert_eq!((seen.old_path.as_deref(), seen.additions, seen.deletions), (Some("old name.txt"), 1, 1));
        apply(&d, "new.txt", Stage, &["+extra"]);
        same(index(&d, "old name.txt"), old.replace("line 2\n", "line 2\nextra\n").as_bytes());
        assert!(index(&d, "new.txt").is_none());
        apply(&d, "old name.txt", Unstage, &["+extra"]);
        assert_eq!(tree(&d), before);

        // Staged: it is still renamed after unstaging some of its lines.
        stage_all(&d).unwrap();
        let sides = file_sides(&d, DiffSource::Staged, "new.txt", None).unwrap();
        assert_eq!((sides.old.unwrap(), sides.new.unwrap()), (old.clone(), new.clone()));
        apply(&d, "new.txt", Unstage, &["-line 18"]);
        same(index(&d, "new.txt"), old.replace("line 2\n", "line 2\nextra\n").as_bytes());
        assert!(index(&d, "old name.txt").is_none());
        assert!(renamed(&working_status(&d).unwrap().staged[0]));
        stage_all(&d).unwrap();
        commit(&d, "rename", false).unwrap();
        let sides = file_sides(&d, DiffSource::Commit, "new.txt", Some(&git(&d, &["rev-parse", "HEAD"]).unwrap())).unwrap();
        assert_eq!((sides.old.unwrap(), sides.new.unwrap()), (old.clone(), new.clone()));

        // Discarding works on the name it has on disk.
        std::fs::rename(Path::new(&d).join("new.txt"), Path::new(&d).join("again.txt")).unwrap();
        write(&d, "again.txt", new.clone() + "more\nless\n");
        let sides = file_sides(&d, DiffSource::Unstaged, "again.txt", None).unwrap();
        assert_eq!((sides.old.unwrap(), sides.new.unwrap()), (new.clone(), new.clone() + "more\nless\n"));
        apply(&d, "again.txt", Discard, &["+more"]);
        same(disk(&d, "again.txt"), (new + "less\n").as_bytes());
    }

    #[test]
    fn line_endings() {
        // Stored with CRLF, and nothing converts them.
        let (old, new) = (b"a\r\nb\r\nc\r\n", b"a\r\nB\r\nc\r\nd\r\n");
        round_trip("crlf", old, new, &["-b", "+B"], b"a\r\nB\r\nc\r\n");
        undone("crlf", old, new, &["-b", "+B"], b"a\r\nb\r\nc\r\nd\r\n");
        // Only the ending of one line changes.
        round_trip("crlf-mixed", b"a\nb\n", b"a\r\nb\r\n", &["-a", "+a"], b"a\r\nb\n");

        // Stored with LF and written to disk with CRLF.
        let d = repo("lines-eol");
        write(&d, ".gitattributes", "*.txt text eol=crlf\n");
        write(&d, "f.txt", "a\r\nb\r\n");
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        write(&d, "f.txt", "a\r\nB\r\nc\r\n");
        apply(&d, "f.txt", Stage, &["+c"]);
        same(index(&d, "f.txt"), b"a\nb\nc\n");
        let sides = file_sides(&d, DiffSource::Unstaged, "f.txt", None).unwrap();
        assert_eq!((sides.old.unwrap().as_str(), sides.new.unwrap().as_str()), ("a\nb\nc\n", "a\nB\nc\n"));
        apply(&d, "f.txt", Discard, &["-b", "+B"]);
        same(disk(&d, "f.txt"), b"a\r\nb\r\nc\r\n");
        write(&d, "n.txt", "1\r\n2\r\n");
        assert_eq!(file_sides(&d, DiffSource::Unstaged, "n.txt", None).unwrap().new.unwrap(), "1\n2\n");
        apply(&d, "n.txt", Stage, &["+2"]);
        same(index(&d, "n.txt"), b"2\n");

        // The same through the repository's own setting. (In tests git itself is
        // told not to convert, so only what libgit2 does is checked.)
        let d = committed("autocrlf", "f.txt", b"a\nb\n");
        git(&d, &["config", "core.autocrlf", "true"]).unwrap();
        write(&d, "f.txt", "a\r\nB\r\n");
        assert_eq!(file_sides(&d, DiffSource::Unstaged, "f.txt", None).unwrap().new.unwrap(), "a\nB\n");
        apply(&d, "f.txt", Stage, &["-b", "+B"]);
        same(index(&d, "f.txt"), b"a\nB\n");
    }

    #[test]
    fn bytes_that_are_not_utf8() {
        let (old, new) = (b"ma\xf1ana\nhoy\n\xe9\n", b"ma\xf1ana s\xed\nhoy\n\xe9\n\xfc\n");
        for (action, want) in [
            (Stage, b"ma\xf1ana\nhoy\n\xe9\n\xfc\n".as_slice()),
            (Unstage, b"ma\xf1ana s\xed\nhoy\n\xe9\n"),
            (Discard, b"ma\xf1ana s\xed\nhoy\n\xe9\n"),
        ] {
            let d = committed(&format!("latin-{}", want.len()), "f.txt", old);
            write(&d, "f.txt", new);
            if matches!(action, Unstage) {
                stage_all(&d).unwrap();
            }
            let hunk = diff(&d, "f.txt", action, OPTS).hunks.remove(0);
            let last = hunk.lines.len() - 1;
            apply_lines(&d, "f.txt", &[LinePick { hunk: 0, fingerprint: hunk.fingerprint, lines: Some(vec![last]) }], action, OPTS).unwrap();
            same(if matches!(action, Discard) { disk(&d, "f.txt") } else { index(&d, "f.txt") }, want);
            assert!(file_sides(&d, DiffSource::Unstaged, "f.txt", None).unwrap().new.is_none());
        }
    }

    #[track_caller]
    fn refused(d: &str, file: &str, action: HunkAction) {
        let seen = diff(d, file, action, OPTS);
        assert!(seen.filtered);
        let before = (tree(d), disk(d, file));
        let pick = LinePick { hunk: 0, fingerprint: seen.hunks[0].fingerprint.clone(), lines: None };
        assert_eq!(apply_lines(d, file, &[pick], action, OPTS).unwrap_err(), FILTERED);
        assert_eq!((tree(d), disk(d, file)), before);
    }

    // The filter is a shell command.
    #[cfg(unix)]
    #[test]
    fn a_filtered_file_only_goes_whole() {
        let d = repo("lines-filter");
        git(&d, &["config", "filter.redact.clean", "sed -e s/password=.*/password=REDACTED/"]).unwrap();
        git(&d, &["config", "filter.redact.smudge", "sed -e s/REDACTED/hunter2/"]).unwrap();
        write(&d, ".gitattributes", "[attr]secret filter=redact\n*.env secret\n*.other filter=missing\n*.plain -filter\n");
        let (old, new) = ("a\npassword=hunter2\nb\n", "A\npassword=hunter2\nb\nc\n");
        for file in ["[x] año.env", "f.other", "f.plain"] {
            write(&d, file, old);
        }
        stage_all(&d).unwrap();
        commit(&d, "base", false).unwrap();
        for file in ["[x] año.env", "f.other", "f.plain"] {
            write(&d, file, new);
        }

        let file = "[x] año.env";
        refused(&d, file, Stage);
        refused(&d, file, Discard);
        ops::stage(&d, &[file.into()]).unwrap();
        same(index(&d, file), b"A\npassword=REDACTED\nb\nc\n");
        refused(&d, file, Unstage);
        ops::unstage(&d, &[file.into()]).unwrap();
        ops::discard(&d, &[file.into()]).unwrap();
        same(disk(&d, file), old.as_bytes());

        // An untracked file, and a name the filter starts to apply to.
        write(&d, "new.env", "password=hunter2\n");
        refused(&d, "new.env", Stage);
        refused(&d, "new.env", Discard);
        commit(&d, "nothing", true).unwrap();
        std::fs::rename(Path::new(&d).join("f.plain"), Path::new(&d).join("f.env")).unwrap();
        assert_eq!(diff(&d, "f.env", Stage, OPTS).old_path.as_deref(), Some("f.plain"));
        refused(&d, "f.env", Stage);

        // Without a program behind it, the attribute does nothing.
        assert!(!diff(&d, "f.other", Stage, OPTS).filtered);
        apply(&d, "f.other", Stage, &["+c"]);
        same(index(&d, "f.other"), b"a\npassword=hunter2\nb\nc\n");
        git(&d, &["config", "filter.missing.process", "git-lfs filter-process"]).unwrap();
        refused(&d, "f.other", Stage);
    }

    /// Git stores these as UTF-8, which libgit2 doesn't do either.
    #[test]
    fn a_file_in_another_encoding_only_goes_whole() {
        let d = repo("lines-encoding");
        write(&d, ".gitattributes", "*.txt working-tree-encoding=ISO-8859-1\n*.md working-tree-encoding=UTF-8\n");
        write(&d, "f.txt", b"a\xf1o\n");
        write(&d, "f.md", "año\n");
        stage_all(&d).unwrap();
        same(index(&d, "f.txt"), "año\n".as_bytes());
        write(&d, "f.txt", b"a\xf1o\n\xfc\n");
        refused(&d, "f.txt", Stage);
        write(&d, "f.md", "año\nmás\n");
        apply(&d, "f.md", Stage, &["+más"]);
        same(index(&d, "f.md"), "año\nmás\n".as_bytes());
    }

    #[test]
    fn unusual_file_names() {
        let mut names = vec!["with spaces.txt", "año/canción.txt", "🚀 b/ b.txt", "[a]*.txt", "-dash"];
        if !cfg!(windows) {
            names.extend(["quo\"te\".txt", "back\\slash", "tab\tline\n.txt"]);
        }
        let d = repo("lines-names");
        for name in &names {
            std::fs::create_dir_all(Path::new(&d).join(name).parent().unwrap()).unwrap();
            write(&d, name, "a\nb\n");
            apply(&d, name, Stage, &["+a", "+b"]);
            same(index(&d, name), b"a\nb\n");
        }
        commit(&d, "base", false).unwrap();
        for name in &names {
            write(&d, name, "a\nB\nc\n");
            apply(&d, name, Stage, &["+c"]);
            same(index(&d, name), b"a\nb\nc\n");
            apply(&d, name, Discard, &["-b", "+B"]);
            same(disk(&d, name), b"a\nb\nc\n");
            all(&d, name, Unstage);
            same(index(&d, name), b"a\nb\n");
        }
    }

    #[cfg(unix)]
    #[test]
    fn permissions_are_left_alone() {
        use std::os::unix::fs::PermissionsExt;
        let d = committed("mode", "f.txt", b"a\nb\n");
        write(&d, "f.txt", "A\nb\nc\n");
        std::fs::set_permissions(Path::new(&d).join("f.txt"), PermissionsExt::from_mode(0o755)).unwrap();
        all(&d, "f.txt", Stage);
        assert!(git(&d, &["ls-files", "-s", "f.txt"]).unwrap().starts_with("100644"));
        // With only the permissions left, both sides are the same text.
        let sides = file_sides(&d, DiffSource::Unstaged, "f.txt", None).unwrap();
        assert_eq!((sides.old.as_deref(), sides.new.as_deref()), (Some("A\nb\nc\n"), Some("A\nb\nc\n")));
        // A new file keeps its own.
        write(&d, "run.sh", "one\ntwo\n");
        std::fs::set_permissions(Path::new(&d).join("run.sh"), PermissionsExt::from_mode(0o755)).unwrap();
        apply(&d, "run.sh", Stage, &["+two"]);
        assert!(git(&d, &["ls-files", "-s", "run.sh"]).unwrap().starts_with("100755"));
    }

    #[test]
    fn a_stale_pick_changes_nothing() {
        let old: String = (1..=30).map(|n| format!("{n}\n")).collect();
        let d = committed("stale", "f.txt", old.as_bytes());
        let before = tree(&d);
        write(&d, "f.txt", old.replace("\n2\n", "\ntwo\n").replace("\n28\n", "\nx\n"));
        let picks = picks(&diff(&d, "f.txt", Stage, OPTS), &["+two", "+x"]);
        // Only the second hunk changes: the first one isn't applied either.
        let now = old.replace("\n2\n", "\ntwo\n").replace("\n28\n", "\ny\n");
        write(&d, "f.txt", &now);
        for action in [Stage, Discard] {
            assert_eq!(apply_lines(&d, "f.txt", &picks, action, OPTS).unwrap_err(), STALE);
        }
        // Nor with other options, which make other hunks.
        assert_eq!(apply_lines(&d, "f.txt", &picks[..1], Stage, DiffOpts { context: 1, ..OPTS }).unwrap_err(), STALE);
        // Nor when the change is gone.
        assert_eq!(apply_lines(&d, "f.txt", &picks, Unstage, OPTS).unwrap_err(), STALE);
        assert_eq!(tree(&d), before);
        same(disk(&d, "f.txt"), now.as_bytes());

        let fresh = diff(&d, "f.txt", Stage, OPTS).hunks.remove(0).fingerprint;
        let pick = |lines| [LinePick { hunk: 0, fingerprint: fresh.clone(), lines }];
        assert_eq!(apply_lines(&d, "f.txt", &pick(Some(vec![0])), Stage, OPTS).unwrap_err(), NOTHING);
        assert_eq!(apply_lines(&d, "f.txt", &pick(Some(vec![])), Stage, OPTS).unwrap_err(), NOTHING);
        assert_eq!(apply_lines(&d, "f.txt", &pick(Some(vec![99])), Stage, OPTS).unwrap_err(), STALE);
        assert_eq!(apply_lines(&d, "f.txt", &[], Stage, OPTS).unwrap_err(), NOTHING);
        assert!(apply_lines(&d, "f.txt", &pick(None), Stage, DiffOpts { ignore_whitespace: true, ..OPTS }).is_err());
        assert_eq!(tree(&d), before);
    }

    #[test]
    fn diff_options_change_the_diff() {
        let old: String = (1..=50).map(|n| format!("{n}\n")).collect();
        let d = committed("opts", "f.txt", old.as_bytes());
        write(&d, "f.txt", old.replace("\n10\n", "\n  10\n").replace("\n40\n", "\nforty\n"));
        let with = |context, ignore_whitespace| diff(&d, "f.txt", Stage, DiffOpts { context, ignore_whitespace });
        let shape = |d: FileDiff| d.hunks.iter().map(|h| h.lines.len()).collect::<Vec<_>>();
        assert_eq!(shape(with(0, false)), [2, 2]);
        assert_eq!(shape(with(3, false)), [8, 8]);
        assert_eq!(shape(with(u32::MAX, false)), [52]);
        assert_eq!(shape(with(3, true)), [8]);
        assert_eq!(with(3, true).hunks[0].lines[3].text, "40");

        stage_all(&d).unwrap();
        commit(&d, "second", false).unwrap();
        let head = git(&d, &["rev-parse", "HEAD"]).unwrap();
        let in_commit = |opts| shape(file_diff(&d, DiffSource::Commit, "f.txt", Some(&head), opts).unwrap());
        assert_eq!(in_commit(DiffOpts::default()), [8, 8]);
        assert_eq!(in_commit(DiffOpts { context: 1000, ignore_whitespace: true }), [51]);

        let parsed: DiffOpts = serde_json::from_str(r#"{"ignoreWhitespace":true}"#).unwrap();
        assert!(parsed.context == 3 && parsed.ignore_whitespace);
    }

    #[test]
    fn the_two_sides_of_a_diff() {
        let d = committed("sides", "f.txt", b"old\n");
        write(&d, "f.txt", "staged\n");
        stage_all(&d).unwrap();
        write(&d, "f.txt", "worktree\n");
        let sides = |source, file: &str, commit: Option<&str>| {
            let s = file_sides(&d, source, file, commit).unwrap();
            (s.old, s.new)
        };
        let text = |t: &str| Some(t.to_string());
        assert_eq!(sides(DiffSource::Unstaged, "f.txt", None), (text("staged\n"), text("worktree\n")));
        assert_eq!(sides(DiffSource::Staged, "f.txt", None), (text("old\n"), text("staged\n")));
        commit(&d, "second", false).unwrap();
        let head = git(&d, &["rev-parse", "HEAD"]).unwrap();
        let first = git(&d, &["rev-parse", "HEAD~1"]).unwrap();
        assert_eq!(sides(DiffSource::Commit, "f.txt", Some(&head)), (text("old\n"), text("staged\n")));
        assert_eq!(sides(DiffSource::Commit, "f.txt", Some(&first)), (None, text("old\n")));

        write(&d, "empty", "");
        assert_eq!(sides(DiffSource::Unstaged, "empty", None), (None, text("")));
        std::fs::remove_file(Path::new(&d).join("other.txt")).unwrap();
        assert_eq!(sides(DiffSource::Unstaged, "other.txt", None), (text("other\n"), None));
        // One side that can't be shown doesn't hide the other.
        write(&d, "f.txt", b"bin\0ary");
        assert_eq!(sides(DiffSource::Unstaged, "f.txt", None), (text("staged\n"), None));
        write(&d, "f.txt", vec![b'a'; 2 * 1024 * 1024 + 1]);
        assert_eq!(sides(DiffSource::Unstaged, "f.txt", None), (text("staged\n"), None));
        stage_all(&d).unwrap();
        assert_eq!(sides(DiffSource::Staged, "f.txt", None), (text("staged\n"), None));
        write(&d, "f.txt", "small\n");
        assert_eq!(sides(DiffSource::Unstaged, "f.txt", None), (None, text("small\n")));
    }

    #[test]
    fn a_conflicted_file_is_not_applied_by_parts() {
        let d = committed("conflict", "f.txt", b"base\n");
        git(&d, &["switch", "-q", "-c", "side"]).unwrap();
        for (branch, text) in [("side", "side\n"), ("main", "main\n")] {
            git(&d, &["switch", "-q", branch]).unwrap();
            write(&d, "f.txt", text);
            stage_all(&d).unwrap();
            commit(&d, branch, false).unwrap();
        }
        git(&d, &["merge", "side"]).unwrap_err();
        let before = disk(&d, "f.txt").unwrap();
        let fingerprint = diff(&d, "f.txt", Stage, OPTS).hunks.remove(0).fingerprint;
        for action in [Stage, Unstage, Discard] {
            let pick = LinePick { hunk: 0, fingerprint: fingerprint.clone(), lines: None };
            assert!(apply_lines(&d, "f.txt", &[pick], action, OPTS).is_err());
        }
        same(disk(&d, "f.txt"), &before);
        assert!(working_status(&d).unwrap().conflicted.len() == 1);
        assert_eq!(file_sides(&d, DiffSource::Unstaged, "f.txt", None).unwrap().new.unwrap().as_bytes(), before);
    }
}
