// The operations that wait for a remote: how far along they are, and how to stop them.
// Kept outside the views: one goes on when its tab is left, and is still there on return.

import { useSyncExternalStore } from "react";
import { api, Progress, Task } from "./api";
import { CommandError } from "./errors";
import { Key, t } from "./i18n";

export interface Operation {
  id: string;
  label: string;
  /** Null until git says something; some commands never do. */
  progress: Progress | null;
  cancelling: boolean;
}

/** What the user started, by repository (or `CLONE`): one at a time in each. */
const running = new Map<string, Operation>();
/** The automatic fetches, also by repository. */
const background = new Map<string, { id: string; ended: Promise<unknown> }>();
/** Those that have reached the Rust side, where they can be cancelled. */
const started = new Set<string>();
const listeners = new Set<() => void>();

export const CLONE = "clone";

const newId = () => crypto.randomUUID();

function set(place: string, operation: Operation | null) {
  if (operation) running.set(place, operation);
  else running.delete(place);
  listeners.forEach((l) => l());
}

function change(place: string, id: string, changes: Partial<Operation>) {
  const operation = running.get(place);
  if (operation?.id === id) set(place, { ...operation, ...changes });
}

export function useOperation(place: string): Operation | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => running.get(place) ?? null,
  );
}

/** Run something the user asked for, showing its progress. An automatic fetch makes way for it. */
export async function follow<T>(place: string, label: string, work: (task: Task) => Promise<T>): Promise<T> {
  const id = newId();
  set(place, { id, label, progress: null, cancelling: false });
  try {
    await makeWay(place);
    if (running.get(place)?.cancelling) throw new CommandError("cancelled");
    started.add(id);
    return await work({ id, onProgress: (progress) => change(place, id, { progress }) });
  } finally {
    started.delete(id);
    if (running.get(place)?.id === id) set(place, null);
  }
}

export async function cancelOperation(place: string): Promise<void> {
  const operation = running.get(place);
  if (!operation || operation.cancelling) return;
  change(place, operation.id, { cancelling: true });
  // False if it is past the point where it can stop. Then it just goes on.
  if (started.has(operation.id) && !(await api.cancel(operation.id).catch(() => false))) change(place, operation.id, { cancelling: false });
}

/** Run something nobody asked for, without showing it. */
export function inBackground<T>(place: string, work: (task: Task) => Promise<T>): Promise<T> {
  const id = newId();
  const result = work({ id, onProgress: () => {} });
  const forget = () => void (background.get(place)?.id === id && background.delete(place));
  background.set(place, { id, ended: result.then(forget, forget) });
  return result;
}

export const isInBackground = (place: string) => background.has(place);

async function makeWay(place: string) {
  for (let other = background.get(place); other; other = background.get(place)) {
    await api.cancel(other.id).catch(() => {});
    // Again if it was so recent that there was nothing to cancel yet.
    await Promise.race([other.ended, new Promise((resolve) => setTimeout(resolve, 250))]);
  }
}

export const isCancelled = (e: unknown) => e instanceof CommandError && e.code === "cancelled";

/** Git's name for each phase. */
const PHASES: Record<string, Key> = {
  "Enumerating objects": "sync.enumerating",
  "Counting objects": "sync.counting",
  "Compressing objects": "sync.compressing",
  "Receiving objects": "sync.receiving",
  "Resolving deltas": "sync.resolving",
  "Unpacking objects": "sync.unpacking",
  "Writing objects": "sync.writing",
  "Checking connectivity": "sync.checking",
  "Checking objects": "sync.checking",
  "Updating files": "sync.updating",
  "Checking out files": "sync.updating",
  "Filtering content": "sync.filtering",
  "Downloading LFS objects": "sync.lfsDownloading",
  "Uploading LFS objects": "sync.lfsUploading",
};

/** "Receiving objects: 45%", with git's own name for a phase this doesn't know. Null with nothing to say. */
export function progressText(p: Progress | null): string | null {
  if (!p?.phase) return null;
  const phase = PHASES[p.phase] ? t(PHASES[p.phase]) : p.phase;
  return p.percent === null ? t("sync.count", { phase, n: p.count }) : t("sync.percent", { phase, percent: p.percent });
}
