import { describe, expect, it } from "vitest";
import { IDS } from "./list";
import { actionsFor, assign, Custom, keysOf, parseCustom } from "./shortcuts";

describe("repeated shortcuts", () => {
  it.each([true, false])("aren't there to begin with (Mac: %s)", (mac) => {
    for (const id of IDS) {
      const keys = keysOf(id, {}, mac);
      if (keys) expect(actionsFor(keys, {}, mac), keys).toEqual([id]);
    }
  });

  it("are found, with the one the user chose first", () => {
    const custom: Custom = { refresh: "mod+shift+P" };
    expect(actionsFor("mod+shift+P", custom, true)).toEqual(["refresh", "push"]);
    expect(actionsFor("shift+mod+P", custom, true)).toEqual(["refresh", "push"]);
  });

  it("are the same key on Windows and Linux when only a Mac tells them apart", () => {
    const custom: Custom = { refresh: "mod+Tab" };
    expect(actionsFor("mod+Tab", custom, false)).toEqual(["refresh", "nextTab"]);
    expect(actionsFor("mod+Tab", custom, true)).toEqual(["refresh"]);
  });

  it("can be taken from the action that had them", () => {
    const custom = assign({}, "refresh", "mod+shift+P", ["push"], true);
    expect(custom).toEqual({ refresh: "mod+shift+P", push: null });
    expect(actionsFor("mod+shift+P", custom, true)).toEqual(["refresh"]);
    expect(keysOf("push", custom, true)).toBeNull();
  });
});

it("doesn't keep as a change the shortcut an action comes with", () => {
  expect(assign({ push: "mod+P" }, "push", "mod+shift+P", [], true)).toEqual({});
  expect(assign({}, "push", null, [], true)).toEqual({ push: null });
  expect(assign({ activity: "mod+J" }, "activity", null, [], true)).toEqual({});
});

it("reads only what makes sense of what was kept", () => {
  expect(parseCustom('{"push":"mod+P","pull":null,"gone":"mod+G","fetch":3}')).toEqual({ push: "mod+P", pull: null });
  // From before "+" had a name.
  expect(parseCustom('{"push":"mod+"}')).toEqual({});
  expect(parseCustom("{broken")).toEqual({});
  expect(parseCustom("null")).toEqual({});
  expect(parseCustom(null)).toEqual({});
});
