import { history, redo, undo } from "@codemirror/commands";
import { EditorState, Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import type { ConflictSegment } from "../api";
import { accept, choose, finalText, marksLeft, nextUnsettled, ownLine, regionsField, startingText, unsettled } from "./regions";

const segments: ConflictSegment[] = [
  { type: "clean", lines: ["one"] },
  { type: "conflict", base: ["b"], ours: ["o1", "o2"], theirs: ["t"] },
  { type: "clean", lines: ["two"] },
  { type: "conflict", base: [], ours: [], theirs: ["new"] },
];

function editor() {
  const { text, regions, versions } = startingText(segments);
  let state = EditorState.create({ doc: text, extensions: [regionsField.init(() => regions), ownLine, history()] });
  const dispatch = (tr: Transaction) => void (state = tr.state);
  return {
    get state() {
      return state;
    },
    text: () => state.doc.toString(),
    regions: () => state.field(regionsField),
    inside: () => state.field(regionsField).map((r) => state.sliceDoc(r.from, r.to)),
    pick: (i: number, c: Parameters<typeof choose>[3]) => dispatch(choose(state, i, versions[i], c)),
    accept: (i: number) => dispatch(accept(state, i)),
    type: (from: number, to: number, insert: string) => dispatch(state.update({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: "input.type" })),
    run: (command: typeof undo) => command({ state, dispatch }),
  };
}

describe("resolving", () => {
  it("starts with what git could join", () => {
    const e = editor();
    expect(e.text()).toBe("one\ntwo\n");
    expect(unsettled(e.regions())).toBe(2);
  });

  it("puts each version in its place, whole, and changes its mind", () => {
    const e = editor();
    e.pick(0, "oursTheirs");
    expect(e.text()).toBe("one\no1\no2\nt\ntwo\n");
    e.pick(1, "theirs");
    e.pick(0, "theirs");
    expect(e.text()).toBe("one\nt\ntwo\nnew\n");
    expect(e.inside()).toEqual(["t\n", "new\n"]);
    expect(e.regions().map((r) => r.settled)).toEqual(["theirs", "theirs"]);
    e.pick(1, "ours"); // that side has nothing here
    expect(e.text()).toBe("one\nt\ntwo\n");
    expect(unsettled(e.regions())).toBe(0);
  });

  it("follows the conflicts while other lines are edited", () => {
    const e = editor();
    e.pick(0, "ours");
    e.type(0, 3, "a longer first line");
    expect(e.inside()).toEqual(["o1\no2\n", ""]);
    expect(e.regions()[0].settled).toBe("ours");
  });

  it("counts writing inside as settled by hand, and an empty one when accepted", () => {
    const e = editor();
    e.type(4, 4, "mine\n");
    expect(e.inside()[0]).toBe("mine\n");
    expect(e.regions().map((r) => r.settled)).toEqual(["edited", null]);
    e.accept(1);
    expect(unsettled(e.regions())).toBe(0);
  });

  it("gives what is typed a line of its own", () => {
    const e = editor();
    e.type(4, 4, "m");
    expect(e.text()).toBe("one\nm\ntwo\n");
    expect(e.state.selection.main.head).toBe(5);
    e.type(5, 5, "ine");
    expect([e.text(), e.inside()[0]]).toEqual(["one\nmine\ntwo\n", "mine\n"]);
    e.run(undo);
    expect(e.text()).toBe("one\ntwo\n");
    expect(e.regions()[0].settled).toBeNull();
  });

  it("keeps the stretches right after undo and redo", () => {
    const e = editor();
    e.pick(0, "ours");
    e.pick(0, "theirs");
    e.run(undo);
    expect(e.text()).toBe("one\no1\no2\ntwo\n");
    expect(e.inside()[0]).toBe("o1\no2\n");
    e.run(redo);
    expect(e.inside()[0]).toBe("t\n");
    e.run(undo);
    e.run(undo);
    expect(e.text()).toBe("one\ntwo\n");
    expect(e.regions().map((r) => r.settled)).toEqual([null, null]);
    e.pick(0, "ours");
    expect(e.text()).toBe("one\no1\no2\ntwo\n");
  });
});

it("goes to the next one left, round the ends", () => {
  const r = (...settled: ("ours" | null)[]) => settled.map((s) => ({ from: 0, to: 0, settled: s }));
  expect(nextUnsettled(r(null, "ours", null), 0, 1)).toBe(2);
  expect(nextUnsettled(r(null, "ours", null), 0, -1)).toBe(2);
  expect(nextUnsettled(r("ours", null), 1, 1)).toBe(1);
  expect(nextUnsettled(r("ours"), 0, 1)).toBeNull();
  expect(nextUnsettled([], 0, 1)).toBeNull();
});

it("knows about marks and the end of the file", () => {
  expect(marksLeft("a\n<<<<<<< HEAD\nb\n=======\n>>>>>>> x\n<<<<<<<<\n")).toBe(1);
  expect([finalText("a\n\n", false), finalText("a\n", true), finalText("a", true), finalText("", true), finalText("", false)]).toEqual(["a\n", "a\n", "a\n", "", ""]);
});
