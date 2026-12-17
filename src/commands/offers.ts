// What the repository on screen has for the palette, and what is done with each thing.

import { useLayoutEffect, useSyncExternalStore } from "react";
import type { BranchInfo, PullRequest, Worktree } from "../api";
import type { ChangedFile, Offer } from "./find";

export interface Choices {
  /** Switch to a branch, or take the user to where it is in use. */
  switchTo: (b: BranchInfo, remote: boolean) => void;
  /** Go to a commit, or to "tag:name", in the graph. */
  show: (target: string) => void;
  openFile: (f: ChangedFile) => void;
  openTree: (w: Worktree) => void;
  openPull: (p: PullRequest) => void;
}

let offer: Offer | null = null;
let choices: Choices | null = null;
const listeners = new Set<() => void>();

function set(next: Offer | null) {
  const same = offer && next && (Object.keys(next) as (keyof Offer)[]).every((k) => offer![k] === next[k]);
  if (same || offer === next) return;
  offer = next;
  listeners.forEach((l) => l());
}

export function useOffering(next: Offer | null, does: Choices) {
  useLayoutEffect(() => {
    choices = does;
    set(next);
  });
  useLayoutEffect(
    () => () => {
      choices = null;
      set(null);
    },
    [],
  );
}

export const currentChoices = () => choices;

export const useOffer = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => offer,
  );
