# GitOpen

Free and open-source visual Git client for macOS, Windows and Linux. See your history as a graph, browse branches and inspect every commit, in a small native app.

> **Status:** early development. The core of a Git client works today; expect rough edges.

## Features

- **Commit graph**: every branch, remote branch and tag in one view, with merges drawn as lanes and your uncommitted changes on top. Large histories scroll smoothly. Search commits by message, author, SHA or branch.
- **Stage and commit**: stage files or single hunks, discard changes, commit or amend. If nothing is staged, one click stages everything and commits.
- **Diffs**: old and new line numbers for working changes, staged changes and any commit's files; conflicted files show each side in its own colour.
- **Branches**: create, check out (double-click), rename, delete, merge, rebase, and bring remote branches in as local ones.
- **Commit actions**: cherry-pick, revert, reset (soft, mixed, hard), undo the last commit, check out a commit, tag it, open it on GitHub, GitLab or Bitbucket.
- **Interactive rebase**: reorder, reword, squash, fixup or drop commits from a dialog. No editor opens.
- **Sync**: fetch, pull (fast-forward only, merge or rebase, with local changes set aside and restored), push (sets the upstream on the first push, force with lease when needed), and background fetch every few minutes.
- **Conflicts**: a banner to continue, skip or abort a merge, rebase, cherry-pick or revert; conflicted files show both sides, and one click keeps yours or theirs.
- **Stashes, tags and remotes**: save, apply, pop and drop stashes; create, push and delete tags; add and remove remotes.
- **File history and blame**: every commit that changed a file, and who last changed each line.
- **Repositories**: open, clone or create them; tabs remember what you had open. Also opens from the terminal: `gitopen ~/code/project`.
- **Settings**: light, dark or system theme, default pull mode, background fetch, and your Git name and email per repository or globally.
- **Errors you can act on**: common Git failures (diverged branches, missing credentials, changes in the way, rejected pushes) come with a plain explanation before Git's own message.

The interface is in Spanish for now.

### Coming next

- Drag and drop in the graph (merge or rebase by dragging a branch).
- Submodules and Git LFS.
- Pull requests from GitHub and GitLab.
- An interface in English and other languages.

## How it is built

GitOpen is a [Tauri 2](https://tauri.app) app: a Rust core and a React + TypeScript interface.

| Part | Where | What it does |
|---|---|---|
| Git reads | `src-tauri/src/git.rs`, `worktree.rs`, `history.rs` | History, branches, status, diffs, blame and file history through `git2` (libgit2) |
| Git writes | `src-tauri/src/ops.rs` | Staging, commits, branches, sync, stash, rebase… through your own `git` |
| Graph layout | `src-tauri/src/graph.rs` | Works out the lanes and lines of each row; the interface only draws them |
| Commands | `src-tauri/src/lib.rs` | What the interface calls with `invoke` |
| Interface | `src/` | React; the commit list only renders the rows on screen |

Anything that changes a repository or talks to a remote (commit, push, pull, rebase) runs your own `git`, so your credentials, SSH keys and hooks keep working as they do in the terminal. GitOpen never asks for passwords: if Git needs one, set up a credential helper or an SSH key as you would for the terminal.

## Development

You need [Rust](https://rustup.rs), Node.js 22 or later, [pnpm](https://pnpm.io) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your system.

```bash
pnpm install
pnpm tauri dev                     # run the app
pnpm tauri dev -- -- ~/code/repo   # run it with a repository open
pnpm tauri build                   # build installers for your system
```

Checks, also run on every push and pull request:

```bash
pnpm build                     # type-checks and builds the interface
cd src-tauri && cargo test     # tests for the Rust core
```

## License

[MIT](LICENSE)
