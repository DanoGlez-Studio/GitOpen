// The interface's languages, in one list. To add one: its folder in src/i18n, with the
// same files as `en`, and its line here. See CONTRIBUTING.md.

interface Language {
  /** As in BCP 47: also the one of dates, numbers, plurals and the `lang` of the page. */
  code: string;
  /** In the language itself. */
  name: string;
  /** Inside src/i18n. */
  folder: string;
  /** False while its texts are still the English ones: nobody is offered it, nor gets it from their system. */
  ready: boolean;
}

export const languages = [
  { code: "en", name: "English", folder: "en", ready: true },
  { code: "es", name: "Español", folder: "es", ready: true },
  { code: "zh-Hans", name: "简体中文", folder: "zh-Hans", ready: true },
  { code: "pt-BR", name: "Português (Brasil)", folder: "pt-BR", ready: true },
  { code: "ja", name: "日本語", folder: "ja", ready: true },
] as const satisfies readonly Language[];

export type Code = (typeof languages)[number]["code"];

export const readyCodes = (languages as readonly (Language & { code: Code })[]).filter((l) => l.ready).map((l) => l.code);

/** Those that write Chinese in traditional characters, which have no translation yet. */
const TRADITIONAL = /^zh-(hant|tw|hk|mo)\b/i;

/**
 * The language for someone whose system has these, in order of preference. A variant gets the
 * one there is of its language: the Portuguese of Portugal, the Brazilian one, which is far
 * closer to it than English. The exception is traditional Chinese, which gets English until it
 * has its own: many of its readers don't want the simplified one.
 */
export function detect(wanted: readonly string[], available: readonly Code[] = readyCodes): Code {
  for (const one of wanted) {
    if (TRADITIONAL.test(one)) return "en";
    const base = one.toLowerCase().split(/[-_]/)[0];
    const found = available.find((code) => code.toLowerCase().split("-")[0] === base);
    if (found) return found;
  }
  return "en";
}
