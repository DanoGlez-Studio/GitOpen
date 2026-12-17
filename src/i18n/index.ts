// The interface's texts, in Spanish and English. `t` gives a text, `tx` the same
// with elements inside. Every text is in both languages: `pnpm build` fails if one
// is missing, and index.test.ts if their variables differ.

import { Fragment, createElement, ReactNode, useSyncExternalStore } from "react";
import * as en from "./en";
import * as es from "./es";

export type Lang = "es" | "en";
/** What the user chose; "system" follows the computer. */
export type LangChoice = "system" | Lang;

/** A text with variables as `{name}`, or one per plural form, chosen by `{n}`. */
export type Text = string | { one: string; other: string };
type Area = keyof typeof es;
export type Key = { [A in Area]: `${A}.${Extract<keyof (typeof es)[A], string>}` }[Area];
type Params = Record<string, string | number>;

/** The same texts as in Spanish, no more and no less. */
export type Same<T> = { [K in keyof T]: Text };

export const dictionaries: Record<Lang, Record<string, Record<string, Text>>> = { es, en };

const KEY = "gitopen.language";
const listeners = new Set<() => void>();

const systemLang = (): Lang => (navigator.languages.find((l) => /^(es|en)\b/.test(l)) ?? "en").slice(0, 2) as Lang;

function readChoice(): LangChoice {
  const saved = typeof window === "undefined" ? null : localStorage.getItem(KEY);
  return saved === "es" || saved === "en" ? saved : "system";
}

let choice = readChoice();
let lang: Lang = choice === "system" ? systemLang() : choice;
if (typeof document !== "undefined") document.documentElement.lang = lang;

export const language = () => lang;
export const languageChoice = () => choice;

export function setLanguage(next: LangChoice) {
  choice = next;
  lang = next === "system" ? systemLang() : next;
  if (typeof window !== "undefined") localStorage.setItem(KEY, next);
  if (typeof document !== "undefined") document.documentElement.lang = lang;
  listeners.forEach((l) => l());
}

/** Draw again when the language changes. Needed at the top and in components inside `memo`. */
export function useLanguage(): Lang {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, language);
}

const plurals = new Map<Lang, Intl.PluralRules>();
const numbers = new Map<Lang, Intl.NumberFormat>();
const cached = <T,>(map: Map<Lang, T>, make: () => T): T => {
  let value = map.get(lang);
  if (!value) map.set(lang, (value = make()));
  return value;
};

export const number = (n: number) => cached(numbers, () => new Intl.NumberFormat(lang)).format(n);

function find(key: string, params?: Record<string, unknown>): string | undefined {
  const [area, name] = key.split(/\.(.*)/s);
  const text = dictionaries[lang][area]?.[name];
  if (text === undefined || typeof text === "string") return text;
  return cached(plurals, () => new Intl.PluralRules(lang)).select(Number(params?.n)) === "one" ? text.one : text.other;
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
