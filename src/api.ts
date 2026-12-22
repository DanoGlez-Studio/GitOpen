import { Channel, invoke } from "@tauri-apps/api/core";
import { CommandError, Failure } from "./errors";
import type { RemotePage } from "./forge";
import { locale, t } from "./i18n";

export interface BranchInfo {
  name: string;
  target: string;
  isHead: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Where it pulls from and pushes to, when that isn't a branch of a remote, as with a fork's pull request. */
  link?: BranchLink | null;
}

export interface BranchLink {
  /** A remote, or the address of a repository. */
  remote: string;
  /** The name of the branch there, or a ref such as "refs/pull/7/head". */
  branch: string;
  /** It can be pulled, but not pushed. */
  readOnly: boolean;
}

export interface RepoInfo {
  path: string;
  name: string;
  /** Its own git folder: the same however `path` is written, and different in each worktree. */
  id: string;
  /** The git folder that all the worktrees of a repository share. */
  common: string;
  /** The name of the repository, if this is one of its linked worktrees. */
  worktreeOf: string | null;
  head: string | null;
  headTarget: string | null;
  localBranches: BranchInfo[];
  remoteBranches: BranchInfo[];
  tags: string[];
  remotes: string[];
  /** Fetch URL of each remote, in the order of `remotes`. */
  remoteUrls: string[];
  /** Main branch of each remote, in the same order, or null if it isn't known here. */
  remoteHeads: (string | null)[];
  stashes: number;
  changedFiles: number;
}

/** Vertical anchor in a row: 0 top edge, 1 middle (the dot), 2 bottom edge. */
type Anchor = 0 | 1 | 2;
export type Segment = [fromCol: number, fromY: Anchor, toCol: number, toY: Anchor, color: number];

export interface GraphRow {
  column: number;
  color: number;
  segments: Segment[];
}

export type RefKind = "head" | "local" | "remote" | "tag";

export interface RefLabel {
  name: string;
  kind: RefKind;
}

export interface CommitRow {
  id: string;
  shortId: string;
  summary: string;
  author: string;
  email: string;
  /** Null if the commit has no date that can be read. */
  time: number | null;
  parents: string[];
  refs: RefLabel[];
  graph: GraphRow;
}

/** A page of the history; `history.ts` joins them. */
export interface CommitLog {
  commits: CommitRow[];
  /** How many commits there are, loaded or not. */
  total: number;
  /** Full names of the branches and tags that can't be shown: their commit is missing or damaged. */
  broken: string[];
  /** State of the references the pages belong to. The next ones have to ask for the same. */
  refs: string;
}

/** Which branches the graph shows, by their full name (`refs/heads/main`). */
export interface RefFilter {
  /** Only these, if there are any. */
  only: string[];
  hidden: string[];
}

/** A commit, and its position in the graph or null if it isn't there. */
export interface Place {
  id: string;
  index: number | null;
}

/** What to look for. Empty fields don't count, and the rest have to match all at once. */
export interface SearchQuery {
  message: string;
  author: string;
  /** Days as `2026-12-31`, both included. */
  since: string;
  until: string;
  /** A path, or a pattern if it has `*` or `?`. */
  file: string;
  /** Text that a commit adds or removes, or a regular expression for the lines it changes. */
  text: string;
  regex: boolean;
}

export type FileStatus = "added" | "deleted" | "modified" | "renamed" | "copied" | "typechange";

export interface FileChange {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  /** The entry is a submodule: what changed is the commit it points to. */
  submodule: boolean;
  /** It is in Git LFS. Its lines aren't counted. */
  lfs: boolean;
  additions: number;
  deletions: number;
  /** Its lines weren't counted: the list had too much to read, and this is one of its biggest files. */
  uncounted: boolean;
}

export interface CommitDetail {
  id: string;
  message: string;
  author: string;
  email: string;
  /** Null if the commit has no date that can be read. */
  authorTime: number | null;
  committer: string;
  commitTime: number | null;
  parents: string[];
  files: FileChange[];
}

export type EntryStatus = "added" | "deleted" | "modified" | "renamed" | "typechange" | "untracked" | "conflicted";

/** What changed in a submodule, instead of in a file's content. */
export interface SubmoduleChange {
  from: string | null;
  to: string | null;
  /** Uncommitted changes inside the submodule: only a commit made in it can save them. */
  dirty: boolean;
  /** Another repository that `.gitmodules` doesn't list, so not really a submodule. */
  foreign: boolean;
}

/** The sides of a conflict as git names them; `conflict.ts` has the names to show. */
export type ConflictSide = "ours" | "theirs";
export type GoneSide = ConflictSide | "both";

export interface StatusEntry {
  path: string;
  oldPath: string | null;
  status: EntryStatus;
  /** Set when the entry is a submodule, or (if untracked) another repository inside this one. */
  submodule: SubmoduleChange | null;
  /** For a conflicted file: the side that doesn't have it, if any. */
  gone: GoneSide | null;
}

export type ConflictSegment =
  | { type: "clean"; lines: string[] }
  | { type: "conflict"; base: string[]; ours: string[]; theirs: string[] };

/** A conflicted file: the lines git could join, and both versions where it could not. */
export interface ConflictFile {
  path: string;
  segments: ConflictSegment[];
  /** Fingerprint of the file on disk, to save only over what was read. */
  disk: string;
  /** The file on disk is no longer what git left: the user has already worked on it. */
  edited: boolean;
  /** Only if `edited`: what it has now. Null if it was deleted or isn't text. */
  diskText: string | null;
  crlf: boolean;
  finalNewline: boolean;
}

/** Whether staging an entry does something: always for a file, and for a submodule only if its commit changed. */
export function canStage(submodule: SubmoduleChange | null): boolean {
  return !submodule || (!submodule.foreign && submodule.from !== submodule.to);
}

export type RepoState = "clean" | "merge" | "rebase" | "cherry-pick" | "revert" | "bisect" | "apply";

export interface WorkingStatus {
  staged: StatusEntry[];
  unstaged: StatusEntry[];
  conflicted: StatusEntry[];
  state: RepoState;
  preparedMessage: string | null;
  unborn: boolean;
}

/** "commit": against its first parent. "compare": against another commit, the `base`. */
export type DiffSource = "unstaged" | "staged" | "commit" | "compare";

/** A file, and which two versions of it to compare. */
export interface FileVersions {
  source: DiffSource;
  file: string;
  commit?: string;
  base?: string;
}

export interface DiffOpts {
  /** Unchanged lines around each change, 3 by default. A large number gives the whole file. */
  context?: number;
  /** Such a diff is only for reading: `applyLines` refuses it. */
  ignoreWhitespace?: boolean;
}

export interface DiffLine {
  /** Conflict views also use "<" (ours), ">" (theirs), "|" (base) and "=" (marker lines). */
  kind: "+" | "-" | " " | "\\" | "<" | ">" | "|" | "=";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface DiffHunk {
  header: string;
  /** Changes when the hunk does; `applyLines` needs the one of the diff on screen. */
  fingerprint: string;
  lines: DiffLine[];
}

export interface SubmoduleDiff extends SubmoduleChange {
  /** Commits that `to` has and `from` doesn't, newest first. */
  added: CommitBrief[];
  /** Commits that `from` has and `to` doesn't, newest first. */
  removed: CommitBrief[];
  /** False when the commits can't be read: the submodule isn't downloaded or lacks them. */
  known: boolean;
}

export interface LfsVersion {
  size: number;
  /** In LFS, and not in the history. */
  lfs: boolean;
  /** Its content is on this computer. */
  here: boolean;
}

/** In a conflict, "old" is ours and "new" theirs. */
export interface LfsVersions {
  old: LfsVersion | null;
  new: LfsVersion | null;
}

export interface LfsPattern {
  pattern: string;
  /** The file that has it, such as ".gitattributes". */
  file: string;
}

export interface LfsStatus {
  /** Null if the repository doesn't use LFS. "noHook": a push wouldn't upload the content. */
  setup: "ready" | "missing" | "notSetUp" | "noHook" | null;
  patterns: LfsPattern[];
  /** The user told git-lfs not to download on its own. */
  skips: boolean;
  /** Files of which only the pointer is here, and what they take to download. */
  pending: number;
  pendingBytes: number;
  /** Files with a pattern whose content is in the history all the same. */
  plain: string[];
  /** The files asked about that go to LFS. */
  marked: string[];
}

export interface LfsTracking {
  patterns: string[];
  /** Files taken by their exact name. */
  names: string[];
  /** Files already in the index, to move to LFS there. */
  stored: string[];
}

export interface LargeFile {
  path: string;
  size: number;
  /** It has a pattern, but it was staged whole. */
  tracked: boolean;
  /** Already in the index. */
  stored: boolean;
}

export interface LargeFiles {
  files: LargeFile[];
  /** git-lfs is there to take them. */
  installed: boolean;
}

export interface FileDiff {
  path: string;
  /** Set when the path is a submodule; then there are no hunks. */
  submodule: SubmoduleDiff | null;
  conflict: boolean;
  /** For a conflict: the side that doesn't have the file, if any. */
  gone: GoneSide | null;
  oldPath: string | null;
  binary: boolean;
  tooLarge: boolean;
  /** Git filters the file (Git LFS, for example): `applyLines` refuses it, it only goes whole. */
  filtered: boolean;
  /** Set when a side is in Git LFS. The hunks are those of the real files, if they are here. */
  lfs: LfsVersions | null;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

/** Full text of each version a diff compares; null if it doesn't exist or isn't text that can be shown. */
export interface FileSides {
  old: string | null;
  new: string | null;
}

/** One version of a file that may be an image. */
export interface ImageVersion {
  /** Null if its content isn't an image; then `data` is empty. */
  mime: string | null;
  size: number;
  /** In base64. */
  data: string;
  /** It is in Git LFS and its content isn't downloaded. */
  missing: boolean;
}

/** A side is null when the file doesn't exist there. */
export interface ImageSides {
  old: ImageVersion | null;
  new: ImageVersion | null;
}

/** "contribution": what `to` brings since it left `from`. "direct": both as they are now. */
export type CompareMode = "contribution" | "direct";

/** Newest first, up to 500. */
export interface CommitList {
  list: CommitBrief[];
  truncated: boolean;
}

export interface Comparison {
  /** "direct" if there is no common ancestor, whatever was asked for. */
  mode: CompareMode;
  from: CommitBrief;
  to: CommitBrief;
  ancestor: string | null;
  /** The commit the files are compared against: `from`, or the common ancestor. */
  base: string;
  /** Commits that `to` has and `from` doesn't. */
  added: CommitList;
  /** The other way round; only in "direct". */
  removed: CommitList;
  files: FileChange[];
}

/** What to apply of one hunk. */
export interface LinePick {
  hunk: number;
  fingerprint: string;
  /** Positions in the hunk's `lines`; leave it out for the whole hunk. */
  lines?: number[];
}

export interface StashEntry {
  index: number;
  message: string;
  id: string;
}

export interface StashFile extends FileChange {
  /** Its diff is the one of this commit: the stash, or the one that keeps its untracked files. */
  commit: string;
}

export interface StashDetail {
  id: string;
  message: string;
  /** Null if the commit has no date that can be read. */
  time: number | null;
  /** The commit it was made on. */
  base: string | null;
  files: StashFile[];
}

/**
 * missing: not downloaded. current: at the commit this repository records.
 * moved: at another commit. conflicted: a merge left two candidate commits.
 */
export type SubmoduleState = "missing" | "current" | "moved" | "conflicted";

export interface SubmoduleInfo {
  name: string;
  path: string;
  /** Null when `.gitmodules` has no entry for it. */
  url: string | null;
  /** The commit this repository records for it. */
  recorded: string | null;
  checkedOut: string | null;
  /** The branch checked out inside it, or null when its HEAD is detached. */
  branch: string | null;
  state: SubmoduleState;
  /** Uncommitted changes inside it. */
  dirty: boolean;
  /** Commits inside it that no branch, remote branch or tag holds. */
  looseCommits: number;
}

/** What happened to the submodules after an operation that moves HEAD. */
export interface SubmoduleFollow {
  updated: string[];
  /** Submodules left as they were, and why. */
  warnings: Failure[];
  /** What went wrong once the operation was done, such as a hook. */
  notes: Failure[];
  /** Files in Git LFS that are only their pointer now, and whether `lfsDownload` can bring them. */
  lfs: { files: number; download: boolean } | null;
}

/** A folder of the repository, each one on its own branch. The main one comes first. */
export interface Worktree {
  /** As `RepoInfo.id`. */
  id: string;
  path: string;
  main: boolean;
  /** The one that asks for the list. */
  current: boolean;
  /** A repository without files of its own, which only has worktrees. */
  bare: boolean;
  /** Also in the middle of a rebase. Null if HEAD is detached. */
  branch: string | null;
  head: string | null;
  /** Why it is locked, empty if nobody said. Null if it isn't. */
  locked: string | null;
  /** Its folder isn't there any more. */
  missing: boolean;
  /** Files with uncommitted changes; null in the current one, where they are known already. */
  changes: number | null;
  state: RepoState;
}

/** What a new worktree starts on. A remote branch gets its local one. */
export type WorktreeSource =
  | { kind: "branch"; name: string; remote: boolean }
  | { kind: "newBranch"; name: string; start: string | null }
  | { kind: "commit"; sha: string };

/** Up to 100 of the `total`, newest first. */
export interface LostCommits {
  total: number;
  list: CommitBrief[];
}

/** What goes away with some worktrees and is nowhere else. */
export interface WorktreeLoss {
  /** The ones inside submodules, and the ones git was told not to look at, included. */
  files: string[];
  /** Folders end in "/". */
  ignored: string[];
  /** Repositories inside the ignored folders. */
  repositories: string[];
  /** Ignored folders too big to look for repositories in all of them. */
  unsearched: string[];
  /** Commits of a detached HEAD that no branch has. */
  commits: LostCommits;
  /** Commits where HEAD was before, and that nothing else remembers. */
  past: LostCommits;
  /** Repositories inside with something their remotes don't have. */
  submodules: { path: string; commits: number; autostash: boolean }[];
  state: RepoState;
  /** Changes that git set aside to start what `state` says. */
  autostash: boolean;
  /** Removing or cleaning up needs it, to take away only what the user has seen. */
  fingerprint: string;
}

export interface CommitBrief {
  id: string;
  shortId: string;
  summary: string;
  author: string;
  email: string;
  /** Null if the commit has no date that can be read. */
  time: number | null;
}

/** What a merge or a rebase would do. See `src-tauri/src/preview.rs`. */
export interface JoinPreview {
  outcome: "nothing" | "forward" | "clean" | "conflicts" | "unrelated" | "unknown";
  /** How many the merge brings, or the rebase applies again. */
  commits: number;
  /** In conflict. For a rebase, in the first commit that has any. */
  files: string[];
  /** Where a rebase would stop. */
  stop: { step: number; commit: CommitBrief } | null;
}

/** Moving a branch: the commits it gets and leaves behind, and how many of those are in no other branch or tag. */
export interface MovePreview {
  gained: number;
  leftOut: number;
  nowhere: number;
}

export interface BlameHunk {
  commit: CommitBrief;
  /** 1-based number of the hunk's first line. */
  start: number;
  lines: string[];
}

export type RebaseAction = "pick" | "reword" | "squash" | "fixup" | "drop";

export interface RebaseStep {
  sha: string;
  action: RebaseAction;
  message?: string | null;
}

/** An action that can be undone. */
export interface UndoInfo {
  id: number;
  kind:
    | "commit" | "amend" | "merge" | "rebase" | "cherryPick" | "revert" | "pull" | "reset" | "checkout" | "createBranch"
    | "renameBranch" | "deleteBranch" | "moveBranch" | "deleteTag" | "createTag" | "dropStash" | "discard";
  /** A branch, tag, short SHA, stash message or file; for several files, how many. */
  subject: string | null;
  /** The commits it made are already in the branch's remote, where undoing changes nothing. */
  pushed: boolean;
}

/** One of the places HEAD has been. */
/** What is about to be done, to know if it could be undone. */
export type Planned =
  | { kind: "deleteBranch"; name: string }
  | { kind: "moveBranch"; name: string; to: string }
  | { kind: "reset"; mode: "keep"; sha: string };

export interface ReflogEntry {
  index: number;
  id: string;
  shortId: string;
  previous: string | null;
  /** Git's name for what moved it: "commit (amend)", "rebase (finish)", "checkout"… */
  action: string;
  message: string;
  time: number;
  /** Null if the commit no longer exists. */
  summary: string | null;
}

export interface Identity {
  name: string | null;
  email: string | null;
  /** Set in this repository's own config rather than the global one. */
  local: boolean;
}

/** "skipped" doesn't count: it was skipped, or may fail. */
export type CheckState = "pending" | "passing" | "failing" | "skipped";
/** "requested": somebody's review is still missing. */
export type Verdict = "approved" | "changes" | "commented" | "requested";
/** "ff" only in GitLab: the target branch moves forward, without a merge commit. */
export type MergeMethod = "merge" | "squash" | "rebase" | "ff";

export interface PullRequest {
  number: number;
  title: string;
  author: string;
  url: string;
  branch: string;
  target: string;
  /** The repository that has the branch, or null if it is gone. */
  headRepo: string | null;
  headSha: string;
  /** The branch is in another repository. */
  fork: boolean;
  draft: boolean;
  review: Verdict | null;
  /** All the checks together, or null if there are none. */
  checks: CheckState | null;
  updatedAt: string;
  /** Only known in the list, like `forMe`: waiting for the user's review. */
  mine: boolean;
  forMe: boolean;
}

export interface PullList {
  pulls: PullRequest[];
  truncated: boolean;
}

export interface PullDetail extends PullRequest {
  state: "open" | "merged" | "closed";
  /** Markdown of a stranger: show it only with `Markdown`. */
  body: string;
  reviews: { author: string; state: Verdict }[];
  checkList: { name: string; state: CheckState; url: string | null }[];
  /** Null while the service works it out. */
  conflicts: boolean | null;
  /** The rules of the target branch don't allow the merge yet. */
  blocked: boolean;
  canMerge: boolean;
  /** The ones the repository allows, the usual one first. */
  methods: MergeMethod[];
}

export interface NewPull {
  title: string;
  body: string;
  /** The repository that has the branch. */
  from: string;
  branch: string;
  target: string;
  draft: boolean;
}

export type HunkAction = "stage" | "unstage" | "discard";
export type PullMode = "ff" | "merge" | "rebase";
/** "keep" moves the branch and the files, but stops if local changes are in the way. */
export type ResetMode = "soft" | "mixed" | "hard" | "keep";

/** How far along a git command is, at most ten times a second. */
export interface Progress {
  /** Git's own name for what it is doing, such as "Receiving objects"; empty if it hasn't said. */
  phase: string;
  /** Null while git doesn't know how much there is. */
  percent: number | null;
  count: number;
  /** Size and speed: "1.20 MiB | 3.00 MiB/s". */
  transfer: string | null;
  /** False during a step that can't be left halfway. */
  cancellable: boolean;
}

/** What a command needs to report its progress and be cancelled: see `follow` in operations.ts. */
export interface Task {
  id: string;
  onProgress: (p: Progress) => void;
}

let running = 0;
let idle: (() => void)[] = [];

let held: Promise<void> | null = null;

/** Make new commands wait until the returned function is called. */
export function holdCommands(): () => void {
  let release = () => {};
  held = new Promise((resolve) => (release = resolve));
  return () => {
    held = null;
    release();
  };
}

async function call<T = void>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (held) await held;
  running++;
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw CommandError.from(e);
  } finally {
    if (--running === 0) {
      idle.forEach((resolve) => resolve());
      idle = [];
    }
  }
}

function tracked<T = void>(cmd: string, args: Record<string, unknown>, { id, onProgress }: Task): Promise<T> {
  return call<T>(cmd, { ...args, id, channel: new Channel<Progress>(onProgress) });
}

/** Resolves once no command is running, so restarting the app can't cut a Git operation short. */
export const whenIdle = () => (running === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve)));

export const api = {
  repoInfo: (path: string) => call<RepoInfo>("repo_info", { path }),
  /** A page that starts at `from`. Without `refs` the history is read as it is now; with them, it fails if it has moved. */
  commitLog: (path: string, filter: RefFilter, refs: string | null = null, from = 0) => call<CommitLog>("commit_log", { path, filter, refs, from }),
  /** Where some commits are in the whole history, by id or name. Null for the ones that don't exist. */
  commitPlaces: (path: string, filter: RefFilter, refs: string, targets: string[]) =>
    call<(Place | null)[]>("commit_places", { path, filter, refs, targets }),
  /** While it is the same, the history, the branches and the stashes are too. */
  refsState: (path: string) => call<string>("refs_state", { path }),
  /** Starts a search and stops the one this repository had. */
  searchStart: (path: string, query: SearchQuery) => call<number>("search_start", { path, query }),
  /** The next results: it waits for them a moment, and there may be none yet. */
  searchNext: (id: number) => call<{ commits: CommitBrief[]; done: boolean }>("search_next", { id }),
  searchCancel: (id: number) => call("search_cancel", { id }),
  commitDetail: (path: string, id: string) => call<CommitDetail>("commit_detail", { path, id }),
  initialPath: () => call<string | null>("initial_path"),

  workingStatus: (path: string) => call<WorkingStatus>("working_status", { path }),
  fileDiff: (path: string, { source, file, commit, base }: FileVersions, opts?: DiffOpts) =>
    call<FileDiff>("file_diff", { path, source, file, commit, base, opts }),
  fileSides: (path: string, { source, file, commit, base }: FileVersions) =>
    call<FileSides>("file_sides", { path, source, file, commit, base }),
  fileImage: (path: string, { source, file, commit, base }: FileVersions) =>
    call<ImageSides>("file_image", { path, source, file, commit, base }),
  /** `from` and `to` are commits or full ref names, such as "refs/heads/main". */
  /** Two commits with the oldest first, wherever they are. */
  olderFirst: (path: string, a: string, b: string) => call<[from: string, to: string]>("older_first", { path, a, b }),
  compare: (path: string, from: string, to: string, mode: CompareMode) => call<Comparison>("compare", { path, from, to, mode }),
  stashList: (path: string) => call<StashEntry[]>("stash_list", { path }),
  stashDetail: (path: string, id: string) => call<StashDetail>("stash_detail", { path, id }),
  headMessage: (path: string) => call<string>("head_message", { path }),

  stage: (path: string, files: string[]) => call("stage", { path, files }),
  stageAll: (path: string) => call("stage_all", { path }),
  /** Add a rule to `.gitignore` for a new file, its folder or every file of its kind; gives back the rule. */
  ignore: (path: string, file: string, what: "file" | "folder" | "kind") => call<string>("ignore_path", { path, file, what }),
  unstage: (path: string, files: string[]) => call("unstage", { path, files }),
  unstageAll: (path: string) => call("unstage_all", { path }),
  discard: (path: string, files: string[]) => call("discard", { path, files }),
  /** `opts` must be the ones of the diff the picks come from. */
  applyLines: (path: string, file: string, picks: LinePick[], action: HunkAction, opts?: DiffOpts) =>
    call("apply_lines", { path, file, picks, action, opts }),
  commit: (path: string, message: string, amend: boolean) => call<string>("commit", { path, message, amend }),

  checkout: (path: string, branch: string, remote: boolean) => call<SubmoduleFollow>("checkout", { path, branch, remote }),
  checkoutCommit: (path: string, sha: string) => call<SubmoduleFollow>("checkout_commit", { path, sha }),
  createBranch: (path: string, name: string, start: string | null, switchTo: boolean) =>
    call<SubmoduleFollow>("create_branch", { path, name, start, switch: switchTo }),
  deleteBranch: (path: string, name: string, force: boolean) => call("delete_branch", { path, name, force }),
  deleteRemoteBranch: (path: string, name: string, task: Task) => tracked("delete_remote_branch", { path, name }, task),
  renameBranch: (path: string, old: string, name: string) => call("rename_branch", { path, old, new: name }),
  /** `target` and `onto` are full ref names: a local "alice/fix" can also be a branch of the remote "alice". */
  merge: (path: string, target: string, noFf: boolean) => call<SubmoduleFollow>("merge", { path, target, noFf }),
  rebase: (path: string, onto: string) => call<SubmoduleFollow>("rebase", { path, onto }),
  /** Point a branch at `to`, if it is still at `from`. */
  moveBranch: (path: string, name: string, from: string, to: string) => call<SubmoduleFollow>("move_branch", { path, name, from, to }),
  /** Commits or full ref names, as `merge`. */
  mergePreview: (path: string, from: string, into: string) => call<JoinPreview>("merge_preview", { path, from, into }),
  rebasePreview: (path: string, branch: string, onto: string) => call<JoinPreview>("rebase_preview", { path, branch, onto }),
  movePreview: (path: string, name: string, to: string) => call<MovePreview>("move_preview", { path, name, to }),
  cherryPick: (path: string, sha: string) => call<SubmoduleFollow>("cherry_pick", { path, sha }),
  revert: (path: string, sha: string) => call<SubmoduleFollow>("revert", { path, sha }),
  reset: (path: string, sha: string, mode: ResetMode) => call<SubmoduleFollow>("reset", { path, sha, mode }),
  /** Whether aborting the operation in progress would lose conflicts already resolved. */
  hasResolved: (path: string) => call<boolean>("has_resolved", { path }),
  sequence: (path: string, action: "continue" | "abort" | "skip") => call<SubmoduleFollow>("sequence", { path, action }),
  resolve: (path: string, file: string, side: ConflictSide) => call("resolve", { path, file, side }),

  conflictLoad: (path: string, file: string) => call<ConflictFile>("conflict_load", { path, file }),
  conflictSave: (path: string, file: string, text: string, disk: string) => call("conflict_save", { path, file, text, disk }),

  createTag: (path: string, name: string, sha: string, message: string | null) =>
    call("create_tag", { path, name, sha, message }),
  deleteTag: (path: string, name: string) => call("delete_tag", { path, name }),
  pushTag: (path: string, remote: string, name: string, task: Task) => tracked<string>("push_tag", { path, remote, name }, task),

  fetch: (path: string, task: Task) => tracked<string>("fetch", { path }, task),
  pull: (path: string, mode: PullMode, task: Task) => tracked<SubmoduleFollow>("pull", { path, mode }, task),
  push: (path: string, force: boolean, task: Task) => tracked<string>("push", { path, force }, task),
  /** Stop a task and everything it started. False if it has ended or can't be left halfway. */
  cancel: (id: string) => call<boolean>("cancel", { id }),
  addRemote: (path: string, name: string, url: string) => call("add_remote", { path, name, url }),
  removeRemote: (path: string, name: string) => call("remove_remote", { path, name }),

  stashSave: (path: string, message: string | null, includeUntracked: boolean) =>
    call("stash_save", { path, message, includeUntracked }),
  stashAction: (path: string, action: "apply" | "pop" | "drop", id: string) =>
    call<string>("stash_action", { path, action, id }),
  /** Write a file as it is in a commit, with the index left alone. Deletes it if the commit doesn't have it. */
  restoreFile: (path: string, commit: string, file: string) => call("restore_file", { path, commit, file }),
  /** Whether writing over this file may lose something. */
  fileChanged: (path: string, file: string) => call<boolean>("file_changed", { path, file }),

  undoLast: (path: string) => call<UndoInfo | null>("undo_last", { path }),
  undoRun: (path: string, id: number) => call<SubmoduleFollow>("undo_run", { path, id }),
  /** Whether discarding these files could be undone afterwards. */
  canRestore: (path: string, files: string[]) => call<boolean>("can_restore", { path, files }),
  /** Whether something could be undone once it is done. */
  canUndo: (path: string, planned: Planned) => call<boolean>("can_undo", { path, planned }),
  reflog: (path: string, limit?: number) => call<ReflogEntry[]>("reflog", { path, limit }),

  submodules: (path: string) => call<SubmoduleInfo[]>("submodules", { path }),
  submoduleAdd: (path: string, url: string, dest: string, branch: string | null, task: Task) =>
    tracked("submodule_add", { path, url, dest, branch }, task),
  /** Download the submodules and check out the commits this repository records. Empty `files` means all of them. */
  submoduleUpdate: (path: string, files: string[], task: Task) => tracked("submodule_update", { path, files }, task),
  /** Move a submodule to the latest commit of its remote branch. */
  submoduleLatest: (path: string, file: string, task: Task) => tracked("submodule_latest", { path, file }, task),
  /** `force` also throws away changes inside it. */
  submoduleRemove: (path: string, file: string, force: boolean) => call("submodule_remove", { path, file, force }),

  /** How the repository uses Git LFS, and which of `files` go there. */
  lfsStatus: (path: string, files: string[]) => call<LfsStatus>("lfs_status", { path, files }),
  /** Only in this repository. */
  /** Both give back the hooks of the repository's own that git-lfs left as they were. */
  lfsSetUp: (path: string) => call<string[]>("lfs_set_up", { path }),
  lfsTrack: (path: string, files: LfsTracking) => call<string[]>("lfs_track", { path, files }),
  lfsUntrack: (path: string, pattern: string, file: string) => call("lfs_untrack", { path, pattern, file }),
  lfsDownload: (path: string, task: Task) => tracked("lfs_download", { path }, task),
  /** What the next commit has that is better in LFS. `loose`: the files it will stage first. */
  largeFiles: (path: string, loose: string[]) => call<LargeFiles>("large_files", { path, loose }),

  worktrees: (path: string) => call<Worktree[]>("worktrees", { path }),
  worktreeAdd: (path: string, folder: string, source: WorktreeSource) => call<SubmoduleFollow & { path: string }>("worktree_add", { path, folder, source }),
  worktreeLock: (path: string, folder: string, reason: string) => call("worktree_lock", { path, folder, reason }),
  worktreeUnlock: (path: string, folder: string) => call("worktree_unlock", { path, folder }),
  /** Gives its new path, as the list has it. */
  worktreeMove: (path: string, folder: string, to: string) => call<string>("worktree_move", { path, folder, to }),
  worktreeLoss: (path: string, folders: string[]) => call<WorktreeLoss>("worktree_loss", { path, folders }),
  /** Gives what went wrong if it is no longer a worktree but part of its folder is still there. */
  worktreeRemove: (path: string, folder: string, seen: string) => call<Failure | null>("worktree_remove", { path, folder, seen }),
  /** Forget these, whose folder is gone. It fails if they aren't all the ones that git would forget. */
  worktreePrune: (path: string, folders: string[], seen: string) => call("worktree_prune", { path, folders, seen }),
  pullRequests: (forge: RemotePage) => call<PullList>("pull_requests", { forge }),
  pullRequest: (forge: RemotePage, number: number) => call<PullDetail>("pull_request", { forge, number }),
  /** `name`: how to call the branch here. `remote`: the one that has the pull requests. */
  pullCheckout: (path: string, forge: RemotePage, number: number, name: string, remote: string | null, task: Task) =>
    tracked<SubmoduleFollow>("pull_request_checkout", { path, forge, number, name, remote }, task),
  pullCreate: (forge: RemotePage, pull: NewPull) => call<{ number: number; url: string }>("pull_request_create", { forge, pull }),
  /** `sha`: the last commit the user saw. With newer ones, the server refuses. */
  pullMerge: (forge: RemotePage, number: number, method: MergeMethod, sha: string) => call("pull_request_merge", { forge, number, method, sha }),

  fileHistory: (path: string, file: string, limit?: number) => call<CommitBrief[]>("file_history", { path, file, limit }),
  blame: (path: string, file: string) => call<BlameHunk[]>("blame", { path, file }),
  rebaseCommits: (path: string, base: string) => call<CommitBrief[]>("rebase_commits", { path, base }),
  interactiveRebase: (path: string, base: string, steps: RebaseStep[]) =>
    call<SubmoduleFollow>("interactive_rebase", { path, base, steps }),
  identity: (path: string) => call<Identity>("identity", { path }),
  setIdentity: (path: string, name: string, email: string, global: boolean) =>
    call("set_identity", { path, name, email, global }),

  cloneRepo: (url: string, dest: string, task: Task) => tracked<string>("clone_repo", { url, dest }, task),
  initRepo: (path: string) => call("init_repo", { path }),
};

let formats: { lang: string; relative: Intl.RelativeTimeFormat; date: Intl.DateTimeFormat } | null = null;
function dates() {
  const lang = locale();
  if (formats?.lang !== lang) {
    formats = { lang, relative: new Intl.RelativeTimeFormat(lang, { numeric: "auto" }), date: new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" }) };
  }
  return formats;
}

/** What a badly written commit doesn't say. */
export const UNKNOWN = "—";

const dateOf = (seconds: number | null) => {
  const date = new Date(seconds === null ? NaN : seconds * 1000);
  // A broken commit can also have one that no calendar reaches, and formatting it would fail.
  return Number.isNaN(date.getTime()) ? null : date;
};

export function relativeTime(seconds: number | null): string {
  if (seconds === null || !dateOf(seconds)) return UNKNOWN;
  const diff = seconds - Date.now() / 1000;
  const abs = Math.abs(diff);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31536000],
    ["month", 2592000],
    ["week", 604800],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (const [unit, size] of units) {
    if (abs >= size) return dates().relative.format(Math.round(diff / size), unit);
  }
  return t("app.now");
}

export function fullDate(seconds: number | null): string {
  const date = dateOf(seconds);
  return date ? dates().date.format(date) : UNKNOWN;
}
