// The shortcut of each action: the one it comes with, or the one the user has chosen.

import { useSyncExternalStore } from "react";
import { isMac, normalize, show } from "./keys";
import { ActionId, ACTIONS, IDS } from "./list";

const KEY = "gitopen.shortcuts";

/** What the user has changed. Null leaves an action without a shortcut. */
export type Custom = Partial<Record<ActionId, string | null>>;

/** Whatever was kept, without what isn't an action or a combination. */
export function parseCustom(raw: string | null): Custom {
  try {
    const saved: unknown = JSON.parse(raw ?? "{}");
    if (typeof saved !== "object" || saved === null) return {};
    return Object.fromEntries(Object.entries(saved).filter(([id, keys]) => id in ACTIONS && (keys === null || (typeof keys === "string" && /[^+]$/.test(keys))))) as Custom;
  } catch {
    return {};
  }
}

let custom: Custom = typeof window === "undefined" ? {} : parseCustom(localStorage.getItem(KEY));
const listeners = new Set<() => void>();

export const customShortcuts = () => custom;

export function setShortcuts(next: Custom) {
  custom = next;
  if (typeof window !== "undefined") localStorage.setItem(KEY, JSON.stringify(next));
  listeners.forEach((l) => l());
}

export const onShortcuts = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useShortcuts = () => useSyncExternalStore(onShortcuts, customShortcuts);

export function keysOf(id: ActionId, changed: Custom = custom, mac = isMac): string | null {
  const keys = changed[id] === undefined ? (ACTIONS[id] as { keys?: string }).keys : changed[id];
  return keys ? normalize(keys, mac) : null;
}

/** Its shortcut as this system writes it. */
export const keysText = (id: ActionId) => {
  const keys = keysOf(id);
  return keys && show(keys);
};

/** The actions a combination belongs to. More than one is a mistake, and the one the user chose goes first. */
export function actionsFor(combo: string, changed: Custom = custom, mac = isMac): ActionId[] {
  const all = IDS.filter((id) => keysOf(id, changed, mac) === normalize(combo, mac));
  return all.sort((a, b) => Number(b in changed) - Number(a in changed));
}

/** Give an action a combination. Those in `from` lose it. One that it already had isn't kept as a change. */
export function assign(changed: Custom, id: ActionId, combo: string | null, from: ActionId[] = [], mac = isMac): Custom {
  const next: Custom = { ...changed, ...Object.fromEntries(from.map((other) => [other, null])) };
  const own = keysOf(id, {}, mac);
  if (own === (combo && normalize(combo, mac))) delete next[id];
  else next[id] = combo && normalize(combo, mac);
  return next;
}
