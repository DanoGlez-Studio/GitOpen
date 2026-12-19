import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullDate, relativeTime } from "./api";
import { setLanguage } from "./i18n";
import { repoNameFromUrl } from "./components/CloneDialog";

describe("relativeTime", () => {
  beforeEach(() => setLanguage("es"));
  beforeEach(() => void vi.useFakeTimers({ now: new Date("2026-12-17T12:00:00Z") }));
  afterEach(() => void vi.useRealTimers());

  it.each([
    [5, "ahora"],
    [60, "hace 1 minuto"],
    [2 * 3600, "hace 2 horas"],
    [86400, "ayer"],
    [400 * 86400, "el año pasado"],
  ])("%i seconds ago", (ago, text) => expect(relativeTime(Date.now() / 1000 - ago)).toBe(text));
});

describe("repoNameFromUrl", () => {
  it.each([
    ["https://github.com/ada/engine.git", "engine"],
    ["git@github.com:ada/engine.git", "engine"],
    ["https://example.com/ada/my%20engine/", "my%20engine"],
    ["", ""],
  ])("%s", (url, name) => expect(repoNameFromUrl(url)).toBe(name));
});

it("fullDate survives a date out of any calendar", () => {
  expect(fullDate(9999999999999999)).toBe("—");
  expect(relativeTime(9999999999999999)).toBe("—");
  expect(fullDate(0)).toMatch(/19(70|69)/);
});

it("a date that can't be read isn't made up", () => {
  expect([fullDate(null), relativeTime(null)]).toEqual(["—", "—"]);
});
