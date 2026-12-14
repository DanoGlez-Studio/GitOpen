import { invoke } from "@tauri-apps/api/core";

export interface BranchInfo {
  name: string;
  target: string;
  isHead: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
}

export interface RepoInfo {
  path: string;
  name: string;
  head: string | null;
  headTarget: string | null;
  localBranches: BranchInfo[];
  remoteBranches: BranchInfo[];
  tags: string[];
  remotes: string[];
  /** Fetch URL of each remote, in the order of `remotes`. */
  remoteUrls: string[];
  stashes: number;
  changedFiles: number;
}

/** Vertical anchor in a row: 0 top edge, 1 middle (the dot), 2 bottom edge. */
export interface Segment {
  from_col: number;
  from_y: 0 | 1 | 2;
  to_col: number;
  to_y: 0 | 1 | 2;
  color: number;
}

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
  time: number;
  parents: string[];
  refs: RefLabel[];
  graph: GraphRow;
}

export interface CommitLog {
  commits: CommitRow[];
  truncated: boolean;
}

export type FileStatus = "added" | "deleted" | "modified" | "renamed" | "copied" | "typechange";

export interface FileChange {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  additions: number;
  deletions: number;
}

export interface CommitDetail {
  id: string;
  message: string;
  author: string;
  email: string;
  authorTime: number;
  committer: string;
  commitTime: number;
  parents: string[];
  files: FileChange[];
}

export type EntryStatus = "added" | "deleted" | "modified" | "renamed" | "typechange" | "untracked" | "conflicted";

export interface StatusEntry {
  path: string;
  oldPath: string | null;
  status: EntryStatus;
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

export type DiffSource = "unstaged" | "staged" | "commit";

export interface DiffLine {
  /** Conflict views also use "<" (ours), ">" (theirs), "|" (base) and "=" (marker lines). */
  kind: "+" | "-" | " " | "\\" | "<" | ">" | "|" | "=";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  conflict: boolean;
  oldPath: string | null;
  binary: boolean;
  tooLarge: boolean;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

export interface StashEntry {
  index: number;
  message: string;
  id: string;
}

export interface CommitBrief {
  id: string;
  shortId: string;
  summary: string;
  author: string;
  email: string;
  time: number;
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

export interface Identity {
  name: string | null;
  email: string | null;
  /** Set in this repository's own config rather than the global one. */
  local: boolean;
}

export type HunkAction = "stage" | "unstage" | "discard";
export type PullMode = "ff" | "merge" | "rebase";
export type ResetMode = "soft" | "mixed" | "hard";

const call = <T = void>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);

export const api = {
  repoInfo: (path: string) => call<RepoInfo>("repo_info", { path }),
  commitLog: (path: string, limit?: number) => call<CommitLog>("commit_log", { path, limit }),
  commitDetail: (path: string, id: string) => call<CommitDetail>("commit_detail", { path, id }),
  initialPath: () => call<string | null>("initial_path"),

  workingStatus: (path: string) => call<WorkingStatus>("working_status", { path }),
  fileDiff: (path: string, source: DiffSource, file: string, commit?: string) =>
    call<FileDiff>("file_diff", { path, source, file, commit }),
  stashList: (path: string) => call<StashEntry[]>("stash_list", { path }),
  headMessage: (path: string) => call<string>("head_message", { path }),

  stage: (path: string, files: string[]) => call("stage", { path, files }),
  stageAll: (path: string) => call("stage_all", { path }),
  unstage: (path: string, files: string[]) => call("unstage", { path, files }),
  unstageAll: (path: string) => call("unstage_all", { path }),
  discard: (path: string, files: string[]) => call("discard", { path, files }),
  applyHunk: (path: string, file: string, hunk: number, action: HunkAction) =>
    call("apply_hunk", { path, file, hunk, action }),
  commit: (path: string, message: string, amend: boolean) => call<string>("commit", { path, message, amend }),

  checkout: (path: string, branch: string, remote: boolean) => call("checkout", { path, branch, remote }),
  checkoutCommit: (path: string, sha: string) => call("checkout_commit", { path, sha }),
  createBranch: (path: string, name: string, start: string | null, switchTo: boolean) =>
    call("create_branch", { path, name, start, switch: switchTo }),
  deleteBranch: (path: string, name: string, force: boolean) => call("delete_branch", { path, name, force }),
  deleteRemoteBranch: (path: string, name: string) => call("delete_remote_branch", { path, name }),
  renameBranch: (path: string, old: string, name: string) => call("rename_branch", { path, old, new: name }),
  merge: (path: string, target: string, noFf: boolean) => call<string>("merge", { path, target, noFf }),
  rebase: (path: string, onto: string) => call<string>("rebase", { path, onto }),
  cherryPick: (path: string, sha: string) => call<string>("cherry_pick", { path, sha }),
  revert: (path: string, sha: string) => call<string>("revert", { path, sha }),
  reset: (path: string, sha: string, mode: ResetMode) => call("reset", { path, sha, mode }),
  sequence: (path: string, action: "continue" | "abort" | "skip") => call<string>("sequence", { path, action }),
  resolve: (path: string, file: string, side: "ours" | "theirs") => call("resolve", { path, file, side }),

  createTag: (path: string, name: string, sha: string, message: string | null) =>
    call("create_tag", { path, name, sha, message }),
  deleteTag: (path: string, name: string) => call("delete_tag", { path, name }),
  pushTag: (path: string, remote: string, name: string) => call<string>("push_tag", { path, remote, name }),

  fetch: (path: string) => call<string>("fetch", { path }),
  pull: (path: string, mode: PullMode) => call<string>("pull", { path, mode }),
  push: (path: string, force: boolean) => call<string>("push", { path, force }),
  addRemote: (path: string, name: string, url: string) => call("add_remote", { path, name, url }),
  removeRemote: (path: string, name: string) => call("remove_remote", { path, name }),

  stashSave: (path: string, message: string | null, includeUntracked: boolean) =>
    call("stash_save", { path, message, includeUntracked }),
  stashAction: (path: string, action: "apply" | "pop" | "drop", index: number) =>
    call<string>("stash_action", { path, action, index }),

  fileHistory: (path: string, file: string, limit?: number) => call<CommitBrief[]>("file_history", { path, file, limit }),
  blame: (path: string, file: string) => call<BlameHunk[]>("blame", { path, file }),
  rebaseCommits: (path: string, base: string) => call<CommitBrief[]>("rebase_commits", { path, base }),
  interactiveRebase: (path: string, base: string, steps: RebaseStep[]) =>
    call<string>("interactive_rebase", { path, base, steps }),
  identity: (path: string) => call<Identity>("identity", { path }),
  setIdentity: (path: string, name: string, email: string, global: boolean) =>
    call("set_identity", { path, name, email, global }),

  cloneRepo: (url: string, dest: string) => call<string>("clone_repo", { url, dest }),
  initRepo: (path: string) => call("init_repo", { path }),
};

const rtf = new Intl.RelativeTimeFormat("es", { numeric: "auto" });
const dateFmt = new Intl.DateTimeFormat("es", { dateStyle: "medium", timeStyle: "short" });

export function relativeTime(seconds: number): string {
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
    if (abs >= size) return rtf.format(Math.round(diff / size), unit);
  }
  return "ahora";
}

export function fullDate(seconds: number): string {
  return dateFmt.format(new Date(seconds * 1000));
}

/** The web page of a commit on GitHub, GitLab, Bitbucket or Codeberg, from a remote URL. */
export function commitWebUrl(remoteUrl: string, sha: string): string | null {
  const m =
    remoteUrl.match(/^(?:https?:\/\/)(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/) ??
    remoteUrl.match(/^(?:ssh:\/\/)?[^@]+@([^:/]+)[:/](?:\d+\/)?(.+?)(?:\.git)?\/?$/);
  if (!m) return null;
  const [, host, repo] = m;
  if (host.includes("bitbucket")) return `https://${host}/${repo}/commits/${sha}`;
  if (host.includes("gitlab")) return `https://${host}/${repo}/-/commit/${sha}`;
  return `https://${host}/${repo}/commit/${sha}`;
}
