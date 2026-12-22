//! Rules for git to leave new files alone, written in the `.gitignore` at the top of
//! the repository. No git command writes them: it is a file like any other, and the
//! change shows up among the uncommitted ones, where it can be discarded.

use std::fs;
use std::io::Write;

use serde::Deserialize;

use crate::error::{Error, Result};
use crate::git::open;

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum What {
    /// This file and no other with its name.
    File,
    /// This folder with everything in it.
    Folder,
    /// Every file whose name ends like this one's, wherever it is: `*.log`.
    Kind,
}

/// A name as a rule has to say it: what would mean something else gets a `\` in front.
fn literal(name: &str) -> String {
    let mut text = String::with_capacity(name.len());
    for c in name.chars() {
        if matches!(c, '\\' | '*' | '?' | '[') {
            text.push('\\');
        }
        text.push(c);
    }
    // Spaces at the end of a rule don't count unless each one is escaped.
    let kept = text.trim_end_matches(' ').len();
    let spaces = text.len() - kept;
    text.truncate(kept);
    text + &"\\ ".repeat(spaces)
}

/// The rule that ignores `path`, which is written from the top of the repository with `/`.
fn rule(path: &str, what: What) -> Result<String> {
    let path = path.trim_end_matches('/');
    // A rule is one line, and git takes a return at its end as part of the line break.
    if path.is_empty() || path.contains(['\n', '\r']) {
        return Err(Error::new("ignoreBadName").with("path", path));
    }
    Ok(match what {
        // From the top: the same name somewhere else is another file.
        What::File => format!("/{}", literal(path)),
        What::Folder => format!("/{}/", literal(path)),
        What::Kind => {
            let name = path.rsplit('/').next().unwrap_or(path);
            let kind = name.rsplit_once('.').filter(|(before, kind)| {
                !before.is_empty() && !before.ends_with('.') && !kind.is_empty() && kind.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-')
            });
            let (_, kind) = kind.ok_or_else(|| Error::new("ignoreNoKind").with("path", path))?;
            format!("*.{kind}")
        }
    })
}

/// Add to `.gitignore` the rule that makes git leave `path` alone, and say which one it is.
/// Nothing is written if the rule is already there. A tracked file stays tracked: git
/// only ignores what it doesn't follow yet.
pub fn ignore(dir: &str, path: &str, what: What) -> Result<String> {
    let rule = rule(path, what)?;
    let repo = open(dir)?;
    let file = repo.workdir().ok_or("noWorkdir")?.join(".gitignore");
    // Git doesn't read one that is a link, and writing would go wherever it leads.
    if fs::symlink_metadata(&file).is_ok_and(|m| !m.is_file()) {
        return Err("ignoreBadFile".into());
    }
    let before = match fs::read(&file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(Error::new("ignoreNotWritten").detail(e)),
    };
    let mut lines = before.split(|b| *b == b'\n').map(|line| line.strip_suffix(b"\r").unwrap_or(line));
    if lines.any(|line| line == rule.as_bytes()) {
        return Ok(rule);
    }
    // As the file already ends its lines; one that doesn't end its last line gets that first.
    let end = if before.windows(2).any(|pair| pair == b"\r\n") { "\r\n" } else { "\n" };
    let start = if before.is_empty() || before.ends_with(b"\n") { "" } else { end };
    // Only what is new is written: the rules that were there can't be lost halfway.
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
        .and_then(|mut f| f.write_all(format!("{start}{rule}{end}").as_bytes()))
        .map_err(|e| Error::new("ignoreNotWritten").detail(e))?;
    Ok(rule)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::ops::git;
    use crate::ops::tests::{repo, write};
    use crate::worktree::working_status;

    fn unstaged(d: &str) -> Vec<String> {
        working_status(d).unwrap().unstaged.into_iter().map(|e| e.path).collect()
    }

    fn put(d: &str, file: &str) {
        let path = Path::new(d).join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "x\n").unwrap();
    }

    /// What git itself says, which is who will read the file from now on.
    fn git_ignores(d: &str, file: &str) -> bool {
        git(d, &["check-ignore", "-q", "--", file]).is_ok()
    }

    #[test]
    fn writes_each_kind_of_rule() {
        assert_eq!(rule("maps/a b.ydr", What::File).unwrap(), "/maps/a b.ydr");
        assert_eq!(rule("maps/stream", What::Folder).unwrap(), "/maps/stream/");
        assert_eq!(rule("maps/stream/", What::Folder).unwrap(), "/maps/stream/");
        assert_eq!(rule("maps/a b.ydr", What::Kind).unwrap(), "*.ydr");
        assert_eq!(rule("a.tar.gz", What::Kind).unwrap(), "*.gz");
        assert_eq!(rule("ñandú/🎉 [1]*?.txt ", What::File).unwrap(), "/ñandú/🎉 \\[1]\\*\\?.txt\\ ");
        assert_eq!(rule("back\\slash", What::File).unwrap(), "/back\\\\slash");
        // A name that starts like a comment or a negation is fine after the slash.
        assert_eq!(rule("#notes", What::File).unwrap(), "/#notes");
        assert_eq!(rule("!important", What::File).unwrap(), "/!important");
    }

    #[test]
    fn refuses_what_a_rule_cannot_say() {
        for name in [".env", "Makefile", "odd.", "a.b c", "dir.d/file", ""] {
            assert!(rule(name, What::Kind).is_err(), "{name}");
        }
        assert_eq!(rule("two\nlines", What::File).unwrap_err().code, "ignoreBadName");
        assert_eq!(rule("", What::File).unwrap_err().code, "ignoreBadName");
        assert_eq!(rule("Makefile", What::Kind).unwrap_err().code, "ignoreNoKind");
    }

    #[test]
    fn ignores_a_file_a_folder_and_a_kind_of_file() {
        let d = repo("ignore");
        for file in ["keep.txt", "notes.txt", "sub/notes.txt", "maps/stream/a.ydr", "maps/b.ydr", "c.ydr", "logs/x.log", "logs/deep/y.log"] {
            put(&d, file);
        }

        assert_eq!(ignore(&d, "notes.txt", What::File).unwrap(), "/notes.txt");
        // Only that one: the other with its name is still there.
        assert!(unstaged(&d).contains(&"sub/notes.txt".to_string()));
        assert!(!unstaged(&d).contains(&"notes.txt".to_string()));

        ignore(&d, "logs", What::Folder).unwrap();
        ignore(&d, "maps/b.ydr", What::Kind).unwrap();
        assert_eq!(unstaged(&d), [".gitignore", "keep.txt", "sub/notes.txt"]);
        assert_eq!(fs::read_to_string(Path::new(&d).join(".gitignore")).unwrap(), "/notes.txt\n/logs/\n*.ydr\n");
        for file in ["notes.txt", "logs/deep/y.log", "maps/stream/a.ydr", "c.ydr"] {
            assert!(git_ignores(&d, file), "{file}");
        }
        assert!(!git_ignores(&d, "sub/notes.txt"));

        // Asking again writes nothing.
        ignore(&d, "logs/", What::Folder).unwrap();
        assert_eq!(fs::read_to_string(Path::new(&d).join(".gitignore")).unwrap(), "/notes.txt\n/logs/\n*.ydr\n");
    }

    #[test]
    fn keeps_the_file_as_it_was_written() {
        let d = repo("ignore-endings");
        put(&d, "a.txt");
        put(&d, "b.txt");
        // Windows line endings, and no end in the last line.
        write(&d, ".gitignore", "# Mine\r\n*.tmp");
        ignore(&d, "a.txt", What::File).unwrap();
        assert_eq!(fs::read(Path::new(&d).join(".gitignore")).unwrap(), b"# Mine\r\n*.tmp\r\n/a.txt\r\n");
        assert!(git_ignores(&d, "a.txt") && git_ignores(&d, "x.tmp") && !git_ignores(&d, "b.txt"));

        // Not text: the bytes that were there stay.
        write(&d, ".gitignore", b"\xff\xfe\n");
        ignore(&d, "b.txt", What::File).unwrap();
        assert_eq!(fs::read(Path::new(&d).join(".gitignore")).unwrap(), b"\xff\xfe\n/b.txt\n");
    }

    #[test]
    fn copes_with_names_that_mean_something_in_a_rule() {
        let d = repo("ignore-names");
        // Windows doesn't allow some of these in a name.
        let mut names = vec!["ñandú/🎉 [1].txt", "#notes", "!important", "with space/a b.txt", "[abc]"];
        if cfg!(unix) {
            names.extend(["star*?.txt", "back\\slash", "ends in space ", "a]b[c"]);
        }
        for name in &names {
            put(&d, name);
        }
        put(&d, "a");
        put(&d, "starry.txt");
        for name in &names {
            ignore(&d, name, What::File).unwrap();
        }
        // Git and libgit2 read the rules the same way: nothing else went with them.
        assert_eq!(unstaged(&d), [".gitignore", "a", "starry.txt"]);
        for name in &names {
            assert!(git_ignores(&d, name), "{name}");
        }
        assert!(!git_ignores(&d, "a") && !git_ignores(&d, "starry.txt"));
    }

    #[test]
    fn ignores_another_repository_inside_this_one() {
        let d = repo("ignore-foreign");
        put(&d, "a.txt");
        let inside = Path::new(&d).join("vendor/my lib");
        fs::create_dir_all(&inside).unwrap();
        git(inside.to_str().unwrap(), &["init", "-q"]).unwrap();
        fs::write(inside.join("x.txt"), "x\n").unwrap();
        assert!(unstaged(&d).contains(&"vendor/my lib".to_string()));
        ignore(&d, "vendor/my lib", What::Folder).unwrap();
        assert_eq!(unstaged(&d), [".gitignore", "a.txt"]);
    }

    #[test]
    fn leaves_alone_a_gitignore_that_is_not_a_file() {
        let d = repo("ignore-odd");
        put(&d, "a.txt");
        fs::create_dir(Path::new(&d).join(".gitignore")).unwrap();
        assert_eq!(ignore(&d, "a.txt", What::File).unwrap_err().code, "ignoreBadFile");
        fs::remove_dir(Path::new(&d).join(".gitignore")).unwrap();

        #[cfg(unix)]
        {
            let elsewhere = Path::new(&d).join("elsewhere");
            fs::write(&elsewhere, "").unwrap();
            std::os::unix::fs::symlink(&elsewhere, Path::new(&d).join(".gitignore")).unwrap();
            assert_eq!(ignore(&d, "a.txt", What::File).unwrap_err().code, "ignoreBadFile");
            assert_eq!(fs::read(&elsewhere).unwrap(), b"");
        }
    }

    #[test]
    fn says_so_without_a_working_directory() {
        let d = repo("ignore-bare");
        let bare = format!("{d}-bare");
        let _ = fs::remove_dir_all(&bare);
        git(&d, &["init", "-q", "--bare", &bare]).unwrap();
        assert_eq!(ignore(&bare, "a.txt", What::File).unwrap_err().code, "noWorkdir");
    }
}
