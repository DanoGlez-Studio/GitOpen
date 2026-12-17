import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage, t } from "../i18n";
import { pushLayer } from "../layers";
import { GROUPS, IDS, inGroup } from "./list";
import { layout, lookOf } from "./nativeMenu";
import { actionOf, hover, menuItem, once, provide, resolve, States, trigger } from "./registry";
import { keysText } from "./shortcuts";

const done = () => new Promise((resolve) => setTimeout(resolve));
let now = 0;
/** Far apart, so each one is a press of its own. */
const later = () => (now += 1000);

beforeEach(() => setLanguage("en"));
afterEach(() => {
  provide("repo a", null);
  provide("app", null);
});

describe("the registry", () => {
  it("says why an action can't be done, and that it needs a repository without one", () => {
    expect(actionOf("push")).toMatchObject({ text: "Push", off: t("commands.noRepo") });
    provide("repo a", { push: { off: "No remotes", run: () => {} } });
    expect(actionOf("push").off).toBe("No remotes");
    provide("repo a", { push: { off: null, run: () => {} } });
    expect(actionOf("push").off).toBeNull();
  });

  it("gives the toolbar, the menus and the native menu the same", () => {
    const run = vi.fn();
    const states: States = { forcePush: { off: "Busy", run }, push: { run }, undo: { run, text: "Undo merge of x" } };
    const push = resolve("push", states);
    const force = resolve("forcePush", states);
    expect(hover(push)).toBe(`Push (${keysText("push")})`);
    expect(hover(force)).toBe("Busy");
    expect(menuItem(push)).toMatchObject({ label: "Push", disabled: false, hint: keysText("push"), onClick: run });
    expect(menuItem(force)).toMatchObject({ danger: true, disabled: true });
    expect(lookOf(push, false)).toMatchObject({ text: "Push", enabled: true, keys: "CmdOrCtrl+Shift+P" });
    expect(lookOf(force, false).enabled).toBe(false);
    expect(lookOf(push, true).enabled).toBe(false);
    // Edit › Undo has it already, for text.
    expect(lookOf(resolve("undo", states), false)).toMatchObject({ text: "Undo merge of x", keys: null });
  });

  it("has every action once in the native menu, with those of the system", () => {
    const entries = layout().flatMap(([, all]) => all);
    expect(entries.filter((e) => typeof e === "string" && e !== "-" && e !== "about").sort()).toEqual([...IDS].sort());
    expect(Object.keys(GROUPS).flatMap((g) => inGroup(g as keyof typeof GROUPS)).sort()).toEqual([...IDS].sort());
    const native = entries.flatMap((e) => (typeof e === "object" ? [e.item] : []));
    for (const item of ["Undo", "Redo", "Cut", "Copy", "Paste", "SelectAll", "CloseWindow", "Minimize", "Hide", "Quit"]) expect(native).toContain(item);
  });
});

it("takes one click of a double click on a button", () => {
  const run = vi.fn();
  const click = once(run);
  click({ detail: 1 });
  click({ detail: 2 });
  // With the keyboard.
  click({ detail: 0 });
  expect(run).toHaveBeenCalledTimes(2);
});

describe("trigger", () => {
  it("runs what is available, and gives back the reason if it isn't", async () => {
    const run = vi.fn();
    provide("repo a", { push: { run }, pull: { off: "No upstream", run } });
    expect(trigger("push", "keys", later())).toBeNull();
    expect(trigger("pull", "keys", later())).toBe("No upstream");
    await done();
    expect(run).toHaveBeenCalledOnce();
  });

  it("starts at once: what is typed next must find its dialog open", () => {
    const run = vi.fn();
    provide("repo a", { newBranch: { run } });
    trigger("newBranch", "keys", later());
    expect(run).toHaveBeenCalledOnce();
  });

  it("does nothing behind a dialog", async () => {
    const run = vi.fn();
    provide("repo a", { push: { run } });
    const layer = pushLayer();
    trigger("push", "keys", later());
    trigger("push", "menu", later());
    layer.pop();
    await done();
    expect(run).not.toHaveBeenCalled();
    trigger("push", "keys", later());
    await done();
    expect(run).toHaveBeenCalledOnce();
  });

  it("doesn't start again until it ends, even if it fails, but another repository can", async () => {
    let end = () => {};
    const run = vi.fn(() => new Promise<void>((_, reject) => (end = () => reject(new Error("no")))));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    provide("repo a", { push: { run } });
    trigger("push", "keys", later());
    await done();
    trigger("push", "keys", later());
    await done();
    expect(run).toHaveBeenCalledOnce();
    const other = vi.fn();
    provide("repo b", { push: { run: other } });
    trigger("push", "keys", later());
    await done();
    expect(other).toHaveBeenCalledOnce();
    provide("repo b", null);
    end();
    await done();
    trigger("push", "keys", later());
    await done();
    expect(run).toHaveBeenCalledTimes(2);
    end();
    quiet.mockRestore();
  });

  it("takes as one a press that the page and the native menu both hear", async () => {
    const run = vi.fn();
    provide("app", { newTab: { run } });
    const at = later();
    trigger("newTab", "keys", at);
    await done();
    trigger("newTab", "menu", at + 20);
    await done();
    expect(run).toHaveBeenCalledOnce();
    trigger("newTab", "menu", at + 600);
    await done();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
