import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitWebUrl, relativeTime } from "./api";
import { setLanguage } from "./i18n";
import { repoNameFromUrl } from "./components/CloneDialog";

describe("commitWebUrl", () => {
  it.each([
    ["https://github.com/ada/engine.git", "https://github.com/ada/engine/commit/abc"],
    ["https://user:secret@github.com/ada/engine", "https://github.com/ada/engine/commit/abc"],
    ["git@github.com:ada/engine.git", "https://github.com/ada/engine/commit/abc"],
    ["ssh://git@gitlab.com:2222/group/sub/engine.git", "https://gitlab.com/group/sub/engine/-/commit/abc"],
    ["git@bitbucket.org:ada/engine.git", "https://bitbucket.org/ada/engine/commits/abc"],
    ["https://codeberg.org/ada/engine/", "https://codeberg.org/ada/engine/commit/abc"],
  ])("%s", (remote, url) => expect(commitWebUrl(remote, "abc")).toBe(url));

  it("has no page for a local folder", () => expect(commitWebUrl("/srv/git/engine.git", "abc")).toBeNull());
});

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
