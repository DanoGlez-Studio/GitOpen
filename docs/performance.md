# Performance

What GitOpen takes with a big repository, and how to measure it again. Measure before and after changing how the history is read or drawn.

## Measured

GitOpen 0.18.0 on 19 December 2026, on a Mac with an Apple M5 (10 cores, 24 GB) and macOS 26.7.3, with git 2.54. The repository has 100,000 commits (9,627 of them merges), 310 branches and tags, 2,000 files and 48 MB of packed objects, without git's commit-graph file.

| In the interface | |
|---|---|
| From opening it to the first commits on screen | 0.52 s (0.515 to 0.522 in five times) |
| Going down to the first commit, which loads the whole history | 1.3 s |
| Scrolling with the wheel | 16.7 ms between frames (60 a second), 18.4 ms or less in 99 of every 100, 33 ms the longest |
| A new commit, from pressing Refresh to seeing it | 0.84 s |
| Quick search, in the 100,000 commits already loaded | 0.04 s |
| Search by message | first results in 0.16 s, all 941 in 0.39 s |
| Search by author | first results in 0.09 s, all 2,516 in 0.35 s |
| Search by file | first results in 0.11 s, all 37 in 0.45 s |
| Search by a text in the changes | first results in 0.10 s, all 108 in 0.81 s |
| Reading one more page of 5,000 commits | 0.05 s |

| Memory | |
|---|---|
| The page (JavaScript) | 10 MB with the first commits, 91 MB with the whole history |
| The core | 10 MB without a repository, 112 MB with this one. It includes the packed objects of git that are mapped, 48 MB here |

| The app on the Mac | Without a repository | With this one |
|---|---|---|
| Until its window is there | 0.18 s (0.58 s the first time) | 0.18 s |
| Until it has nothing left to do | 0.44 s | 0.96 s (0.82 to 1.4) |
| Memory of its process | 99 MB | 161 MB |
| Memory with the processes of its WebView | 199 MB | 319 MB |

Nothing here takes more than a second to show the first commits. Putting the commits in order needs all of them, so opening, and refreshing when a branch has moved, grow with the size of the history.

## What these numbers are not

- The interface was measured in Chromium, without a window, against the core built for release. The app uses the WebView of the system and doesn't go through HTTP, so its times are near these but not the same.
- Opening is with a new process, but the files were already in the memory of the system: after restarting the computer it takes longer.
- "Nothing left to do" is when the app and its WebView have stopped using the processor for a second. It is the latest that the commits can be on screen, not the moment they appear.
- The memory is the resident one (`ps`), which counts what several processes share once in each.
- It is a made-up repository. A real one has longer messages, bigger files and other shapes.
- Nothing has been measured on Windows or Linux.

## Measuring again

With Node 22.18 or later, and Chrome or the Chromium of Playwright:

```bash
pnpm install
node scripts/bench.mjs
```

It makes the repository, always the same one, in a temporary folder, and deletes it at the end. `--commits 20000` makes it smaller and `--runs 3` opens it fewer times. Close what uses the processor first.

For the app on a Mac, build it with another identifier, so that it doesn't use the tabs and settings of the GitOpen you have installed, which must be closed. It opens and closes ten times:

```bash
pnpm tauri build --bundles app --config '{"identifier":"dev.gitopen.bench"}'
node scripts/bench.mjs --app src-tauri/target/release/bundle/macos/GitOpen.app
rm -rf ~/Library/WebKit/dev.gitopen.bench ~/Library/Caches/dev.gitopen.bench
```
