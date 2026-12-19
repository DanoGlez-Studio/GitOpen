// The interface's texts. `t` gives a text, `tx` the same with elements inside. Every text is
// in every language of languages.ts: `pnpm build` fails if one is missing, and index.test.ts
// if their variables or their plurals are wrong.

import { Fragment, createElement, ReactNode, useSyncExternalStore } from "react";
import * as en from "./en";
import * as es from "./es";
import { Code, detect, languages } from "./languages";

/** "pseudo" is only there while developing: see pseudo.ts. */
export type Lang = Code | "pseudo";
/** What the user chose; "system" follows the computer. */
export type LangChoice = "system" | Lang;

/**
 * A text with variables as `{name}`, or one per plural form, chosen by `{n}`. Each language has
 * the forms that it uses (`Intl.PluralRules`): Chinese and Japanese, only `other`.
 */
export type Text = string | ({ other: string } & { [F in Exclude<Intl.LDMLPluralRule, "other">]?: string });
export type Dictionary = Record<string, Record<string, Text>>;
type Area = keyof typeof es;
export type Key = { [A in Area]: `${A}.${Extract<keyof (typeof es)[A], string>}` }[Area];
type Params = Record<string, string | number>;

/** The same texts as in Spanish, no more and no less. */
export type Same<T> = { [K in keyof T]: Text };

/** Those loaded. Spanish and English always are; the others, when they are needed. */
export const dictionaries: { en: Dictionary; es: Dictionary } & { [L in Lang]?: Dictionary } = { en, es };
const folders = import.meta.glob<Dictionary>(["./*/index.ts", "!./en/index.ts", "!./es/index.ts"]);

/** Have the texts of a language at hand. */
export async function load(wanted: Lang): Promise<void> {
  if (dictionaries[wanted]) return;
  if (import.meta.env.DEV && wanted === "pseudo") {
    dictionaries.pseudo = (await import("./pseudo")).pseudo(en);
    return;
  }
  const { folder } = languages.find((l) => l.code === wanted)!;
  dictionaries[wanted] = await folders[`./${folder}/index.ts`]();
}

const KEY = "gitopen.language";
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((l) => l());

function readChoice(): LangChoice {
  const saved = typeof window === "undefined" ? null : localStorage.getItem(KEY);
  if (import.meta.env.DEV && saved === "pseudo") return saved;
  return languages.find((l) => l.code === saved)?.code ?? "system";
}

const wantedBy = (chosen: LangChoice): Lang => (chosen === "system" ? detect(navigator.languages) : chosen);

let choice = readChoice();
let lang: Lang = "en";

/** Change to a language whose texts are loaded. */
function show(next: Lang) {
  lang = next;
  // The false one is drawn with the letters of Japanese, the tallest ones.
  if (typeof document !== "undefined") document.documentElement.lang = next === "pseudo" ? "ja" : next;
  tell();
}

/** Change to the chosen one, at once if its texts are loaded. If they can't be, the one there was stays. */
function follow(): Promise<void> {
  const next = wantedBy(choice);
  if (dictionaries[next]) {
    show(next);
    return Promise.resolve();
  }
  return load(next).then(
    // Another one may have been chosen meanwhile.
    () => void (wantedBy(choice) === next && show(next)),
    (e) => console.error(`The texts in ${next} couldn't be loaded`, e),
  );
}

/** When the first language is ready. Nothing is drawn before it, or it would change under the user's eyes. */
export const firstLanguage = follow();
if (typeof window !== "undefined") window.addEventListener("languagechange", () => choice === "system" && follow());

export const language = () => lang;

/** What goes between two sentences: Chinese and Japanese leave no space after "。". */
export const gap = () => (/^(zh|ja)\b/.test(lang) ? "" : " ");

/** Names one after another, for a sentence: "a, b". */
export const listed = (names: string[]) => names.join(/^(zh|ja)\b/.test(lang) ? "、" : ", ");
/** The one for `Intl`: dates, numbers and plurals. */
export const locale = (): string => (lang === "pseudo" ? "en" : lang);

export function setLanguage(next: LangChoice): Promise<void> {
  choice = next;
  if (typeof window !== "undefined") localStorage.setItem(KEY, next);
  tell();
  return follow();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Draw again when the language changes. Needed at the top and in components inside `memo`. */
export const useLanguage = (): Lang => useSyncExternalStore(subscribe, language);
export const useLanguageChoice = (): LangChoice => useSyncExternalStore(subscribe, () => choice);

const plurals = new Map<Lang, Intl.PluralRules>();
const numbers = new Map<Lang, Intl.NumberFormat>();
const cached = <T,>(map: Map<Lang, T>, make: () => T): T => {
  let value = map.get(lang);
  if (!value) map.set(lang, (value = make()));
  return value;
};

export const number = (n: number) => cached(numbers, () => new Intl.NumberFormat(locale())).format(n);

function find(key: string, params?: Record<string, unknown>): string | undefined {
  const [area, name] = key.split(/\.(.*)/s);
  const text = dictionaries[lang]![area]?.[name];
  if (text === undefined || typeof text === "string") return text;
  // Spanish and Portuguese have one for whole millions, which only makes sense in words.
  return text[cached(plurals, () => new Intl.PluralRules(locale())).select(Number(params?.n))] ?? text.other;
}

const VARIABLE = /\{(\w+)\}/g;

const fill = (text: string, params: Params = {}) =>
  text.replace(VARIABLE, (whole, name: string) => {
    const value = params[name];
    return value === undefined ? whole : typeof value === "number" ? number(value) : value;
  });

export const t = (key: Key, params?: Params): string => fill(find(key, params) ?? key, params);

/** A text whose key is only known when running, such as an error's. Undefined if there is none. */
export function maybe(key: string, params?: Params): string | undefined {
  const text = find(key, params);
  return text === undefined ? undefined : fill(text, params);
}

/** A text with elements in its variables: `tx("repo.from", { ref: <code>main</code> })`. */
export function tx(key: Key, params: Record<string, ReactNode>): ReactNode {
  return (find(key, params) ?? key).split(VARIABLE).map((part, i) => {
    if (i % 2 === 0) return part;
    const value = params[part];
    return createElement(Fragment, { key: i }, typeof value === "number" ? number(value) : value);
  });
}
