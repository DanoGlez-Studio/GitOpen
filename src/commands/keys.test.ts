import { afterEach, describe, expect, it } from "vitest";
import { accelerator, isComposing, normalize, noteWriting, pressed, refused, show, watchWriting, writes } from "./keys";
import { ACTIONS, IDS } from "./list";

const press = (key: string, code: string, mods: ("meta" | "ctrl" | "alt" | "shift" | "altgr")[] = []) => ({
  key, code,
  metaKey: mods.includes("meta"), ctrlKey: mods.includes("ctrl"), altKey: mods.includes("alt"), shiftKey: mods.includes("shift"),
  getModifierState: (m: string) => m === "AltGraph" && mods.includes("altgr"),
});

describe("pressed", () => {
  it("tells ⌘ from Ctrl on a Mac, and takes Ctrl elsewhere", () => {
    expect(pressed(press("P", "KeyP", ["meta", "shift"]), true)).toBe("mod+shift+P");
    expect(pressed(press("f", "KeyF", ["ctrl"]), true)).toBe("ctrl+F");
    expect(pressed(press("p", "KeyP", ["ctrl"]), false)).toBe("mod+P");
    expect(pressed(press("p", "KeyP", ["meta"]), false)).toBeNull();
  });

  it("goes by the place of the key on keyboards with other letters, and by the letter on the rest", () => {
    expect(pressed(press("з", "KeyP", ["ctrl"]), false)).toBe("mod+P");
    // AZERTY
    expect(pressed(press("a", "KeyQ", ["ctrl"]), false)).toBe("mod+A");
    expect(pressed(press("&", "Digit1", ["ctrl"]), false)).toBe("mod+1");
    expect(pressed(press("π", "KeyP", ["meta", "alt"]), true)).toBe("mod+alt+P");
  });

  it("takes symbols as they are, wherever they are", () => {
    expect(pressed(press("?", "Slash", ["shift"]), true)).toBe("?");
    expect(pressed(press("?", "Minus", ["shift"]), false)).toBe("?");
    expect(pressed(press(",", "Comma", ["meta"]), true)).toBe("mod+,");
  });

  it("isn't anything with a modifier alone, or writing with AltGr", () => {
    expect(pressed(press("Shift", "ShiftLeft", ["shift"]), true)).toBeNull();
    expect(pressed(press("@", "KeyQ", ["ctrl", "alt", "altgr"]), false)).toBeNull();
  });
});

it("gives the plus key a name, as it is what joins a combination", () => {
  expect(pressed(press("+", "Equal", ["meta", "shift"]), true)).toBe("mod+Plus");
  expect(pressed(press("+", "BracketRight", ["ctrl"]), false)).toBe("mod+Plus");
  expect(show("mod+Plus", true)).toBe("⌘+");
  expect(show("mod+Plus", false)).toBe("Ctrl++");
  expect(refused("mod+Plus", true)).toBeNull();
  // The native menu has no name for it: the page still hears it.
  expect(accelerator("mod+Plus", true)).toBeNull();
  expect(writes("mod+Plus")).toBe(false);
  expect(writes("?")).toBe(true);
  expect(writes("F9")).toBe(false);
});

describe("writing with an input method", () => {
  afterEach(() => noteWriting("compositionend", -1000));
  const enter = { key: "Enter", isComposing: false, keyCode: 229 };

  it("takes as writing the Enter that picks a word, also when WebKit says it is over", () => {
    expect(isComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    noteWriting("compositionstart", 0);
    expect(isComposing({ key: "Enter", keyCode: 13 })).toBe(true);
    noteWriting("compositionend", 1000);
    expect(isComposing(enter, 1020)).toBe(true);
    expect(isComposing({ nativeEvent: enter }, 1020)).toBe(true);
    noteWriting("compositionend");
    expect(pressed({ ...press("Enter", "Enter", ["meta"]), isComposing: false, keyCode: 229 }, true)).toBeNull();
  });

  it("isn't writing because of 229 alone, which some systems send with every key", () => {
    noteWriting("compositionend", 1000);
    expect(isComposing(enter, 5000)).toBe(false);
    expect(isComposing({ key: "Enter", keyCode: 13 }, 5000)).toBe(false);
    expect(pressed({ ...press("P", "KeyP", ["ctrl", "shift"]), isComposing: false, keyCode: 229 }, false)).toBe("mod+shift+P");
    // Unless the system says the key went to the input method.
    expect(isComposing({ key: "Process", keyCode: 229 }, 5000)).toBe(true);
  });

  it("follows the words of a page", () => {
    const page = new EventTarget() as unknown as Window;
    const stop = watchWriting(page);
    page.dispatchEvent(new Event("compositionstart"));
    expect(isComposing({ key: "a", keyCode: 65 })).toBe(true);
    page.dispatchEvent(new Event("compositionend"));
    expect(isComposing(enter)).toBe(true);
    stop();
  });
});

it("writes them as each system does", () => {
  expect(show("mod+shift+P", true)).toBe("⇧⌘P");
  expect(show("mod+shift+P", false)).toBe("Ctrl+Shift+P");
  expect(show("ctrl+shift+Tab", true)).toBe("⌃⇧⇥");
  expect(show("ctrl+shift+Tab", false)).toBe("Ctrl+Shift+Tab");
  expect(normalize("shift+ctrl+Tab", false)).toBe("mod+shift+Tab");
});

it("leaves out of the native menu what would take letters", () => {
  expect(accelerator("mod+shift+P", true)).toBe("CmdOrCtrl+Shift+P");
  expect(accelerator("ctrl+Tab", true)).toBe("Ctrl+Tab");
  expect(accelerator("?", true)).toBeNull();
});

describe("refused", () => {
  it.each([["mod+C", true], ["mod+C", false], ["mod+Q", true], ["ctrl+A", true], ["mod+Y", false], ["mod+alt+P", false], ["alt+F4", false], ["mod+shift+U", false], ["mod+ArrowLeft", true]])("%s belongs to the system (Mac: %s)", (combo, mac) => {
    expect(refused(combo, mac)).toBe("system");
  });
  it("needs a modifier, and leaves alone the fixed ones", () => {
    expect(refused("P", true)).toBe("noModifier");
    expect(refused("shift+P", false)).toBe("noModifier");
    expect(refused("mod+3", true)).toBe("fixed");
    expect(refused("mod+shift+P", true)).toBeNull();
    expect(refused("F9", false)).toBeNull();
  });
  it.each([true, false])("isn't any of the ones that come with GitOpen (Mac: %s)", (mac) => {
    // Undo is the one of every app, the tabs are the ones of every browser, and "?" doesn't work while typing.
    const known = ["undo", "shortcuts", "nextTab", "previousTab"];
    for (const id of IDS) {
      const { keys } = ACTIONS[id] as { keys?: string };
      if (keys && !known.includes(id)) expect(refused(keys, mac), id).toBeNull();
    }
  });
});
