import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { dictionaries, language, load, locale, maybe, number, setLanguage, Text } from ".";
import { Code, detect, languages } from "./languages";
import { stretch } from "./pseudo";

const codes = languages.map((l) => l.code);
const others = codes.filter((c) => c !== "en");
const isReady = (code: Code) => languages.find((l) => l.code === code)!.ready as boolean;

const flat = (lang: Code) =>
  Object.entries(dictionaries[lang]!).flatMap(([area, texts]) => Object.entries(texts).map(([name, text]) => [`${area}.${name}`, text] as const));
const forms = (text: Text): Record<string, string> => (typeof text === "string" ? { other: text } : (text as Record<string, string>));
const variables = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();
const allVariables = (text: Text) => variables(Object.values(forms(text)).join(" "));

/** The plural forms of a language, each with the numbers that use it. Counting doesn't go further: nobody has a million of anything here. */
function pluralForms(code: Code) {
  const rules = new Intl.PluralRules(code);
  const used = new Map<string, number[]>();
  for (let n = 0; n <= 1000; n++) used.set(rules.select(n), [...(used.get(rules.select(n)) ?? []), n]);
  return used;
}

/** Git's words and names, which a language may leave in English. */
const TERMS = new Set([
  ..."Blame,Cherry-pick,Commit,Fetch,LFS,Git LFS,GitOpen,Merge,Merge commit,Pop,Pull,Push,Rebase,Reset,Revert,Squash,Stash,Stashes,Worktree,Worktrees".split(","),
  ..."Pull request,Pull requests,Merge request,Merge requests,{n} commit,{n} commits".split(","),
]);
/** Words that happen to be written the same in a language. */
const SAME: { [C in Code]?: string[] } = {
  es: ["app.global", "app.minutes", "commands.zoom", "inspect.bytes"],
  "pt-BR": [
    ..."app.global,app.minutes,commands.branch,commands.groupBranch,commands.kindBranch,commands.kindTag,commands.zoom,diff.didBranch,diff.didCheckout".split(","),
    ..."inspect.branch,inspect.bytes,panels.branch,panels.refTag,panels.tags,pulls.branches,pulls.methodFf,repo.severalBranches,worktrees.branch".split(","),
  ],
  ja: ["app.ok"],
};
const hasWords = (text: string) => /\p{L}/u.test(text.replace(/\{\w+\}|\b(KB|MB|px)\b/g, ""));

beforeAll(async () => void (await Promise.all(codes.map(load))));
afterEach(() => setLanguage("es"));

it("has a line for each folder, and a folder for each line", () => {
  const folders = Object.keys(import.meta.glob("./*/index.ts")).map((path) => path.split("/")[1]);
  expect(languages.map((l) => l.folder).sort()).toEqual(folders.sort());
});

describe.each(others)("the texts in %s", (code) => {
  const english = new Map(flat("en"));
  const ready = isReady(code);

  it("are the same as in English, no more and no less", () => {
    expect(flat(code).map(([key]) => key).sort()).toEqual([...english.keys()].sort());
  });

  it("have the same variables", () => {
    const wrong = flat(code).filter(([key, text]) => String(allVariables(text)) !== String(allVariables(english.get(key)!)));
    expect(wrong.map(([key]) => key)).toEqual([]);
  });

  it.runIf(ready)("are translated", () => {
    const left = flat(code).filter(([key, text]) => {
      const before = Object.values(forms(english.get(key)!));
      return !SAME[code]?.includes(key) && Object.values(forms(text)).some((f) => before.includes(f) && hasWords(f) && !TERMS.has(f));
    });
    expect(left.map(([key]) => key)).toEqual([]);
  });
});

describe.each(codes)("the plurals in %s", (code) => {
  const used = pluralForms(code);

  it("have the forms that the language needs, and none that it never uses", () => {
    const exist = new Intl.PluralRules(code).resolvedOptions().pluralCategories as string[];
    for (const [key, text] of flat(code)) {
      if (typeof text === "string") continue;
      const given = Object.keys(text);
      expect([...used.keys()].filter((f) => f !== "other" && !given.includes(f)), key).toEqual([]);
      expect(given.filter((f) => !exist.includes(f)), key).toEqual([]);
    }
  });

  // In Brazilian Portuguese 0 and 1 share theirs: "the file" would also be said of none.
  it.runIf(isReady(code))("say the number in a form that several numbers share", () => {
    for (const [key, text] of flat(code)) {
      if (typeof text === "string" || !text.other.includes("{n}")) continue;
      for (const [form, words] of Object.entries(text)) if ((used.get(form)?.length ?? 0) > 1) expect(words, `${key}, ${form}`).toContain("{n}");
    }
  });
});

it.each(codes)("has no text empty or with spaces left over in %s", (code) => {
  for (const [key, text] of flat(code)) for (const f of Object.values(forms(text))) expect(f.trim() === f && f !== "", key).toBe(true);
});

describe("the language of the system", () => {
  it.each<[string[], Code]>([
    [["zh-Hans"], "zh-Hans"],
    [["zh-CN", "en"], "zh-Hans"],
    [["zh-SG"], "zh-Hans"],
    [["zh-Hans-HK"], "zh-Hans"],
    [["zh"], "zh-Hans"],
    [["zh-Hant", "zh-Hans"], "en"],
    [["zh-TW"], "en"],
    [["zh-HK"], "en"],
    [["pt-BR"], "pt-BR"],
    [["pt-PT"], "pt-BR"],
    [["ja-JP"], "ja"],
    [["es-MX"], "es"],
    [["en-GB", "es"], "en"],
    [["de-DE", "ja"], "ja"],
    [["fil-PH", "est"], "en"],
    [[], "en"],
  ])("%j is shown in %s", (wanted, code) => expect(detect(wanted, codes)).toBe(code));

  it("never picks one that isn't ready", () => {
    expect(detect(["ja", "es"], ["en", "es"])).toBe("es");
    expect(detect(["ja"], ["en", "es"])).toBe("en");
  });
});

it("changes to one that has to be loaded, unless another is chosen meanwhile", async () => {
  delete dictionaries.ja;
  setLanguage("en");
  const loading = setLanguage("ja");
  expect(language()).toBe("en");
  await loading;
  expect(language()).toBe("ja");
  delete dictionaries.ja;
  const late = setLanguage("ja");
  setLanguage("es");
  await late;
  expect(language()).toBe("es");
});

it("stretches a text without touching its variables", async () => {
  expect(stretch("Delete {name}")).toMatch(/^\[Dêlêtê \{name\} .+\]$/);
  await setLanguage("pseudo");
  expect(locale()).toBe("en");
  expect(maybe("inspect.bytes", { n: 1234 })).toContain("1,234");
});

describe("maybe", () => {
  it("fills variables and chooses the plural", async () => {
    const test = (one: string, other: string) => ({ test: { many: { one, other } } });
    Object.assign(dictionaries, {
      es: { ...dictionaries.es, ...test("{n} rama en {where}", "{n} ramas en {where}") },
      en: { ...dictionaries.en, ...test("{n} branch in {where}", "{n} branches in {where}") },
      "pt-BR": { ...dictionaries["pt-BR"], ...test("{n} branch em {where}", "{n} branches em {where}") },
      ja: { ...dictionaries.ja, test: { many: { other: "{where} {n}" } } },
    });
    const said = (...ns: number[]) => ns.map((n) => maybe("test.many", { n, where: "$&" }));
    setLanguage("es");
    expect(said(1, 2, 12345, 1e6)).toEqual(["1 rama en $&", "2 ramas en $&", "12.345 ramas en $&", "1.000.000 ramas en $&"]);
    setLanguage("en");
    expect(said(0, 1)).toEqual(["0 branches in $&", "1 branch in $&"]);
    expect(number(12345)).toBe("12,345");
    expect(maybe("test.nothing")).toBeUndefined();
    await setLanguage("pt-BR");
    expect(said(0, 1, 2)).toEqual(["0 branch em $&", "1 branch em $&", "2 branches em $&"]);
    await setLanguage("ja");
    expect(said(1)).toEqual(["$& 1"]);
  });
});
