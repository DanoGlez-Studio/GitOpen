# GitOpen

Free and open-source visual Git client for macOS, Windows and Linux. See your history as a graph, browse branches and inspect every commit, in a small native app.

> **Status:** early development. It can open repositories and show their history today, but it does not change them yet: no commits, pushes or pulls from the app.

## Features

- **Commit graph**: every branch, remote branch and tag in one view, with merges drawn as lanes. Large histories scroll smoothly.
- **Branches and tags**: local branches with how many commits they are ahead of or behind their upstream, remote branches by remote, and tags. Click one to jump to its commit.
- **Commit details**: full message, author, parents and the files that changed, with lines added and removed.
- **Tabs**: open several repositories at once. Open tabs and recent repositories are remembered.
- **Opens from the terminal**: `gitopen ~/code/project`.

The interface is in Spanish for now.

### Coming next

- Stage files or single hunks, and commit.
- Create, switch and merge branches.
- Fetch, pull and push.
- Stash.
- A diff view for each file.
- Interactive rebase and a conflict resolver.

## How it is built

GitOpen is a [Tauri 2](https://tauri.app) app: a Rust core and a React + TypeScript interface.

| Part | Where | What it does |
|---|---|---|
| Git reads | `src-tauri/src/git.rs` | History, branches, status and commit details through `git2` (libgit2) |
| Graph layout | `src-tauri/src/graph.rs` | Works out the lanes and lines of each row; the interface only draws them |
| Commands | `src-tauri/src/lib.rs` | What the interface calls with `invoke` |
| Interface | `src/` | React; the commit list only renders the rows on screen |

Anything that changes a repository or talks to a remote (commit, push, pull, rebase) will run your own `git`, so your credentials, SSH keys and hooks keep working as they do in the terminal.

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
