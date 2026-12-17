// Markdown written by strangers, such as the description of a pull request, read
// into plain data. There is no HTML anywhere: tags stay as the text they are, and
// `components/Markdown.tsx` makes React elements out of this.
//
// Nothing here may take longer than the length of the text, however odd it is: it runs
// in the window's own thread. So no pattern has two parts that could share the same
// characters, such as `/ +#+ *$/`, and every search is bounded or remembers where it got to.

export type Inline =
  | string
  | { kind: "strong" | "em" | "del"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; url: string; children: Inline[] }
  /** Images aren't loaded, to not tell anybody that this was opened: only the way to them. */
  | { kind: "image"; url: string; alt: string }
  | { kind: "break" };

export interface Item {
  /** Null if it isn't a task. */
  done: boolean | null;
  blocks: Block[];
}

export type Block =
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "list"; start: number | null; items: Item[] }
  | { kind: "rule" };

/** Longer texts are cut here, and go on in the website: GitHub allows 65,536 characters, and GitLab a million. */
export const MAX_LENGTH = 30_000;
const MAX_DEPTH = 6;
const MAX_LINK_TEXT = 500;
const MAX_URL = 2000;

/** An address that can be opened outside, or null. Only http and https. */
export function webLink(text: string | null | undefined): string | null {
  if (!text || !/^https?:\/\//i.test(text)) return null;
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

export function parseMarkdown(text: string): { blocks: Block[]; cut: boolean } {
  const cut = text.length > MAX_LENGTH;
  const lines = text
    .slice(0, MAX_LENGTH)
    // Control characters, and the ones that turn the direction of the text to disguise it.
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f‪-‮⁦-⁩]/g, "")
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .map((l) => l.replace(/\t/g, "    ").trimEnd());
  return { blocks: readBlocks(withoutComments(lines), 0), cut };
}

/** Templates leave instructions in comments, which the website doesn't show either. */
function withoutComments(lines: string[]): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mark = line.match(FENCE)?.[2];
    if (fence) {
      if (mark && closes(line, fence)) fence = null;
    } else if (mark) {
      fence = mark;
    } else if (/^ {0,3}<!--/.test(line)) {
      let end = i;
      while (end < lines.length && !lines[end].includes("-->")) end++;
      // Without an end it would hide everything else: leave it in sight.
      if (end < lines.length) {
        const rest = lines[end].slice(lines[end].indexOf("-->") + 3);
        if (rest.trim()) out.push(rest);
        i = end;
        continue;
      }
      out.push(...lines.slice(i));
      return out;
    }
    out.push(line);
  }
  return out;
}

const FENCE = /^( {0,3})(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?: |$)/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)/;

/** "---", "* * *": three or more of the same, and nothing else. */
function isRule(line: string): boolean {
  if (!/^ {0,3}[-*_]/.test(line)) return false;
  const marks = line.replace(/ /g, "");
  return marks.length >= 3 && marks === marks[0].repeat(marks.length);
}

/** What a title says, without the "#" that may close it too. */
function titleOf(text: string): string {
  const whole = text.trim();
  let end = whole.length;
  while (whole[end - 1] === "#") end--;
  return end === 0 || whole[end - 1] === " " ? whole.slice(0, end).trimEnd() : whole;
}

const closes = (line: string, fence: string) => line.trim().length >= fence.length && line.trim() === fence[0].repeat(line.trim().length);

function readBlocks(lines: string[], depth: number): Block[] {
  const blocks: Block[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.length) blocks.push({ kind: "paragraph", children: readInline(text.join("\n")) });
    text = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      flush();
      continue;
    }
    const fence = line.match(FENCE);
    if (fence) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !closes(lines[i], fence[2]); i++) code.push(lines[i].startsWith(fence[1]) ? lines[i].slice(fence[1].length) : lines[i]);
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", level: heading[1].length, children: readInline(titleOf(line.slice(heading[0].length))) });
      continue;
    }
    // Two of these under a text make it a title.
    if (text.length && /^ {0,3}(=+|-{2,}) *$/.test(line)) {
      const children = readInline(text.join("\n"));
      text = [];
      blocks.push({ kind: "heading", level: line.trim()[0] === "=" ? 1 : 2, children });
      continue;
    }
    if (isRule(line)) {
      flush();
      blocks.push({ kind: "rule" });
      continue;
    }
    if (depth < MAX_DEPTH && QUOTE.test(line)) {
      flush();
      const inside: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) inside.push(lines[i].replace(QUOTE, ""));
      i--;
      blocks.push({ kind: "quote", blocks: readBlocks(inside, depth + 1) });
      continue;
    }
    const item = line.match(ITEM);
    if (item && depth < MAX_DEPTH) {
      flush();
      const list = readList(lines, i, item, depth);
      blocks.push(list.block);
      i = list.end - 1;
      continue;
    }
    text.push(line.trim());
  }
  flush();
  return blocks;
}

function readList(lines: string[], from: number, first: RegExpMatchArray, depth: number): { block: Block; end: number } {
  const ordered = /\d/.test(first[2]);
  const margin = first[1].length;
  const items: Item[] = [];
  let i = from;
  while (i < lines.length) {
    const m = lines[i].match(ITEM);
    if (!m || /\d/.test(m[2]) !== ordered || m[1].length < margin || m[1].length > margin + 1 || isRule(lines[i])) break;
    const inside = [lines[i].slice(m[0].length)];
    const indent = m[1].length + m[2].length + 1;
    for (i++; i < lines.length; i++) {
      const blank = !lines[i].trim();
      const spaces = lines[i].length - lines[i].trimStart().length;
      if (blank) {
        // Only if what comes next is still of this item.
        const next = lines[i + 1];
        if (next === undefined || !next.trim() || next.length - next.trimStart().length < indent) break;
        inside.push("");
      } else if (spaces >= indent) {
        inside.push(lines[i].slice(indent));
      } else if (spaces > margin + 1 && ITEM.test(lines[i])) {
        inside.push(lines[i].trimStart());
      } else if (ITEM.test(lines[i]) || QUOTE.test(lines[i]) || HEADING.test(lines[i]) || FENCE.test(lines[i]) || isRule(lines[i]) || !inside[inside.length - 1].trim()) {
        break;
      } else {
        inside.push(lines[i].trimStart());
      }
    }
    const task = inside[0].match(/^\[([ xX])\] +/);
    if (task) inside[0] = inside[0].slice(task[0].length);
    items.push({ done: task ? task[1] !== " " : null, blocks: readBlocks(inside, depth + 1) });
    // A blank line between two items.
    if (i + 1 < lines.length && !lines[i].trim() && ITEM.test(lines[i + 1])) i++;
  }
  return { block: { kind: "list", start: ordered ? parseInt(first[2]) : null, items }, end: i };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

export function readInline(text: string, depth = 0, inLink = false): Inline[] {
  const out: Inline[] = [];
  let plain = "";
  const push = (node: Inline) => {
    if (plain) out.push(plain);
    plain = "";
    out.push(node);
  };
  // Where the next mark of each kind is, so that looking for it again and again, or
  // for one that isn't there, doesn't go over the whole text each time.
  const next = new Map<string, { from: number; at: number }>();
  const find = (mark: string, from: number) => {
    const last = next.get(mark);
    if (last && from >= last.from && (last.at < 0 || from <= last.at)) return last.at;
    const at = text.indexOf(mark, from);
    next.set(mark, { from, at });
    return at;
  };
  /** The backticks that nothing closes from here on: neither will it any later. */
  const unclosed = new Set<string>();
  const linkAt = (at: number) => (find("](", at) >= 0 && find(")", at) >= 0 ? readLink(text, at) : null);

  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "\\" && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? "")) {
      plain += text[i + 1];
      i += 2;
    } else if (c === "\n") {
      push({ kind: "break" });
      i++;
    } else if (c === "`") {
      const mark = run(text, i, "`");
      let end = unclosed.has(mark) ? -1 : find(mark, i + mark.length);
      while (end >= 0 && text[end + mark.length] === "`") end = find(mark, end + run(text, end, "`").length);
      if (end < 0) {
        unclosed.add(mark);
        plain += mark;
        i += mark.length;
      } else {
        push({ kind: "code", text: text.slice(i + mark.length, end).replace(/\n/g, " ").replace(/^ (.+) $/, "$1") });
        i = end + mark.length;
      }
    } else if (c === "!" && text[i + 1] === "[") {
      const link = linkAt(i + 1);
      const url = link && webLink(link.url);
      if (!link) {
        plain += "!";
        i++;
      } else {
        if (url && !inLink) push({ kind: "image", url, alt: link.text });
        else plain += link.text;
        i = link.end;
      }
    } else if (c === "[") {
      const link = inLink ? null : linkAt(i);
      if (!link) {
        plain += c;
        i++;
      } else {
        const children = readInline(link.text, depth + 1, true);
        const url = webLink(link.url);
        // Anywhere else, such as a file of the repository or a script: only its text.
        if (url) push({ kind: "link", url, children: children.length ? children : [url] });
        else children.forEach((child) => (typeof child === "string" ? (plain += child) : push(child)));
        i = link.end;
      }
    } else if (c === "<" && /^<https?:\/\//i.test(text.slice(i, i + 9))) {
      const end = text.slice(i, i + MAX_URL).search(/[\s>]/);
      const url = end > 0 && text[i + end] === ">" ? webLink(text.slice(i + 1, i + end)) : null;
      if (url && !inLink) {
        push({ kind: "link", url, children: [text.slice(i + 1, i + end)] });
        i += end + 1;
      } else {
        plain += c;
        i++;
      }
    } else if (c === "h" && !inLink && !/\w/.test(text[i - 1] ?? "") && /^https?:\/\//.test(text.slice(i, i + 8))) {
      const found = text.slice(i, i + MAX_URL).match(/^[^\s<>"`]+/)![0];
      // The end of the sentence isn't part of it.
      const shown = trimUrl(found);
      const url = webLink(shown);
      if (url) push({ kind: "link", url, children: [shown] });
      else plain += shown;
      i += shown.length;
    } else if ((c === "*" || c === "_" || c === "~") && depth < MAX_DEPTH) {
      const mark = c === "~" ? "~~" : text[i + 1] === c ? c + c : c;
      const inside = text.startsWith(mark, i) ? emphasis(text, i, mark, find) : null;
      if (inside === null) {
        const whole = run(text, i, c);
        plain += whole;
        i += whole.length;
      } else {
        push({ kind: mark === "~~" ? "del" : mark.length === 2 ? "strong" : "em", children: readInline(inside, depth + 1, inLink) });
        i += inside.length + 2 * mark.length;
      }
    } else if (c === "&") {
      const entity = text.slice(i, i + 8).match(/^&(#39|[a-z]+);/);
      const value = entity && ENTITIES[entity[1]];
      plain += value ?? c;
      i += value ? entity![0].length : 1;
    } else {
      plain += c;
      i++;
    }
  }
  if (plain) out.push(plain);
  return out;
}

function run(text: string, at: number, c: string): string {
  let end = at;
  while (text[end] === c) end++;
  return text.slice(at, end);
}

/** What is between two marks, or null if they aren't a pair. */
function emphasis(text: string, at: number, mark: string, find: (mark: string, from: number) => number): string | null {
  const start = at + mark.length;
  const word = /[\p{L}\p{N}]/u;
  // "snake_case_name" and "2 * 3" have no emphasis.
  if (!text[start] || /\s/.test(text[start]) || (mark[0] === "_" && word.test(text[at - 1] ?? ""))) return null;
  for (let end = find(mark, start + 1), tries = 0; end >= 0 && tries < 20; end = find(mark, end + 1), tries++) {
    const after = text[end + mark.length] ?? "";
    // One of a pair isn't the end of a single one: "*a **b** c*".
    if (mark.length === 1 && (after === mark || text[end - 1] === mark)) {
      end++;
      continue;
    }
    if (/\s/.test(text[end - 1]) || (mark[0] === "_" && word.test(after))) continue;
    return text.slice(start, mark.length === 2 && after === mark[0] ? end + 1 : end);
  }
  return null;
}

function trimUrl(url: string): string {
  let end = url.length;
  // How many brackets are closed without having been opened.
  let extra = 0;
  for (const c of url) extra += c === ")" ? 1 : c === "(" ? -1 : 0;
  for (;;) {
    const last = url[end - 1];
    if (last === ")" && extra > 0) {
      end--;
      extra--;
    } else if (/[.,;:!?'"*_~\]]/.test(last ?? "")) end--;
    else return url.slice(0, end);
  }
}

/** `[text](url "title")` from its first bracket. */
function readLink(text: string, at: number): { text: string; url: string; end: number } | null {
  let open = 0;
  let close = -1;
  for (let i = at; i < text.length && i < at + MAX_LINK_TEXT; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "[") open++;
    else if (text[i] === "]" && --open === 0) {
      close = i;
      break;
    }
  }
  if (close < 0 || text[close + 1] !== "(") return null;
  const start = close + 2;
  let depth = 1;
  let end = -1;
  for (let i = start; i < text.length && i < start + MAX_URL; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const inside = text.slice(start, end).trim();
  const url = inside.startsWith("<") ? inside.slice(1).split(">")[0] : inside.split(/\s/)[0];
  return { text: text.slice(at + 1, close), url, end: end + 1 };
}
