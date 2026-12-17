// What has been chosen in the palette, to show first what is used most. It stays on this computer.

import type { Kind } from "./find";

const KEY = "gitopen.paletteUsed";
const KEPT = 200;
const DAY = 86_400_000;

export interface Used {
  kind: Kind;
  id: string;
  /** The git folder it belongs to; null if it is the same everywhere. */
  repo: string | null;
  times: number;
  at: number;
}

export function readUsed(): Used[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((u) => u && typeof u.id === "string" && typeof u.times === "number" && typeof u.at === "number") : [];
  } catch {
    return [];
  }
}

/** One more time for something. The ones left alone for longest are forgotten. */
export function use(all: Used[], { kind, id, repo }: Pick<Used, "kind" | "id" | "repo">, now: number): Used[] {
  const is = (u: Used) => u.kind === kind && u.id === id && u.repo === repo;
  return [{ kind, id, repo, times: (all.find(is)?.times ?? 0) + 1, at: now }, ...all.filter((u) => !is(u))].slice(0, KEPT);
}

export const saveUsed = (all: Used[]) => localStorage.setItem(KEY, JSON.stringify(all));

/** How much something counts for having been used: often, and not long ago. */
export function weight({ times, at }: Used, now: number): number {
  const days = Math.max(0, now - at) / DAY;
  return Math.min(45, (10 * Math.log2(1 + times)) / (1 + days / 14)) + (days < 1 ? 5 : 0);
}
