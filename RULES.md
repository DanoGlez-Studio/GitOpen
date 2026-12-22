# Rules for every agent

For whoever changes this repository: a person, or any AI agent (Claude Code, Cursor, Antigravity, Codex and the rest). [AGENTS.md](AGENTS.md) says how the code is split and why; this says how to work. Where the two disagree, say so instead of choosing.

## Testing

- **The test is the one on this computer.** `scripts/check.sh` builds the interface and runs its tests, the tests of the core, and whole journeys in a browser against real repositories. It takes about four minutes on the maintainer's Mac. A change is ready when it passes there.
- **Don't wait for other machines.** GitHub runs the same tests on Windows and Linux for each pull request, and tries the installed app after a release. That is slow, so nothing waits for it: don't hold a merge or a release until it ends, and don't keep asking how it goes. If it turns out red, say so and fix it in the next change.
- **Say where it was last tested.** When the check passes for a release, update "Where it was last tested" in the [README](README.md#where-it-was-last-tested): the date, the version and the system. Only what was really run goes there.
- **Try what you changed where it is used**: in the app, or in a browser against the real commands (README, "Development"), with a repository made for it and never with one of the user's. Say what you tried and what you didn't.
- A test that measures time fails if the computer sleeps halfway. Run it again awake before believing it.

## While you change things

- **Nothing is lost without warning.** What can't be taken back asks first (`ui.confirm` with `danger`); the rest can be undone (`undo.rs`).
- **Never ask for, keep or show a password or a token.** Git, `gh` and `glab` have the user's own.
- Names of branches, paths and SHAs go to git as arguments of their own, never inside a text that a shell reads, and paths after `--`.
- Colours come from the variables of `App.css`. Look at what you change in the light theme and in the dark one.
- Everything new works with the keyboard, and on macOS, Windows and Linux.
- Don't do more than was asked. If something else needs fixing, say so.

## Cases to try, when they apply

A repository without commits, a detached HEAD, no remotes, a merge or a rebase halfway, paths with spaces, accents and emojis, files with CRLF, files that aren't UTF-8, a file without a line break at its end, and a big repository: a long history, thousands of changed files, files of many megabytes.

## Done means

1. `scripts/check.sh` passes on this computer.
2. New logic of the core has tests with temporary repositories, like those of `ops.rs`; new behaviour of the interface, a test or a journey in `e2e/tests`.
3. You tried it where it is used, and said what you didn't try.
4. The README says what is new under "Features", and no longer under "Coming next".

## Commits and pull requests

- Commits are in English: a title in sentence case that says what changes for whoever uses the app, and a short body with the why. No line that credits an AI as author or co-author.
- `main` is protected. Changes go through a pull request, merged with squash once the check passes on this computer.
- This repository is public. Never commit secrets, tokens, personal paths or anything of someone's repository.
- An agent that was handed one task by another does that task: it doesn't commit, push, merge, tag or publish.

## Publishing

The steps are in the README, under "Releasing". In short:

1. The version is set with `scripts/set-version.mjs` and merged into `main`.
2. A tag `v<version>` on `main` makes GitHub build the installers for Windows and Linux into a draft. They can't be built anywhere else.
3. `scripts/release-macos.sh <version>` builds the Mac app here, signs and notarizes it, and adds it to the draft. It also writes what installed apps read to find the version, from every signature in the draft, and checks all of it here: an update with a wrong signature, or without one of the systems, leaves people unable to update. Publish only if it ends well.
4. The draft gets what is new, written for whoever uses the app and not for whoever programs it, and is published. It doesn't wait for the trial of the installed app.
5. A release that is published is never built again: its installers and their signatures stay as they are. What needs fixing goes in the next version.
