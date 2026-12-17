import { describe, expect, it } from "vitest";
import { Block, Inline, MAX_LENGTH, parseMarkdown, readInline, webLink } from "./markdown";

const read = (text: string) => parseMarkdown(text).blocks;

/** Everything somebody could click. */
function links(blocks: Block[]): string[] {
  const inline = (nodes: Inline[]): string[] =>
    nodes.flatMap((n) => (typeof n === "string" ? [] : n.kind === "link" ? [n.url, ...inline(n.children)] : n.kind === "image" ? [n.url] : "children" in n ? inline(n.children) : []));
  return blocks.flatMap((b) => ("children" in b ? inline(b.children) : b.kind === "quote" ? links(b.blocks) : b.kind === "list" ? b.items.flatMap((i) => links(i.blocks)) : []));
}

describe("webLink", () => {
  it.each(["javascript:alert(1)", "JaVaScRiPt:alert(1)", " https://example.com", "data:text/html,x", "file:///etc/passwd", "mailto:a@example.com", "//example.com", "/docs", "vscode://x", "https://", "", null])(
    "%s doesn't open",
    (url) => expect(webLink(url)).toBeNull(),
  );
  it("opens the web", () => expect(webLink("HTTPS://Example.com/a b")).toBe("https://example.com/a%20b"));
});

describe("inline", () => {
  it("reads the usual marks", () => {
    expect(readInline("a **b *c* d** `x **y**` ~~no~~ __e__")).toEqual([
      "a ",
      { kind: "strong", children: ["b ", { kind: "em", children: ["c"] }, " d"] },
      " ",
      { kind: "code", text: "x **y**" },
      " ",
      { kind: "del", children: ["no"] },
      " ",
      { kind: "strong", children: ["e"] },
    ]);
    expect(readInline("***both***")).toEqual([{ kind: "strong", children: [{ kind: "em", children: ["both"] }] }]);
    expect(readInline("*a **b** c*")).toEqual([{ kind: "em", children: ["a ", { kind: "strong", children: ["b"] }, " c"] }]);
  });

  it.each(["2 * 3 * 4", "snake_case_name", "**open", "a ~ b", "[x] y", "![", "``", "año_niño_x"])("%s is only text", (text) => expect(readInline(text)).toEqual([text]));

  it("takes escapes and entities as text", () => expect(readInline("\\*no\\* a &lt;b&gt; &amp;amp; &foo;")).toEqual(["*no* a <b> &amp; &foo;"]));

  it("finds links", () => {
    expect(readInline("see [the *docs*](https://example.com/a_(b) \"title\").")).toEqual([
      "see ",
      { kind: "link", url: "https://example.com/a_(b)", children: ["the ", { kind: "em", children: ["docs"] }] },
      ".",
    ]);
    expect(readInline("(https://example.com/x?a=1&b=2).")).toEqual(["(", { kind: "link", url: "https://example.com/x?a=1&b=2", children: ["https://example.com/x?a=1&b=2"] }, ")."]);
    expect(readInline("<https://example.com>")).toEqual([{ kind: "link", url: "https://example.com/", children: ["https://example.com"] }]);
  });

  it("gives images as links, and none inside another link", () => {
    expect(readInline("![a cat](https://example.com/cat.png)")).toEqual([{ kind: "image", url: "https://example.com/cat.png", alt: "a cat" }]);
    expect(readInline("[![CI](https://example.com/ci.svg)](https://example.com/ci)")).toEqual([{ kind: "link", url: "https://example.com/ci", children: ["CI"] }]);
  });
});

describe("blocks", () => {
  it("reads titles, lists, tasks, quotes, code and rules", () => {
    const text = "# Title #\r\n\r\nOne\nline\n\n- [x] done\n- [ ] not yet\n  - inner\n\n3. three\n4. four\n\n> quoted\n> > twice\n\n```js\nconst a = \"<b>\";\n\n# not a title\n```\n---\nUnder\n===";
    expect(read(text)).toEqual([
      { kind: "heading", level: 1, children: ["Title"] },
      { kind: "paragraph", children: ["One", { kind: "break" }, "line"] },
      {
        kind: "list",
        start: null,
        items: [
          { done: true, blocks: [{ kind: "paragraph", children: ["done"] }] },
          { done: false, blocks: [{ kind: "paragraph", children: ["not yet"] }, { kind: "list", start: null, items: [{ done: null, blocks: [{ kind: "paragraph", children: ["inner"] }] }] }] },
        ],
      },
      { kind: "list", start: 3, items: [{ done: null, blocks: [{ kind: "paragraph", children: ["three"] }] }, { done: null, blocks: [{ kind: "paragraph", children: ["four"] }] }] },
      { kind: "quote", blocks: [{ kind: "paragraph", children: ["quoted"] }, { kind: "quote", blocks: [{ kind: "paragraph", children: ["twice"] }] }] },
      { kind: "code", text: 'const a = "<b>";\n\n# not a title' },
      { kind: "rule" },
      { kind: "heading", level: 1, children: ["Under"] },
    ]);
  });

  it("leaves out the comments of a template, but not what is in code", () => {
    expect(read("<!-- Say\nwhy -->\nBecause\n\n```\n<!-- kept -->\n```")).toEqual([{ kind: "paragraph", children: ["Because"] }, { kind: "code", text: "<!-- kept -->" }]);
    // One that never ends hides nothing.
    expect(read("<!-- oops\n\nhidden?")).toHaveLength(2);
  });
});

describe("hostile texts", () => {
  it("keeps HTML as text", () => {
    const html = '<script>alert(1)</script> <img src=x onerror="alert(1)"> <a href="javascript:alert(1)">x</a>';
    expect(read(html)).toEqual([{ kind: "paragraph", children: [html] }]);
  });

  it("makes no link to anything but the web", () => {
    const text = "[a](javascript:alert(1)) [b](  JAVASCRIPT:x ) ![c](data:image/svg+xml,x) [d](<javascript:x>) <javascript:x> [e](java\u0000script:x) [f](file:///etc/passwd) [g](../x) [h](\\\\server\\share) [i](&#106;avascript:x)";
    expect(links(read(text))).toEqual([]);
    expect(links(read("> - [a](javascript:x)\n\n# [b](vbscript:x)"))).toEqual([]);
  });

  it("drops the characters that turn the text around", () => expect(read("a‮b⁦c\u0007")).toEqual([{ kind: "paragraph", children: ["abc"] }]));

  it("cuts a huge text", () => {
    const { blocks, cut } = parseMarkdown("word ".repeat(300_000));
    expect(cut).toBe(true);
    expect((blocks[0] as { children: string[] }).children[0].length).toBeLessThanOrEqual(MAX_LENGTH);
  });

  it("takes a title with many spaces or marks as it is", () => {
    const title = (text: string) => (read(text)[0] as { children: Inline[] }).children;
    expect([title("# a ## "), title("# a#"), title("# a # b"), title("## ##")]).toEqual([["a"], ["a#"], ["a # b"], []]);
    expect(read("- - -\n***\n_ _ _ _")).toEqual([{ kind: "rule" }, { kind: "rule" }, { kind: "rule" }]);
    expect(read("-- -x")[0].kind).toBe("paragraph");
  });

  // Each one is as long as the text, with something at the end that makes a pattern go back.
  const run = (c: string) => c.repeat(MAX_LENGTH - 10);
  it.each<[string, string]>([
    ["a title", `# a${run(" ")}b`],
    ["a title closed many times", `# a${run(" #")}b`.slice(0, MAX_LENGTH)],
    ["a title with another kind of line end", `# ${run(" ")}\u2028b`],
    ["a rule", `-${run(" ")}- b`],
    ["a rule of many", `${run("- ").slice(0, MAX_LENGTH - 10)}b`],
    ["an item", `${run(" ")}- b`],
    ["a task", `- [x]${run(" ")}b`],
    ["a line under a text", `a\n=${run(" ")}b`],
    ["a fence", `\`\`\`${run(" ")}b`],
    ["code", `\` ${run(" ")}b\``],
    ["an address", `http://a${run(")")}`],
    ["addresses", `http://a${")".repeat(2000)} `.repeat(14)],
    ["addresses with dots", `http://a${".)".repeat(1000)} `.repeat(14)],
    ["tabs", `${run("\t")}- b`],
    ["a quote", `> ${run(" ")}b`],
    ["quotes in quotes", run("> ").slice(0, MAX_LENGTH)],
    ["a link", `[${run(" ")}](http://a)`],
    ["a link's address", `[a](${run(" ")}http://a)`],
    ["runs of different length", Array.from({ length: 240 }, (_, i) => "`".repeat(i + 1)).join(" ")],
  ])("doesn't choke on %s", (_, text) => {
    const started = performance.now();
    parseMarkdown(text);
    expect(performance.now() - started).toBeLessThan(400);
  });

  it("doesn't choke on any two pieces together", () => {
    const pieces = ["[", "]", "(", ")", "![", "](", "<", "http://a", "<http://", "*", "**", "_", "~~", "`", "``", " ", "\n", "\n\n", "- ", "1. ", "> ", "#", "\\", "&", "<!--", "a", "é", "|"];
    const all: [number, string][] = [];
    for (const a of pieces) {
      for (const b of pieces) {
        const started = performance.now();
        parseMarkdown((a + b).repeat(MAX_LENGTH / (a.length + b.length)));
        all.push([performance.now() - started, a + b]);
      }
    }
    expect(all.filter(([time]) => time > 1000)).toEqual([]);
  }, 60_000);

  it.each(["[", "![", "[](", "[a](", "*", "**a ", "_a ", "*a", "~~", "`", "`a``", "<!--", "> ", "- ", "  - ", "1. ", "\\", "<https://", "https://a", "(", "[[]", "a\n", "# ", "**a*", "&", "[)", "[[[[[[[[[[](x)"])(
    "doesn't choke on %j over and over",
    (piece) => {
      const started = performance.now();
      parseMarkdown(piece.repeat(MAX_LENGTH / piece.length));
      parseMarkdown(Array.from({ length: 5000 }, (_, i) => " ".repeat(i % 40) + piece).join("\n"));
      expect(performance.now() - started).toBeLessThan(3000);
    },
  );
});
