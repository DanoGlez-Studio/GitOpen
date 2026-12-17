import { describe, expect, it } from "vitest";
import { stashName } from "./stash";

describe("stashName", () => {
  it.each([
    ["On main: my changes", { title: "my changes", body: "", branch: "main" }],
    ["On feat/x: fix: a colon\nand more\n", { title: "fix: a colon", body: "and more", branch: "feat/x" }],
    ["WIP on main: abc1234 Last commit", { title: "WIP: abc1234 Last commit", body: "", branch: "main" }],
    ["On (no branch): detached", { title: "detached", body: "", branch: null }],
    ["from a script", { title: "from a script", body: "", branch: null }],
  ])("%s", (message, name) => expect(stashName(message)).toEqual(name));
});
