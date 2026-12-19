// A false translation, to find texts that are cut or that nobody translates before there is a
// real one: English with accents, 40% longer and with Chinese and Japanese characters. Only
// while developing: `?lang=pseudo` with e2e/vite.config.ts. Builds leave this file out.

import type { Dictionary, Text } from ".";

const ACCENTS: Record<string, string> = { a: "á", c: "ç", e: "ê", i: "ï", n: "ñ", o: "õ", s: "š", u: "ü", y: "ÿ", A: "Å", C: "Ç", E: "É", I: "Î", N: "Ñ", O: "Ø", S: "Š", U: "Û" };
const MORE = "漢o語ãの é文l";

/** `{names}` stay as they are: they are filled afterwards. */
export function stretch(text: string): string {
  const accented = text.split(/(\{\w+\})/).map((part, i) => (i % 2 ? part : part.replace(/[a-z]/gi, (c) => ACCENTS[c] ?? c))).join("");
  const more = Math.ceil(text.replace(/\{\w+\}/g, "").length * 0.4);
  return `[${accented} ${MORE.repeat(Math.ceil(more / MORE.length)).slice(0, more).trim()}]`;
}

const each = (text: Text): Text =>
  typeof text === "string" ? stretch(text) : (Object.fromEntries(Object.entries(text).map(([form, words]) => [form, stretch(words)])) as Text);

export const pseudo = (from: Dictionary): Dictionary =>
  Object.fromEntries(Object.entries(from).map(([area, texts]) => [area, Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, each(text)]))]));
