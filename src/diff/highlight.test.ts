import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { colorize, Token } from "./colorize";
import { LANGUAGES, languageOf } from "./languages";

const colorAt = (line: Token[], column: number) => {
  const token = line.find(({ start, end }) => start <= column && column < end)!;
  return [token.light, token.dark];
};

describe("languageOf", () => {
  it.each([
    ["src/App.tsx", "tsx"],
    ["C.H", "c"],
    ["a folder/ñandú.py", "python"],
    ["docker/Dockerfile", "docker"],
    ["Dockerfile.dev", "docker"],
    [".env.local", "dotenv"],
    ["tsconfig.json", "jsonc"],
    ["package.json", "json"],
    ["Makefile", "make"],
    [".bashrc", "shellscript"],
    ["LICENSE", null],
    ["photo.png", null],
    ["dir.ts/file", null],
    ["constructor", null],
    ["a.constructor", null],
    ["", null],
  ])("%s", (path, lang) => expect(languageOf(path)).toBe(lang));
});

describe("colorize", () => {
  it("keeps the colour of a comment across lines", async () => {
    const lines = (await colorize("/* one\n   let two\n*/\nlet x;", "typescript"))!;
    const comment = colorAt(lines[0], 0);
    expect(colorAt(lines[1], 3)).toEqual(comment);
    expect(colorAt(lines[2], 0)).toEqual(comment);
    expect(colorAt(lines[3], 0)).not.toEqual(comment);
  });

  it("keeps the colour of a string across lines", async () => {
    const lines = (await colorize('x = """one\nimport two\n"""\nimport os', "python"))!;
    expect(colorAt(lines[1], 0)).toEqual(colorAt(lines[0], 8));
    expect(colorAt(lines[3], 0)).not.toEqual(colorAt(lines[1], 0));
  });

  it("gives the same for CRLF, without counting the line ending", async () => {
    const text = "/* one\n\ntwo */\nlet x = 1;\n";
    const lines = await colorize(text, "typescript");
    expect(lines).toHaveLength(5);
    expect(await colorize(text.replace(/\n/g, "\r\n"), "typescript")).toEqual(lines);
  });

  it("covers each line whole, in UTF-16 units", async () => {
    const text = '  const s = "😀 ñ";  // fin';
    const [line] = (await colorize(text, "typescript"))!;
    expect(line.map(({ start, end }) => text.slice(start, end)).join("")).toBe(text);
    expect(line.every(({ light, dark }) => /^#\w{6}$/.test(light) && /^#\w{6}$/.test(dark))).toBe(true);
  });

  it("has one entry for an empty text", async () => expect(await colorize("", "json")).toEqual([[]]));

  it("doesn't know every language", async () => expect(await colorize("x", "klingon")).toBeNull());

  it.each(LANGUAGES)("can use the grammar of %s", async (lang) =>
    expect(await colorize('a = "b" # 1\n<c d="e">/* f */</c>', lang)).toHaveLength(2),
  );
});

describe("highlight", () => {
  type Message = { text: string; lang: string };
  let workers: FakeWorker[];
  let reply: (worker: FakeWorker, message: Message) => void;

  class FakeWorker {
    onmessage?: (event: { data: unknown }) => void;
    onerror?: () => void;
    terminate = vi.fn();
    seen: string[] = [];
    constructor() {
      workers.push(this);
    }
    postMessage(message: Message) {
      this.seen.push(message.text);
      reply(this, message);
    }
  }

  // What the module keeps between calls must not leak from one test to the next.
  const load = async () => (await import("./highlight")).highlight;

  beforeEach(() => {
    vi.resetModules();
    workers = [];
    reply = (worker, { text, lang }) => setTimeout(() => worker.onmessage?.({ data: `${lang}:${text}` }));
    vi.stubGlobal("Worker", FakeWorker);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives each overlapping call its own result, the last one first", async () => {
    const highlight = await load();
    expect(await Promise.all(["a", "b", "c"].map((text) => highlight(text, "go")))).toEqual(["go:a", "go:b", "go:c"]);
    expect(workers).toHaveLength(1);
    expect(workers[0].seen).toEqual(["a", "c", "b"]);
  });

  it("remembers the last results and forgets the oldest", async () => {
    const highlight = await load();
    const seen = () => workers[0].seen.filter((text) => text === "first").length;
    await highlight("first", "go");
    await highlight("first", "go");
    expect(seen()).toBe(1);
    await highlight("first", "c");
    expect(seen()).toBe(2);
    for (let i = 0; i < 8; i++) await highlight(`${i}`, "go");
    await highlight("first", "go");
    expect(seen()).toBe(3);
  });

  it("leaves big files and long lines without colours", async () => {
    const highlight = await load();
    expect(await highlight("x\n".repeat(250_001), "go")).toBeNull();
    expect(await highlight(`short\n${"x".repeat(5_001)}\nshort`, "go")).toBeNull();
    expect(workers).toHaveLength(0);
  });

  it("goes on with a new worker when one breaks", async () => {
    const highlight = await load();
    const answer = reply;
    reply = (worker, message) =>
      message.text === "bad" ? setTimeout(() => worker.onerror?.()) : answer(worker, message);
    expect(await Promise.all([highlight("bad", "go"), highlight("good", "go")])).toEqual([null, "go:good"]);
    expect(workers).toHaveLength(2);
    expect(workers[0].terminate).toHaveBeenCalled();
  });

  it("gives up on a file that never ends", async () => {
    vi.useFakeTimers();
    const highlight = await load();
    reply = () => {};
    const stuck = highlight("stuck", "go");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stuck).toBeNull();
    expect(workers[0].terminate).toHaveBeenCalled();
  });

  it("doesn't fail where there are no workers", async () => {
    vi.stubGlobal("Worker", undefined);
    expect(await (await load())("x", "go")).toBeNull();
  });
});
