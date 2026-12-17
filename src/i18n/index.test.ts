import { afterEach, describe, expect, it } from "vitest";
import { dictionaries, maybe, number, setLanguage, Text } from ".";

const flat = (lang: "es" | "en") =>
  Object.entries(dictionaries[lang]).flatMap(([area, texts]) => Object.entries(texts).map(([name, text]) => [`${area}.${name}`, text] as const));
const forms = (text: Text) => (typeof text === "string" ? [text] : [text.one, text.other]);
const variables = (text: Text) => [...new Set(forms(text).flatMap((f) => f.match(/\{\w+\}/g) ?? []))].sort();

afterEach(() => setLanguage("es"));

describe("texts", () => {
  const english = new Map(flat("en"));

  it("has the same texts in both languages", () => {
    expect([...english.keys()].sort()).toEqual(flat("es").map(([key]) => key).sort());
  });

  it.each(flat("es"))("%s has the same variables", (key, text) => {
    expect(variables(english.get(key)!)).toEqual(variables(text));
  });

  it("has none empty or with spaces left over", () => {
    for (const [key, text] of [...flat("es"), ...english]) for (const f of forms(text)) expect(f.trim() === f && f !== "", key).toBe(true);
  });
});

describe("maybe", () => {
  it("fills variables and chooses the plural", () => {
    dictionaries.es = { ...dictionaries.es, test: { many: { one: "{n} rama en {where}", other: "{n} ramas en {where}" } } };
    dictionaries.en = { ...dictionaries.en, test: { many: { one: "{n} branch in {where}", other: "{n} branches in {where}" } } };
    setLanguage("es");
    expect([1, 2, 12345].map((n) => maybe("test.many", { n, where: "$&" }))).toEqual(["1 rama en $&", "2 ramas en $&", "12.345 ramas en $&"]);
    setLanguage("en");
    expect([0, 1].map((n) => maybe("test.many", { n, where: "x" }))).toEqual(["0 branches in x", "1 branch in x"]);
    expect(number(12345)).toBe("12,345");
    expect(maybe("test.nothing")).toBeUndefined();
  });
});
