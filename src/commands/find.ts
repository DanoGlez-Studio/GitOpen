// What the palette can find, and in which order.

import type { BranchInfo, PullRequest, RepoInfo, WorkingStatus, Worktree } from "../api";
import type { History } from "../history";
import { RepoTab, splitPath, tabLabel } from "../worktrees";
import { ActionId, ACTIONS, Group } from "./list";
import { fold, score, words } from "./fuzzy";
import type { Action } from "./registry";
import { Used, weight } from "./used";

export type Kind = "action" | "branch" | "remote" | "tag" | "commit" | "file" | "repo" | "worktree" | "pull";

/** Something to choose. There can be a hundred thousand, so each one has only what finding it takes. */
export interface Entry {
  kind: Kind;
  /** The same each time, to remember how much it is used. */
  id: string;
  text: string;
  /** Next to its text, and also searched, with less weight. */
  detail: string;
  folded: string;
  /** The action, branch, commit… it stands for. */
  of: unknown;
}

/** What a repository has to offer. */
export interface Offer {
  info: RepoInfo;
  log: History | null;
  status: WorkingStatus | null;
  trees: Worktree[];
  pulls: PullRequest[];
}

const entry = (kind: Kind, id: string, text: string, detail: string, of: unknown): Entry => ({ kind, id, text, detail, folded: fold(text), of });

export interface ChangedFile {
  path: string;
  source: "staged" | "unstaged";
}

export function entriesOf(offer: Offer | null, actions: Action[], recent: RepoTab[], current: string | null): Entry[] {
  const all = actions.filter((a) => a.id !== "palette").map((a) => entry("action", a.id, a.text, "", a));
  for (const r of recent) {
    if (r.path === current) continue;
    const { name, branch } = tabLabel(r, recent);
    all.push(entry("repo", r.path, branch ? `${name} · ${branch}` : name, r.path, r));
  }
  if (!offer) return all;
  const { info, log, status, trees, pulls } = offer;
  const branch = (kind: Kind) => (b: BranchInfo) => void all.push(entry(kind, b.name, b.name, "", b));
  info.localBranches.forEach(branch("branch"));
  if (status) {
    const files = [...status.conflicted, ...status.unstaged].map((e): ChangedFile => ({ path: e.path, source: "unstaged" })).concat(status.staged.map((e) => ({ path: e.path, source: "staged" })));
    for (const f of files) all.push(entry("file", `${f.source} ${f.path}`, f.path, "", f));
  }
  for (const w of trees) if (!w.current && !w.bare && trees.length > 1) all.push(entry("worktree", w.path, splitPath(w.path)[1], w.branch ?? "", w));
  for (const p of pulls) all.push(entry("pull", String(p.number), `#${p.number} ${p.title}`, p.branch, p));
  info.remoteBranches.forEach(branch("remote"));
  for (const tag of info.tags) all.push(entry("tag", tag, tag, "", tag));
  for (const c of log?.commits ?? []) all.push(entry("commit", c.id, c.summary, c.shortId, c));
  return all;
}

const BASE: Record<Kind, number> = { action: 16, branch: 14, file: 10, repo: 8, worktree: 8, pull: 8, remote: 5, tag: 4, commit: 0 };
const FIRST: Partial<Record<Group, number>> = { repo: 3, branch: 2, view: 1 };
export const SHOWN = 60;

export interface Found {
  entry: Entry;
  score: number;
}

/** What is chosen in a list: the thing itself, for the answers to `query`. */
export interface Selection {
  query: string | null;
  key: string | null;
}
export const NOTHING: Selection = { query: null, key: null };
export const keyOf = (e: Entry) => `${e.kind} ${e.id}`;

/** The first answer to each query, until another one is chosen. It stays with it even if the list changes. */
export const hold = (now: Selection, query: string, found: Found[]): Selection =>
  now.query === query && (now.key !== null || found.length === 0) ? now : { query, key: found.length > 0 ? keyOf(found[0].entry) : null };

/** Where it is now; -1 if it is gone, and then nothing is chosen. */
export const placeOf = ({ key }: Selection, found: Found[]) => found.findIndex((f) => keyOf(f.entry) === key);

/** How much each thing has been used here. */
export function weights(used: Used[], repo: string | null, now: number): Map<Kind, Map<string, number>> {
  const all = new Map<Kind, Map<string, number>>();
  for (const u of used) {
    if (u.repo !== null && u.repo !== repo) continue;
    if (!all.has(u.kind)) all.set(u.kind, new Map());
    all.get(u.kind)!.set(u.id, weight(u, now));
  }
  return all;
}

/** The best answers. With nothing typed, the most used and then the actions, with the ones that can't be done at the end. */
export function find(entries: Entry[], query: string, used: Map<Kind, Map<string, number>>): Found[] {
  const typed = words(query);
  const sha = /^[0-9a-f]{4,40}$/.test(typed[0] ?? "") && typed.length === 1 ? typed[0] : null;
  const isOff = (e: Entry) => e.kind === "action" && (e.of as Action).off !== null;
  let found: Found[] = [];
  const keepBest = () => {
    // In their own order if they are worth the same: the newest commit, the next action.
    found.sort((a, b) => b.score - a.score);
    found = found.slice(0, SHOWN);
  };
  for (const e of entries) {
    const uses = used.get(e.kind)?.get(e.id) ?? 0;
    let points: number;
    if (typed.length === 0) {
      if (uses === 0 && e.kind !== "action" && e.kind !== "repo") continue;
      // What is done with the repository, before what is done with the app.
      points = uses > 0 ? 100 + uses : e.kind !== "action" ? 40 : 50 + (FIRST[ACTIONS[e.id as ActionId].group] ?? 0);
    } else {
      // In a whole sentence, letters here and there are found by chance.
      const loose = e.kind !== "commit" && e.kind !== "pull";
      const text = score(typed, e.folded, loose);
      // Of a commit, only its SHA, which is looked up above.
      const detail = e.detail && e.kind !== "commit" ? score(typed, `${e.folded} ${fold(e.detail)}`, false) * 0.8 : 0;
      points = sha && e.kind === "commit" && e.id.startsWith(sha) ? 200 : Math.max(text, detail);
      if (points === 0) continue;
      points += BASE[e.kind] + uses;
    }
    // With nothing typed, at the end, however much it is used.
    if (isOff(e)) points -= typed.length === 0 ? 200 : 30;
    found.push({ entry: e, score: points });
    if (found.length >= 4000) keepBest();
  }
  keepBest();
  return found;
}
