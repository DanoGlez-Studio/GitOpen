import { describe, expect, it } from "vitest";
import { changedWords, Range } from "./words";

/** The text of each changed range, which reads better than offsets. */
function marked(oldText: string, newText: string) {
  const words = changedWords(oldText, newText);
  const cut = (text: string, ranges: Range[]) => ranges.map(([start, end]) => text.slice(start, end));
  return words && [cut(oldText, words.old), cut(newText, words.new)];
}

describe("changedWords", () => {
  it.each<[string, string, string, string[], string[]]>([
    ["equal lines", "let a = 1;", "let a = 1;", [], []],
    ["one word", "let total = a;", "let sum = a;", ["total"], ["sum"]],
    ["whole words, not letters", "const value = read();", "const values = read();", ["value"], ["values"]],
    ["an insertion", "call(first);", "call(first, second);", [], [", second"]],
    ["two separate spots", "if (a > 1) return left;", "if (b > 1) return right;", ["a", "left"], ["b", "right"]],
    ["a moved word", "alpha beta gamma delta", "beta gamma delta alpha", ["alpha "], [" alpha"]],
    ["a repeated word", "a a a", "a a", [" a"], []],
    ["only indentation", "  return x;", "    return x;", ["  "], ["    "]],
    ["only a line ending", "return x;\r", "return x;", ["\r"], []],
    ["only spaces", "", "  ", [], ["  "]],
    ["accents", "el camión rojo", "el camión rojo", ["camión"], ["camión"]],
    ["text without spaces", "今日は天気がいい", "今日は天気が悪い", ["い"], ["悪"]],
  ])("%s", (_, before, after, removed, added) => expect(marked(before, after)).toEqual([removed, added]));

  it("gives sorted offsets", () =>
    expect(changedWords("let total = a;", "let sum = a;")).toEqual({ old: [[4, 9]], new: [[4, 7]] }));

  it.each([
    // Both start with the same half of a surrogate pair.
    ["surrogate pairs", "ready 😀 now", "ready 😁 now", "😀", "😁"],
    ["skin tones", "ready 👍🏻 now", "ready 👍🏿 now", "👍🏻", "👍🏿"],
    ["joined emoji", "ready 👩‍💻 now", "ready 👩‍🚀 now", "👩‍💻", "👩‍🚀"],
    ["flags", "ready 🇪🇸 now", "ready 🇪🇺 now", "🇪🇸", "🇪🇺"],
  ])("doesn't split %s", (_, before, after, removed, added) =>
    expect(marked(before, after)).toEqual([[removed], [added]]),
  );

  it.each([
    ["unrelated lines", "const a = one(two);", "return three.four(five);"],
    ["lines that only share spaces", "one two three four", "five six seven eight"],
    ["the same words in reverse", "one two three four five six", "six five four three two one"],
    ["an empty line", "", "return x;"],
  ])("says nothing about %s", (_, before, after) => expect(changedWords(before, after)).toBeNull());

  it("doesn't compare huge lines", () => {
    const long = "word ".repeat(400_000);
    expect(changedWords(`${long}a`, `${long}b`)).toBeNull();
    // Below the length limit, but with too many tokens that differ in the middle.
    const commas = Array.from({ length: 1200 }, (_, i) => i).join(",");
    expect(changedWords(`a${commas}b`, `c${commas}d`)).toBeNull();
  });
});
