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

export const api = {
  repoInfo: (path: string) => invoke<RepoInfo>("repo_info", { path }),
  commitLog: (path: string, limit?: number) => invoke<CommitLog>("commit_log", { path, limit }),
  commitDetail: (path: string, id: string) => invoke<CommitDetail>("commit_detail", { path, id }),
  initialPath: () => invoke<string | null>("initial_path"),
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
