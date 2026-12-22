// Updates of the app itself: look for a new version, download it and restart into it.
// While the app looks by itself it downloads what it finds too, so that only the restart
// is left. Nothing restarts without the user asking for it.

import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, Update } from "@tauri-apps/plugin-updater";
import { useSyncExternalStore } from "react";
import { holdCommands, whenIdle } from "./api";

export type UpdateState =
  | { step: "none" }
  | { step: "available"; version: string }
  /** `percent` is null while the size is unknown. */
  | { step: "downloading"; version: string; percent: number | null }
  /** Downloaded: restarting installs it. */
  | { step: "ready"; version: string }
  | { step: "installing"; version: string };

/** How long a version can be out before an app that stays open offers it. */
const EVERY = 60 * 60 * 1000;
const RELEASES = "https://github.com/DanoGlez-Studio/GitOpen/releases";

let state: UpdateState = { step: "none" };
let update: Update | null = null;
let lastCheck = 0;
let checking: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

function set(next: UpdateState) {
  state = next;
  listeners.forEach((l) => l());
}

export function useUpdate(): UpdateState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** Look for a new version. True if there is one; fails without a connection. */
export function checkForUpdate(): Promise<boolean> {
  // One already being downloaded or waiting for the restart stays.
  if (state.step !== "none" && state.step !== "available") return Promise.resolve(true);
  checking ??= check({ timeout: 20_000 })
    .then((found) => {
      lastCheck = Date.now();
      // The one found before may be downloading by now: it must not be replaced.
      if (state.step !== "none" && state.step !== "available") {
        found?.close().catch(() => {});
        return true;
      }
      update?.close().catch(() => {});
      update = found;
      set(found ? { step: "available", version: found.version } : { step: "none" });
      return found !== null;
    })
    .finally(() => {
      checking = null;
    });
  return checking;
}

export const dueForCheck = (last: number, now: number) => now - last >= EVERY;

/**
 * Download the version that was found, if it isn't already, and say nothing if it can't
 * be: it stays on offer, to be asked for by hand, which does say what went wrong.
 */
export const downloadQuietly = (): Promise<void> => downloadUpdate().catch(() => {});

/**
 * Check now and every hour, while `wanted`: when the hour is up, or as soon as the
 * window is looked at again after it. A version that is found is downloaded at once.
 * Without a connection it says nothing and tries again an hour later.
 */
export function watchForUpdates(wanted: () => boolean): () => void {
  let tried = 0;
  const look = () => {
    const now = Date.now();
    if (!wanted() || !dueForCheck(Math.max(lastCheck, tried), now)) return;
    tried = now;
    // Turned off while it was looking: it is offered, and no more.
    checkForUpdate().then((found) => (found && wanted() ? downloadQuietly() : undefined), () => {});
  };
  look();
  // A timer of the whole hour would not count the time the computer sleeps.
  const timer = setInterval(look, 5 * 60 * 1000);
  // Coming back to the app is when a new version is wanted, not some minutes later.
  window.addEventListener("focus", look);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", look);
  };
}

export function percentOf(done: number, total: number | undefined): number | null {
  return total ? Math.min(100, Math.floor((done / total) * 100)) : null;
}

export async function downloadUpdate(): Promise<void> {
  if (!update || state.step !== "available") return;
  const { version } = update;
  set({ step: "downloading", version, percent: null });
  let total: number | undefined;
  let done = 0;
  try {
    await update.download((e) => {
      if (e.event === "Started") total = e.data.contentLength;
      if (e.event !== "Progress") return;
      done += e.data.chunkLength;
      const percent = percentOf(done, total);
      if (state.step === "downloading" && state.percent !== percent) set({ step: "downloading", version, percent });
    });
    set({ step: "ready", version });
  } catch (e) {
    set({ step: "available", version });
    throw e;
  }
}

/** Install the downloaded version and restart, once no Git operation is running. */
export async function restartIntoUpdate(): Promise<void> {
  if (!update || state.step !== "ready") return;
  const { version } = update;
  set({ step: "installing", version });
  let release = () => {};
  try {
    await whenIdle();
    release = holdCommands();
    await update.install();
    await relaunch();
  } catch (e) {
    release();
    set({ step: "ready", version });
    throw e;
  }
}

export const currentVersion = getVersion;
export const openReleaseNotes = (version: string) => openUrl(`${RELEASES}/tag/v${version}`);
export const openDownloads = () => openUrl(`${RELEASES}/latest`);
