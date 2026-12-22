# GitOpen

Free and open-source visual Git client for macOS, Windows and Linux. See your history as a graph, browse branches and inspect every commit, in a small native app.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/graph-light.png">
  <img src="docs/images/graph-dark.png" alt="GitOpen with the commit graph of a repository, its branches on the left and the uncommitted changes as a tree of folders on the right">
</picture>

## Download

Get the installer for your system from the [latest release](https://github.com/DanoGlez-Studio/GitOpen/releases/latest):

| System | File |
|---|---|
| macOS 11 or later (Apple silicon and Intel) | `GitOpen_<version>_universal.dmg` |
| Windows 10 or later | `GitOpen_<version>_x64-setup.exe` or `.msi` |
| Linux | `.AppImage` (any distribution), `.deb` (Debian, Ubuntu) or `.rpm` (Fedora, openSUSE) |

GitOpen uses the `git` installed on your computer, so install [Git](https://git-scm.com/downloads) first if you don't have it.

The Mac app is signed and notarized by Apple. The Windows installers are not signed yet: if SmartScreen warns about an unknown publisher, choose **More info** and then **Run anyway**.

Each version is tested on macOS before it is published. For Windows and Linux, see [where it was last tested](#where-it-was-last-tested).

## Features

| Diffs with syntax colours | Everything from the keyboard |
|---|---|
| ![The diff of a file, with the changed words marked](docs/images/diff-dark.png) | ![The command palette, with actions and their shortcuts](docs/images/palette-dark.png) |

- **Commit graph**: every branch, remote branch and tag in one view, with merges drawn as lanes and your uncommitted changes on top. The whole history is there, however long, and loads as you scroll. Hide branches or show only some of them; each repository remembers its own.
- **Search**: filter the commits on screen by message, author, SHA or branch, or search the whole history by message, author, dates, file and the text a commit adds or removes, also with regular expressions. Results show up as Git finds them, and one click takes you to a commit in the graph.
- **Stage and commit**: stage, unstage or discard whole files, single hunks or just the lines you choose, with the mouse or the keyboard; commit or amend. If nothing is staged, one click stages everything and commits. A new file that shouldn't go in, its whole folder or every file of its kind is ignored from its menu, which writes the rule in `.gitignore`.
- **Diffs**: syntax colours for more than 50 languages, the changed words of each line, one column or side by side, and the unchanged lines around a block when you ask for them. Ignore whitespace, wrap long lines and jump from change to change. For working changes, staged changes and any commit's files; conflicted files show each side in its own colour. Changed files are listed flat or as a tree of folders, where each folder says how many of its files are new, changed or deleted. A list of thousands stays quick: its folders start closed (or as you choose in Settings), and only the rows in view are drawn.
- **Images**: the old and new version of a PNG, JPEG, GIF, WebP, SVG, ICO, BMP or AVIF, with their size, side by side or overlaid with a slider.
- **Compare**: the commits and files that differ between two branches, tags or commits, from where they split or as they are now. From the menu of a branch or tag, or with ⌘/Ctrl+click on a second commit.
- **Branches**: create, check out (double-click), rename, delete, merge, rebase, and bring remote branches in as local ones.
- **Drag and drop in the graph**: drop a branch on another to merge, rebase or open a pull request, a commit on your current branch to cherry-pick it, or a branch's label on a commit to move it there. Nothing runs when you let go: a menu names both sides, says if it has to switch branch first, and shows how many commits a merge or rebase takes and whether it will have conflicts, worked out by Git without touching your repository. Every one can be undone, and all of them are also in the menus and the command palette.
- **Commit actions**: cherry-pick, revert, reset (soft, mixed, hard), undo the last commit, check out a commit, tag it, open it on GitHub, GitLab or Bitbucket.
- **Undo**: ⌘Z / Ctrl+Z takes back the last commit, merge, rebase, pull, reset, checkout, deleted branch, tag or stash, and even discarded changes, for as long as GitOpen stays open. It never touches a repository that has changed since. The activity view lists everywhere your branch has been, to go back to any point.
- **Interactive rebase**: reorder, reword, squash, fixup or drop commits from a dialog. No editor opens.
- **Sync**: fetch, pull (fast-forward only, merge or rebase, with local changes set aside and restored), push (sets the upstream on the first push, force with lease when needed), and background fetch every few minutes. Clone, fetch, pull and push show their phase and percentage and can be cancelled, and a pull is never left halfway: once the changes are downloaded, joining them goes on to the end. If one ends while GitOpen is in the background, your system notifies you.
- **Conflicts**: a banner to continue, skip or abort a merge, rebase, cherry-pick or revert; an editor shows both sides of each conflict, named after where each one comes from, with the result below: take one, both, or write your own. One click also keeps a whole version. If one side deleted the file, you choose whether to keep it.
- **Submodules**: see which are missing, at another commit or changed inside; download, update, add, remove, and open them in their own tab. They follow when you switch branches or pull, unless that would lose work inside them, and their diff lists the commits that come in and out. Cloning can download them too.
- **Git LFS**: with [`git-lfs`](https://git-lfs.com) installed, clone, change and push repositories that keep their large files apart. Those files are marked, and their diff shows the real file and its size, images included, not its pointer. Choose which kinds of files are tracked, and download the missing ones with progress and cancel. If `git-lfs` is missing or not set up, GitOpen says so and never puts those files in the history; and it warns before you commit a file over 50 MB without it.
- **Worktrees**: work on several branches at once, each in a folder and a tab of its own. Create one from a branch, a new branch or a commit, see which have changes, and lock, move, remove or clean them up; before removing one, GitOpen lists the files and commits that would be lost. If a branch is in use in another worktree, it takes you there.
- **Pull requests**: one click opens GitHub, GitLab, Bitbucket, Codeberg or your own server with the branch ready to propose, pushing it first if needed. From a fork, it goes to the original repository.
- **Pull requests from GitHub and GitLab**: with [`gh`](https://cli.github.com) or [`glab`](https://gitlab.com/gitlab-org/cli) installed and signed in, the sidebar lists the open ones, yours and the ones waiting for your review, and the graph marks their branches as open, draft, approved or with checks failing. See the description, reviews, checks and conflicts of each one; check it out, create it with a title and description, or merge it in the way the repository allows. GitOpen never sees your token.
- **Stashes, tags and remotes**: save, apply, pop and drop stashes, see what each one holds and bring back a single file; create, push and delete tags; add and remove remotes.
- **File history and blame**: every commit that changed a file, and who last changed each line.
- **Command palette**: ⌘K / Ctrl+K finds actions, branches, tags, commits, changed files, worktrees, pull requests and recent repositories from a few letters, with what you use most first. What can't be done now says why.
- **Keyboard**: stage, commit, switch branches and push without the mouse. `?` lists the shortcuts; change them in Settings, which warns you about repeated ones. Shift+F10 opens the menu of whatever has the focus.
- **Menu bar** on macOS, with the same actions and shortcuts. On Windows and Linux, the palette lists them all.
- **Repositories**: open, clone or create them; tabs remember what you had open. Also opens from the terminal: `gitopen ~/code/project`.
- **Updates**: GitOpen looks for new versions every hour, downloads them in the background and shows what they bring. It installs one only when you say so, with a restart; in Settings you can have it not look by itself. Every update is signed, and one with another signature is refused.
- **Settings**: light, dark or system theme, default pull mode, background fetch, notifications, keyboard shortcuts, and your Git name and email per repository or globally.
- **Errors you can act on**: common Git failures (diverged branches, missing credentials, changes in the way, rejected pushes) come with a plain explanation before Git's own message.

The interface is in English, Spanish, Simplified Chinese, Brazilian Portuguese and Japanese. It follows the language of your system, and you can change it in Settings.

### Coming next

- Choosing a side when a submodule is in conflict, and pushing it together with its repository.

## How it is built

GitOpen is a [Tauri 2](https://tauri.app) app: a Rust core and a React + TypeScript interface.

| Part | Where | What it does |
|---|---|---|
| Git reads | `src-tauri/src/git.rs`, `worktree.rs`, `history.rs` | History, branches, status, diffs, blame and file history through `git2` (libgit2) |
| History and search | `src-tauri/src/log.rs`, `search.rs` | The history in pages, and searching all of it with your own `git` |
| Git writes | `src-tauri/src/ops.rs` | Staging, commits, branches, sync, stash, rebase… through your own `git` |
| Ignoring files | `src-tauri/src/ignore.rs` | The rules written in `.gitignore`, a file that no git command writes |
| Pull requests | `src-tauri/src/forge.rs` | GitHub and GitLab, through your own `gh` and `glab` |
| Submodules | `src-tauri/src/submodules.rs` | Their state and operations, and keeping them in step when the repository moves to another commit |
| Git LFS | `src-tauri/src/lfs.rs` | Reading pointers, and your own `git-lfs` for the rest |
| Worktrees | `src-tauri/src/trees.rs` | Listing, creating and removing them, and what would be lost with one |
| Graph layout | `src-tauri/src/graph.rs` | Works out the lanes and lines of each row; the interface only draws them |
| Commands | `src-tauri/src/lib.rs` | What the interface calls with `invoke` |
| Actions | `src/commands/` | The one list of actions behind the toolbar, menus, palette and shortcuts |
| Interface | `src/` | React; the commit list and the long lists of files only render the rows on screen |

Anything that changes a repository or talks to a remote (commit, push, pull, rebase) runs your own `git`, so your credentials, SSH keys and hooks keep working as they do in the terminal, with the same `PATH` even when you open GitOpen from the Dock or a launcher. GitOpen never asks for passwords: if Git needs one, set up a credential helper or an SSH key as you would for the terminal.

## Development

You need [Rust](https://rustup.rs), Node.js 22 or later, [pnpm](https://pnpm.io) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your system.

```bash
pnpm install
pnpm tauri dev                     # run the app
pnpm tauri dev -- -- ~/code/repo   # run it with a repository open
pnpm tauri build                   # build installers for your system
```

Checks, all at once with `scripts/check.sh`. On every pull request they also run on Windows and Linux; the Mac is only checked on the maintainer's computer, so run them before pushing:

```bash
pnpm build                     # type-checks and builds the interface
pnpm test                      # tests for the interface
(cd src-tauri && cargo test)   # tests for the Rust core
pnpm e2e                       # whole journeys in a browser, checked with git
```

`pnpm e2e` uses the Chrome of your computer, or the Chromium of Playwright if you have it; `GITOPEN_E2E_BROWSER=msedge` chooses another. It makes its own repositories, with a git configuration of its own. When one fails, it says how to see what happened step by step. The speed and the memory with a big repository are in [docs/performance.md](docs/performance.md).

To use the interface in a normal browser, with its developer tools and real repositories, run these two and open `http://localhost:5299/?repo=/path/to/a/repository`:

```bash
(cd src-tauri && cargo run --example bridge -- 5298 http://localhost:5299)
pnpm vite --config e2e/vite.config.ts
```

Add `&platform=Win32` to see the shortcuts of Windows, or `&bridge=<port>` if the first one listens on another port. `&lang=ja` changes the language, also to one that isn't ready yet, and `&lang=pseudo` shows longer texts, to find those that don't fit.

### Where it was last tested

Changes are tested on the maintainer's computer with `scripts/check.sh`, and a release waits for nothing else ([RULES.md](RULES.md)). GitHub runs the same tests on Windows and Linux afterwards, without anyone waiting for them, so what is published may not have been tried there.

| System | Last tested | What |
|---|---|---|
| macOS 26.7.3, Apple M5 | 22 December 2026 | GitOpen 1.0.0, all of `scripts/check.sh` |
| Windows, on GitHub's runner | 22 December 2026 | GitOpen 1.0.0: the same tests, and the installed app, which opened a repository and committed to it |
| Linux (Ubuntu 24.04), on GitHub's runner | 22 December 2026 | GitOpen 1.0.0: the same tests. The installed app: 0.19.0, on 21 December 2026 |

If something fails on your system, [tell us](https://github.com/DanoGlez-Studio/GitOpen/issues/new/choose).

### Releasing

Once, whoever maintains the project creates the key that signs the updates with `scripts/new-updater-key.sh`, puts its public half in `src-tauri/tauri.conf.json` and keeps a copy of the private one. If that key is lost, installed apps can't update themselves any more.

1. Set the new version everywhere with `node scripts/set-version.mjs 0.3.0`, and merge that change into `main`.
2. Tag it and push the tag: `git tag v0.3.0 && git push origin v0.3.0`.
3. The [Release workflow](.github/workflows/release.yml) makes one draft release, builds for Windows and Linux and attaches the installers to it. Afterwards it installs the app on both, opens a repository and commits to it (`e2e/installed.mjs`): the release doesn't wait for that.
4. At the same time, on the Mac with the Apple certificate, run `scripts/release-macos.sh 0.3.0`: it builds, signs and notarizes the app and adds it to the draft. Then it writes what installed apps read to find the version (`latest.json`) from every signature in the draft, and checks all of it: it ends well only if the draft is whole.
5. Write what is new and publish the draft. Installed apps find it from then on.
6. Update "Where it was last tested", above.

## Contributing

Bugs, ideas, translations and code are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). For a security problem, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
