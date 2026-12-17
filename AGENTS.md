# Rules for agents

GitOpen is a Tauri 2 desktop app: a Rust core in `src-tauri/` and a React + TypeScript interface in `src/`. Setup is in [README.md](README.md).

**This repository is public.** Never commit secrets, tokens, personal paths or anyone's repository data.

## Before pushing

```bash
scripts/check.sh   # or: pnpm build && pnpm test && (cd src-tauri && cargo test)
```

Also read the files in `.claude/rules/`, if there are any: they apply to every agent.

## How the code is split

- **Reads** (history, branches, status, diffs) use `git2` in `src-tauri/src/git.rs`. Keep `git2` with `default-features = false`: it builds without OpenSSL on every platform. The exception is searching the history (`src-tauri/src/search.rs`), which runs the user's `git log` through `git_command`, because libgit2 has nothing like `-S`: every value goes in an argument of its own, and paths after `--` as `:(top,literal)`.
- **History pages** come from `src-tauri/src/log.rs`, which keeps the order of the commits and the state of the graph between pages. A page must give the same rows as reading everything at once. `refs_state` tells whether anything but files has changed; if a command starts depending on something else, add it there.
- **Writes and remotes** (commit, checkout, merge, rebase, fetch, pull, push) must run the user's `git` binary, not libgit2, so their credentials, SSH keys, hooks and config apply. Start it through `git_command` in `ops.rs`, which gives it the `PATH` of the user's terminal (`env.rs`).
- **What waits for the network** runs inside `tracked` (`src-tauri/src/progress.rs`), around `following` and `recorded` (`ops::pull` starts those two itself, after the download: what the user does meanwhile must not be undone with it), and starts git with `progress::git` and `--progress`: that is what reports how far along it is and lets the user cancel it. Before a local step that can't be left halfway, call `progress::no_way_back`. In the interface it goes through `follow` (`src/operations.ts`), or `inBackground` if the user didn't ask for it.
- **Submodules** live in `src-tauri/src/submodules.rs`. A command that moves HEAD or the index to another commit must run inside `submodules::following`, or the submodules stay behind and the next "stage all" commits their old version back. Never loosen git's own protections for them (such as `protocol.file.allow`) outside the tests.
- **Worktrees** live in `src-tauri/src/trees.rs` (`worktree.rs` is the files of one of them). Never take `.git` for a folder: what belongs to one worktree is in `repo.path()`, and what they share, in `repo.commondir()`. Removing one tells first what would be lost, and only that is removed.
- **Pull requests** live in `src-tauri/src/forge.rs`, which runs the user's `gh` or `glab`. Read only their JSON, never ask for or show a token, and never run them for a server of one's own before the user agrees (`isTrusted` in `src/forge.ts`). What strangers write is shown with `Markdown.tsx`, never as HTML. The tests and trials use programs that stand in for them, never a real account.
- **A branch may have another end than its upstream.** The one of a fork's pull request pushes to an address that isn't a remote (`BranchInfo.link`): it is marked when it is checked out, and only `ops::pull_end` decides where it goes. Any other branch is pushed as git does, never with a refspec of ours. Use `pushTarget` (`src/pulls.ts`) to say where it goes, and full ref names for a branch that git has to find.
- **Undo** lives in `src-tauri/src/undo.rs`. A command that changes the repository and can be taken back runs inside `undo::recorded`, itself inside `submodules::following`. Add its way back to `go_back`, with a round-trip test.
- **Graph layout** happens in Rust (`src-tauri/src/graph.rs`). The interface only draws the segments it receives. Change the layout there and cover it with a test.
- **Commands** exposed to the interface live in `src-tauri/src/lib.rs`. Mark them `#[tauri::command(async)]` so they run off the main thread, and run the ones that can take long (reading a repository, the network) through `blocking` so they don't hold up the rest, and keep their TypeScript types in `src/api.ts` in step.
- **Every text is in Spanish and English**, in `src/i18n/es` and `src/i18n/en`: use `t("area.key")`, `tx` when it has elements inside, and `{ one, other }` with `{n}` for plurals. Never build a sentence by joining pieces. Rust returns error codes, not sentences; their texts are in `errors.ts`.
- **Words**: in Spanish, commit, push, pull, fetch, merge, rebase, stash, cherry-pick, revert, reset, checkout, worktree, HEAD and blame stay in English, and the rest is translated: rama, etiqueta, remoto, preparar (stage), quitar (unstage), descartar (discard), submódulo. Address the user as «tú». In English, use Git's own words and sentence case.
- **One button for each thing.** Two visible buttons in the same view never do the same: a dropdown doesn't repeat the button next to it, and a dialog doesn't repeat what is behind it. Context menus and shortcuts don't count.
- The interface must work on macOS, Windows and Linux: no platform-only paths, fonts or shortcuts without a fallback.

- The window has a content security policy (`tauri.conf.json`): no remote content, inline scripts or WebAssembly. Don't loosen it to make a library work.

## Releases

The steps are in the README. The version lives in four files: change it with `scripts/set-version.mjs`. The Mac is never built or checked on GitHub, only on the maintainer's computer. `main` is protected: changes go through a pull request, merged with squash.
