import { expect, it } from "vitest";
import { splitError } from "./components/ui";
import { CommandError } from "./errors";
import { dictionaries, setLanguage } from "./i18n";

it("explains a failure in the current language, then in git's words", () => {
  const e = CommandError.from({ code: "submoduleNotUpdated", params: { path: "vendor/lib" }, detail: "fatal: nope" });
  setLanguage("es");
  expect(String(e)).toBe("No se pudo actualizar el submódulo vendor/lib.\n\nfatal: nope");
  setLanguage("en");
  expect(splitError(String(e))).toEqual({ note: "Couldn't update the submodule vendor/lib.", detail: "fatal: nope" });
  expect(String(CommandError.from({ code: "", detail: "fatal: other" }))).toBe("fatal: other");
  expect(String(CommandError.from({ code: "fromTheFuture" }))).toBe("fromTheFuture");
  expect(String(CommandError.from(new Error("broken")))).toBe("broken");
});

it("has a text for every code that Rust can answer with", () => {
  const files = import.meta.glob<string>("../src-tauri/src/*.rs", { query: "?raw", import: "default", eager: true });
  const codes = new Set<string>();
  for (const text of Object.values(files)) {
    const code = text.split(/#\[cfg\(test\)\]\r?\nmod tests/)[0];
    for (const m of code.matchAll(/(?:Err\(|ok_or\(|Error::new\(|const [A-Z_]+: &str = |=> |\|_\| |^\s+)"([a-z][A-Za-z]+)"(?:\.into\(\))?/gm)) if (/[A-Z]/.test(m[1])) codes.add(m[1]);
  }
  expect(codes.size).toBeGreaterThan(20);
  const known = Object.keys(dictionaries.es.errors);
  // Other camelCase names that Rust sends are kinds of things, not errors; and one is a setting.
  const kinds = ["cherryPick", "createBranch", "renameBranch", "deleteBranch", "moveBranch", "deleteTag", "createTag", "dropStash", "gitopenPull"];
  expect([...codes].filter((c) => !known.includes(c) && !kinds.includes(c))).toEqual([]);
});
