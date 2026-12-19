// Worktrees: what to call them, and reading them.

import { listed } from "./i18n";
import { useEffect, useRef, useState } from "react";
import { api, BranchInfo, RepoInfo, Worktree } from "./api";

/** The last part of a path, and the rest. Also with the "\" of Windows. */
export function splitPath(path: string): [parent: string, name: string] {
  const clean = path.replace(/[\\/]+$/, "");
  const i = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  // The root keeps its slash: "/app" is in "/", and "C:\app" in "C:\".
  const parent = i === 0 || /^[A-Za-z]:$/.test(clean.slice(0, i)) ? clean.slice(0, i + 1) : clean.slice(0, Math.max(i, 0));
  return [parent, clean.slice(i + 1)];
}

export function joinPath(parent: string, name: string): string {
  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  return /[\\/]$/.test(parent) ? parent + name : parent + sep + name;
}

/**
 * A folder for a branch, "app-feat-login", that Windows, macOS and Linux all take.
 * `taken` are the paths that can't be.
 */
export function proposeFolder(repo: string, branch: string, parent: string, taken: string[]): string {
  const safe = [...`${repo}-${branch}`]
    .map((c) => (c <= " " || '<>:"/\\|?*\x7f'.includes(c) ? "-" : c))
    .slice(0, 100)
    .join("")
    .replace(/-{2,}/g, "-")
    // Windows drops the dots and spaces at the end.
    .replace(/[-. ]+$/, "")
    .replace(/^-+/, "");
  // Neither Windows nor most Macs tell capitals apart.
  const used = new Set(taken.map((p) => p.replace(/\\/g, "/").toLowerCase()));
  const free = (name: string) => !used.has(joinPath(parent, name).replace(/\\/g, "/").toLowerCase());
  let name = safe;
  for (let n = 2; !free(name); n++) name = `${safe}-${n}`;
  return name;
}

/** Whether it is a name for a folder, and not a path. */
export const isFolderName = (name: string) => !/[\\/]/.test(name) && name !== "." && name !== "..";

/** The worktree where each branch is in use, other than the current one. */
export const usedElsewhere = (trees: Worktree[]): Map<string, Worktree> =>
  new Map(trees.flatMap((t) => (t.branch && !t.current && !t.bare ? [[t.branch, t] as const] : [])));

/** The branches a new worktree can be on: free ones, and remote ones without a local one. */
export function freeBranches(info: RepoInfo, trees: Worktree[]): { local: BranchInfo[]; remote: BranchInfo[] } {
  const used = new Set(trees.flatMap((t) => (t.branch && !t.bare ? [t.branch] : [])));
  const names = new Set(info.localBranches.map((b) => b.name));
  return {
    local: info.localBranches.filter((b) => !b.isHead && !used.has(b.name)),
    remote: info.remoteBranches.filter((b) => !names.has(localName(b.name))),
  };
}

/** "feat/x" for "origin/feat/x". */
export const localName = (remote: string) => remote.split("/").slice(1).join("/");

/** The first few of a list, for a sentence: "a, b", and how many are left out of the `total`. */
export const firstFew = (names: string[], max = 4, total = names.length): { names: string; rest: number } =>
  total <= max + 1 ? { names: listed(names), rest: 0 } : { names: listed(names.slice(0, max)), rest: total - max };

// --- Tabs --------------------------------------------------------------------

/** An open or recent repository, with what is needed to tell worktrees apart. */
export interface RepoTab {
  path: string;
  name: string;
  /** Graph lane of the branch it was on, for its color. */
  lane?: number;
  id?: string;
  common?: string;
  worktreeOf?: string | null;
  /** Its branch, or its commit if HEAD is detached. */
  branch?: string;
}

export const sameRepo = (a: { path: string; id?: string }, b: { path: string; id?: string }) => a.path === b.path || (!!a.id && a.id === b.id);

/**
 * The tabs once the one at `opened` has been read, and turned out to be `read`. It may be
 * a subfolder, or a worktree that had a tab with the path it was at before: the same
 * repository never gets two tabs, and the path that has just worked is the good one.
 */
export function settleTabs(tabs: RepoTab[], opened: string, read: RepoTab): RepoTab[] {
  const isIt = (x: RepoTab) => x.path === opened || sameRepo(x, read);
  const found = tabs.filter(isIt);
  // Closed while it was being read.
  if (!found.some((x) => x.path === opened)) return tabs;
  const tab: RepoTab = { branch: found.find((x) => x.branch)?.branch, ...read };
  const keys = ["path", "name", "lane", "id", "common", "worktreeOf", "branch"] as const;
  if (found.length === 1 && keys.every((k) => found[0][k] === tab[k])) return tabs;
  return tabs.flatMap((x) => (x === found[0] ? [tab] : isIt(x) ? [] : [x]));
}

/** What to call a repository in a list: worktrees go by the repository and their branch. */
export function tabLabel(tab: RepoTab, all: RepoTab[]): { name: string; branch?: string } {
  const shared = !!tab.worktreeOf || (!!tab.common && all.some((x) => !sameRepo(x, tab) && x.common === tab.common));
  return shared && tab.branch ? { name: tab.worktreeOf ?? tab.name, branch: tab.branch } : { name: tab.name };
}

/** The tabs with the branches that a list of worktrees says. The same ones if nothing changes. */
export function withBranches(tabs: RepoTab[], trees: Worktree[]): RepoTab[] {
  const now = new Map(trees.map((t) => [t.id, t.branch ?? t.head?.slice(0, 7)]));
  const stale = (x: RepoTab) => !!x.id && now.has(x.id) && now.get(x.id) !== x.branch;
  return tabs.some(stale) ? tabs.map((x) => (stale(x) ? { ...x, branch: now.get(x.id!) } : x)) : tabs;
}

// --- Reading -----------------------------------------------------------------

let last: Promise<unknown> = Promise.resolve();

/** One after another, and only the ones that somebody still wants when their turn comes; null if not. */
export function inTurn<T>(wanted: () => boolean, read: () => Promise<T>): Promise<T | null> {
  const mine = last.then(() => (wanted() ? read() : null));
  last = mine.catch(() => {});
  return mine;
}

/**
 * The worktrees of a repository. Looking for changes in all the other folders may take
 * long, so they are read apart from the rest of the view, one list at a time, and only
 * when a branch or a worktree has moved (`refs`) and on coming back to the window: a
 * file saved in this one says nothing about the others.
 */
export function useWorktrees(path: string, refs: string | null, onRead: (trees: Worktree[]) => void): Worktree[] {
  const [trees, setTrees] = useState<Worktree[]>([]);
  const [visits, setVisits] = useState(0);
  const read = useRef(onRead);
  read.current = onRead;
  useEffect(() => {
    const onFocus = () => setVisits((n) => n + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    if (refs === null) return;
    let latest = true;
    inTurn(() => latest, () => api.worktrees(path)).then(
      (all) => {
        if (!latest || !all) return;
        setTrees(all);
        read.current(all);
      },
      () => {}, // The view shows what is wrong with the repository.
    );
    return () => {
      latest = false;
    };
  }, [path, refs, visits]);
  return trees;
}
