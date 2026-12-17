// The text being resolved, in CodeMirror: which stretch of it belongs to each
// conflict, and whether it is settled. The stretches move along with the edits.

import { invertedEffects } from "@codemirror/commands";
import { EditorState, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import type { ConflictSegment } from "../api";

export type Choice = "ours" | "theirs" | "oursTheirs" | "theirsOurs";
/** How a conflict was settled; "edited" by hand, null if it isn't yet. */
export type Settled = Choice | "edited" | null;

export interface Region {
  from: number;
  to: number;
  settled: Settled;
}

export interface Versions {
  base: string[];
  ours: string[];
  theirs: string[];
}

/** Whole lines: each one brings its line break, so a stretch never joins its neighbours. */
export const asText = (lines: string[]) => lines.map((l) => `${l}\n`).join("");

export function linesFor(v: Versions, choice: Choice): string[] {
  switch (choice) {
    case "ours":
      return v.ours;
    case "theirs":
      return v.theirs;
    case "oursTheirs":
      return [...v.ours, ...v.theirs];
    case "theirsOurs":
      return [...v.theirs, ...v.ours];
  }
}

/** The text to start from: what git could join, and nothing yet where there is a conflict. */
export function startingText(segments: ConflictSegment[]): { text: string; regions: Region[]; versions: Versions[] } {
  let text = "";
  const regions: Region[] = [];
  const versions: Versions[] = [];
  for (const s of segments) {
    if (s.type === "clean") text += asText(s.lines);
    else {
      regions.push({ from: text.length, to: text.length, settled: null });
      versions.push(s);
    }
  }
  return { text, regions, versions };
}

const settle = StateEffect.define<{ index: number; from: number; to: number; settled: Settled }>();

/** Undoing brings back the stretches as they were, unsettled ones included. */
const restore = StateEffect.define<Region[]>();

export const regionsField = StateField.define<Region[]>({
  create: () => [],
  update(regions, tr) {
    let next = regions;
    if (tr.docChanged) {
      // Typing at either end of a stretch is part of it: an empty one is filled that way.
      next = next.map((r) => {
        let touched = false;
        tr.changes.iterChangedRanges((from, to) => {
          touched ||= from <= r.to && to >= r.from;
        });
        return { from: tr.changes.mapPos(r.from, -1), to: tr.changes.mapPos(r.to, 1), settled: touched ? "edited" : r.settled };
      });
    }
    for (const e of tr.effects) if (e.is(settle)) next = next.map((r, i) => (i === e.value.index ? { from: e.value.from, to: e.value.to, settled: e.value.settled } : r));
    for (const e of tr.effects) if (e.is(restore)) next = e.value;
    return next;
  },
  provide: (field) =>
    invertedEffects.of((tr) => (tr.startState.field(field) === tr.state.field(field) ? [] : [restore.of(tr.startState.field(field))])),
});

/**
 * What is typed where there was nothing gets a line of its own. Otherwise it would
 * join the line below, which is not part of the conflict.
 */
export const ownLine = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent("input") || tr.isUserEvent("input.choose")) return tr;
  const before = tr.startState.field(regionsField);
  if (before.every((r) => r.from !== r.to)) return tr;
  const after = tr.state.field(regionsField);
  const breaks = after.filter((r, i) => before[i].from === before[i].to && r.from < r.to && r.to < tr.newDoc.length && tr.newDoc.sliceString(r.to - 1, r.to) !== "\n");
  return breaks.length ? [tr, { changes: breaks.map((r) => ({ from: r.to, insert: "\n" })), sequential: true }] : tr;
});

/** Put one version of a conflict in its place, instead of whatever was there. */
export function choose(state: EditorState, index: number, versions: Versions, choice: Choice): Transaction {
  const { from, to } = state.field(regionsField)[index];
  const insert = Text.of(asText(linesFor(versions, choice)).split("\n"));
  return state.update({
    changes: { from, to, insert },
    effects: settle.of({ index, from, to: from + insert.length, settled: choice }),
    selection: { anchor: from },
    scrollIntoView: true,
    userEvent: "input.choose",
  });
}

/** Leave a conflict as it is now: with nothing, or with what was typed. */
export function accept(state: EditorState, index: number): Transaction {
  const { from, to } = state.field(regionsField)[index];
  return state.update({ effects: settle.of({ index, from, to, settled: "edited" }) });
}

export const unsettled = (regions: Region[]) => regions.filter((r) => r.settled === null).length;

/** The unsettled conflict after (1) or before (-1) another, going round at the ends. */
export function nextUnsettled(regions: Region[], from: number, step: 1 | -1): number | null {
  for (let n = 1; n <= regions.length; n++) {
    const i = (from + step * n + regions.length * 2) % regions.length;
    if (regions[i].settled === null) return i;
  }
  return null;
}

/** Git's marks still in a text that the user had begun to resolve by hand. */
export const marksLeft = (text: string) => text.split("\n").filter((l) => /^<{7}( |$)/.test(l)).length;

/** What is written to disk. The editor always ends in a line break; the file may not. */
export const finalText = (text: string, finalNewline: boolean) => (!finalNewline ? text.replace(/\n$/, "") : text && !text.endsWith("\n") ? `${text}\n` : text);
