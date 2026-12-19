//! The two versions of an image, to show them instead of a diff.

use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use git2::{Delta, DiffFile, FileMode, Repository};
use serde::Serialize;

use crate::error::{Error, Result};
use crate::lfs;
use crate::worktree::{DiffOpts, DiffSource, build_diff, delta_index, err, in_conflict, open};

const MAX_MB: u64 = 20;
const EXTENSIONS: [&str; 10] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif", "jfif"];

/// A side is `None` when the file doesn't exist there.
#[derive(Serialize, Default, PartialEq, Debug)]
pub struct ImageSides {
    pub old: Option<ImageVersion>,
    pub new: Option<ImageVersion>,
}

#[derive(Serialize, PartialEq, Debug)]
pub struct ImageVersion {
    /// What its bytes say it is. `None` if it isn't an image, and then there is no `data`.
    pub mime: Option<&'static str>,
    pub size: u64,
    /// In base64.
    pub data: String,
    /// It is in Git LFS and its content hasn't been downloaded.
    pub missing: bool,
}

impl ImageVersion {
    fn other(size: u64) -> Self {
        ImageVersion { mime: None, size, data: String::new(), missing: false }
    }

    fn new(bytes: &[u8]) -> Self {
        let mime = sniff(bytes);
        let data = mime.map(|_| STANDARD.encode(bytes)).unwrap_or_default();
        ImageVersion { mime, size: bytes.len() as u64, data, missing: false }
    }
}

/// The type of an image by its content: its name may say something else.
fn sniff(b: &[u8]) -> Option<&'static str> {
    let has = |at: usize, text: &[u8]| b.get(at..at + text.len()) == Some(text);
    if has(0, b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if has(0, b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if has(0, b"GIF87a") || has(0, b"GIF89a") {
        Some("image/gif")
    } else if has(0, b"RIFF") && has(8, b"WEBP") {
        Some("image/webp")
    } else if has(0, b"BM") && has(6, &[0, 0, 0, 0]) && has(15, &[0, 0, 0]) {
        // "BM" alone also starts many a text. After it, two fields that are always
        // zero, and the size of a header, which takes one byte.
        Some("image/bmp")
    } else if has(0, &[0, 0, 1, 0]) && !has(4, &[0, 0]) && b.len() > 22 {
        Some("image/x-icon")
    } else if has(4, b"ftyp") && b[8..].chunks_exact(4).take(8).any(|brand| brand == b"avif" || brand == b"avis") {
        Some("image/avif")
    } else if is_svg(b) {
        Some("image/svg+xml")
    } else {
        None
    }
}

/// Whether the first element is `<svg>`, after what XML allows before it.
fn is_svg(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(64 * 1024)]);
    let mut rest = text.trim_start_matches('\u{feff}').trim_start();
    loop {
        let end = if rest.starts_with("<?") {
            rest.find("?>").map(|i| i + 2)
        } else if rest.starts_with("<!--") {
            rest.find("-->").map(|i| i + 3)
        } else if rest.starts_with("<!DOCTYPE") {
            // It may define entities between brackets, with their own ">".
            let close = rest.find('>');
            match rest.find('[') {
                Some(open) if close.is_some_and(|c| open < c) => rest.find(']').and_then(|i| rest[i..].find('>').map(|j| i + j + 1)),
                _ => close.map(|i| i + 1),
            }
        } else {
            return rest.strip_prefix("<svg").is_some_and(|r| r.starts_with(|c: char| c.is_whitespace() || c == '>' || c == '/'));
        };
        let Some(end) = end else { return false };
        rest = rest[end..].trim_start();
    }
}

/// Something this big is never read. It is only worth an error if it looks like an image.
fn too_big(file: &Path, size: u64) -> Result<ImageVersion> {
    let extension = file.extension().map(|e| e.to_string_lossy().to_lowercase());
    if extension.is_some_and(|e| EXTENSIONS.contains(&e.as_str())) {
        return Err(Error::new("imageTooLarge").with("limit", MAX_MB));
    }
    Ok(ImageVersion::other(size))
}

fn in_repository(repo: &Repository, file: &DiffFile) -> Result<ImageVersion> {
    let (size, _) = repo.odb().and_then(|odb| odb.read_header(file.id())).map_err(err)?;
    if size as u64 > MAX_MB * 1024 * 1024 {
        return too_big(file.path().unwrap_or(Path::new("")), size as u64);
    }
    let blob = repo.find_blob(file.id()).map_err(err)?;
    let version = match lfs::pointer(blob.content()) {
        Some(pointer) => behind(repo, file.path(), &pointer)?,
        None => ImageVersion::new(blob.content()),
    };
    Ok(version)
}

/// The image that a pointer stands for.
fn behind(repo: &Repository, file: Option<&Path>, pointer: &lfs::Pointer) -> Result<ImageVersion> {
    let Some(content) = lfs::content(repo, pointer) else { return Ok(ImageVersion { missing: true, ..ImageVersion::other(pointer.size) }) };
    if pointer.size > MAX_MB * 1024 * 1024 {
        return too_big(file.unwrap_or(Path::new("")), pointer.size);
    }
    Ok(ImageVersion::new(&std::fs::read(content)?))
}

/// The file as it is on disk: what a filter such as Git LFS stores is not the image.
fn on_disk(repo: &Repository, file: &DiffFile) -> Result<Option<ImageVersion>> {
    let (Some(workdir), Some(path)) = (repo.workdir(), file.path()) else { return Ok(None) };
    let full = workdir.join(path);
    let Ok(meta) = std::fs::symlink_metadata(&full) else { return Ok(None) };
    // A link may lead out of the repository: git only keeps where it points.
    if !meta.is_file() {
        return Ok(Some(ImageVersion::other(meta.len())));
    }
    if meta.len() > MAX_MB * 1024 * 1024 {
        return too_big(path, meta.len()).map(Some);
    }
    let bytes = std::fs::read(full).map_err(Error::from)?;
    Ok(Some(match lfs::pointer(&bytes) {
        Some(pointer) => behind(repo, Some(path), &pointer)?,
        None => ImageVersion::new(&bytes),
    }))
}

pub fn sides(path: &str, source: DiffSource, file: &str, commit: Option<&str>, base: Option<&str>) -> Result<ImageSides> {
    let repo = open(path)?;
    if !source.in_history() && in_conflict(&repo, file) {
        return Ok(ImageSides::default());
    }
    let diff = build_diff(&repo, source, file, commit, base, DiffOpts::default())?;
    let Some(delta) = delta_index(&diff, file).and_then(|i| diff.get_delta(i)) else {
        return Ok(ImageSides::default());
    };
    let (old, new) = (delta.old_file(), delta.new_file());
    if [&old, &new].iter().any(|f| matches!(f.mode(), FileMode::Commit | FileMode::Tree)) {
        return Ok(ImageSides::default());
    }
    Ok(ImageSides {
        old: if matches!(delta.status(), Delta::Added | Delta::Untracked) { None } else { Some(in_repository(&repo, &old)?) },
        new: match source {
            _ if delta.status() == Delta::Deleted => None,
            DiffSource::Unstaged => on_disk(&repo, &new)?,
            _ => Some(in_repository(&repo, &new)?),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{self, git, tests::{repo, write}};

    fn png(body: &str) -> Vec<u8> {
        [b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR", body.as_bytes()].concat()
    }

    fn save(d: &str) -> String {
        ops::stage_all(d).unwrap();
        ops::commit(d, "save", false).unwrap()
    }

    #[test]
    fn the_type_comes_from_the_content() {
        let bmp = [b"BM\x46\0\0\0\0\0\0\0\x36\0\0\0\x28\0\0\0".as_slice(), &[0; 40]].concat();
        let ico = [[0, 0, 1, 0, 1, 0].as_slice(), &[16; 20]].concat();
        for (bytes, mime) in [
            (png("x").as_slice(), Some("image/png")),
            (b"\xff\xd8\xff\xe0\0\x10JFIF", Some("image/jpeg")),
            (b"GIF89a\x01\0", Some("image/gif")),
            (b"RIFF\x24\0\0\0WEBPVP8 ", Some("image/webp")),
            (b"RIFF\x24\0\0\0WAVEfmt ", None),
            (&bmp, Some("image/bmp")),
            (b"BMW is a car maker from Munich", None),
            (&ico, Some("image/x-icon")),
            (b"\0\0\0\x1cftypmif1\0\0\0\0mif1avif", Some("image/avif")),
            (b"\0\0\0\x1cftypisom\0\0\0\0isomiso2", None),
            (b"<svg/>", Some("image/svg+xml")),
            ("\u{feff}<?xml version=\"1.0\"?>\n<!-- a > b -->\n<!DOCTYPE svg [<!ENTITY a \"b\">]>\n<svg xmlns=\"x\">".as_bytes(), Some("image/svg+xml")),
            (b"<html><svg></svg></html>", None),
            (b"<svgs>", None),
            (b"<!-- never closed <svg>", None),
            (b"", None),
            (b"plain text", None),
        ] {
            assert_eq!(sniff(bytes), mime, "{}", String::from_utf8_lossy(bytes));
        }
    }

    #[test]
    fn both_versions_of_each_source() {
        let d = repo("images");
        let file = "logo [x] ñ.png";
        let image = |body: &str| Some(ImageVersion::new(&png(body)));
        let sides = |source, commit: Option<&str>, base: Option<&str>| {
            let s = sides(&d, source, file, commit, base).unwrap();
            (s.old, s.new)
        };
        write(&d, "other.txt", "x\n");
        let empty = save(&d);
        write(&d, file, png("one"));
        assert_eq!(sides(DiffSource::Unstaged, None, None), (None, image("one")));
        let first = save(&d);
        write(&d, file, png("two"));
        let second = save(&d);
        write(&d, file, png("three"));
        ops::stage_all(&d).unwrap();
        write(&d, file, png("four"));

        assert_eq!(sides(DiffSource::Unstaged, None, None), (image("three"), image("four")));
        assert_eq!(sides(DiffSource::Staged, None, None), (image("two"), image("three")));
        assert_eq!(sides(DiffSource::Commit, Some(&second), None), (image("one"), image("two")));
        assert_eq!(sides(DiffSource::Commit, Some(&first), None), (None, image("one")));
        assert_eq!(sides(DiffSource::Compare, Some(&second), Some(&empty)), (None, image("two")));
        assert_eq!(sides(DiffSource::Compare, Some(&first), Some(&second)), (image("two"), image("one")));
        std::fs::remove_file(Path::new(&d).join(file)).unwrap();
        assert_eq!(sides(DiffSource::Unstaged, None, None), (image("three"), None));

        let new = image("one").unwrap();
        assert_eq!((new.mime, new.size), (Some("image/png"), 19));
        assert_eq!(STANDARD.decode(new.data).unwrap(), png("one"));
    }

    #[test]
    fn a_renamed_image_and_one_that_stops_being_one() {
        let d = repo("images-renamed");
        write(&d, "a.png", png(&"same ".repeat(200)));
        write(&d, "b.png", png("b"));
        save(&d);
        git(&d, &["mv", "a.png", "c.png"]).unwrap();
        write(&d, "b.png", "version https://git-lfs.github.com/spec/v1\n");
        let id = save(&d);
        let moved = sides(&d, DiffSource::Commit, "c.png", Some(&id), None).unwrap();
        assert!(moved.old.is_some() && moved.old == moved.new);
        let gone = sides(&d, DiffSource::Commit, "b.png", Some(&id), None).unwrap();
        assert_eq!(gone.old.unwrap().mime, Some("image/png"));
        assert_eq!(gone.new, Some(ImageVersion::other(43)));
    }

    #[test]
    fn one_too_big_is_not_read() {
        let d = repo("images-big");
        let big = |name: &str, size: u64| {
            write(&d, name, png(""));
            std::fs::File::options().write(true).open(Path::new(&d).join(name)).unwrap().set_len(size).unwrap();
        };
        let limit = MAX_MB * 1024 * 1024;
        for name in ["big.PNG", "big.zip"] {
            big(name, limit + 1);
        }
        big("fits.png", limit);
        let error = sides(&d, DiffSource::Unstaged, "big.PNG", None, None).unwrap_err();
        assert_eq!(error, Error::new("imageTooLarge").with("limit", 20));
        assert_eq!(sides(&d, DiffSource::Unstaged, "big.zip", None, None).unwrap().new, Some(ImageVersion::other(limit + 1)));
        assert_eq!(sides(&d, DiffSource::Unstaged, "fits.png", None, None).unwrap().new.unwrap().size, limit);
        ops::stage_all(&d).unwrap();
        assert_eq!(sides(&d, DiffSource::Staged, "big.PNG", None, None).unwrap_err(), "imageTooLarge");
        let id = save(&d);
        assert_eq!(sides(&d, DiffSource::Commit, "big.PNG", Some(&id), None).unwrap_err(), "imageTooLarge");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_not_followed() {
        let d = repo("images-link");
        let outside = format!("{d}-outside.png");
        std::fs::write(&outside, png("secret")).unwrap();
        std::os::unix::fs::symlink(&outside, Path::new(&d).join("link.png")).unwrap();
        assert_eq!(sides(&d, DiffSource::Unstaged, "link.png", None, None).unwrap().new.unwrap().mime, None);
        std::fs::remove_file(outside).unwrap();
    }
}
