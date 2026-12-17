/** Start and end (excluded) in UTF-16 units, as `slice` takes them. */
export type Range = [start: number, end: number];

/** Longer lines are data or minified code, where the changed words say little. */
const MAX_LENGTH = 10_000;
/** Size of the comparison table: 500 tokens on each side, once the equal ends are gone. */
const MAX_CELLS = 250_000;
/**
 * How much of both lines must be equal, from 0 to 1 and without counting spaces.
 * Below this they are two different lines that happen to be side by side, and
 * marking nearly all of both only adds noise.
 */
const MIN_SIMILARITY = 0.4;

// Scripts written without spaces go character by character: otherwise a whole
// sentence would be one word. Accents, emoji modifiers and joiners stay with
// the character they change, so that no range cuts a visible character.
const TOKEN =
  /\s+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]\p{M}*|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{N}\p{M}_])+|\p{RI}{2}|[^](?:[\p{M}\p{EMod}]|‍[^])*/gu;

const tokenize = (text: string): string[] => text.match(TOKEN) ?? [];

/** Spaces weigh nothing: two lines aren't alike for having them in the same places. */
const weight = (token: string) => (/^\s/.test(token) ? 0 : token.length);

const totalWeight = (tokens: string[]) => tokens.reduce((sum, token) => sum + weight(token), 0);

/** The most that two stretches can have in common, whatever the order of their words. */
function sharedWeight(a: string[], b: string[]): number {
  const left = new Map<string, number>();
  for (const token of a) left.set(token, (left.get(token) ?? 0) + 1);
  let shared = 0;
  for (const token of b) {
    const count = left.get(token);
    if (!count) continue;
    left.set(token, count - 1);
    shared += weight(token);
  }
  return shared;
}

/** Mark in `keptA` and `keptB` the tokens of the heaviest common subsequence, and return its weight. */
function commonWeight(a: string[], b: string[], keptA: boolean[], keptB: boolean[]): number {
  const width = b.length + 1;
  // best[i * width + j]: what is in common from a[i] and b[j] to the end. The
  // weight goes above the low 10 bits, which count tokens: between two equal
  // weights, the one that also keeps the spaces wins. MAX_CELLS leaves no room
  // for more than 500 tokens in common.
  const best = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    const own = (weight(a[i]) << 10) + 1;
    for (let j = b.length - 1; j >= 0; j--) {
      const at = i * width + j;
      best[at] = a[i] === b[j] ? best[at + width + 1] + own : Math.max(best[at + width], best[at + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const at = i * width + j;
    if (a[i] === b[j]) keptA[i++] = keptB[j++] = true;
    else if (best[at + width] >= best[at + 1]) i++;
    else j++;
  }
  return best[0] >>> 10;
}

/** The stretches of `tokens` that aren't kept, with the ones that touch joined. */
function changedRanges(tokens: string[], kept: boolean[], offset: number): Range[] {
  const ranges: Range[] = [];
  let start = offset;
  tokens.forEach((token, i) => {
    const end = start + token.length;
    if (!kept[i]) {
      const last = ranges[ranges.length - 1];
      if (last && last[1] === start) last[1] = end;
      else ranges.push([start, end]);
    }
    start = end;
  });
  return ranges;
}

/**
 * The words that differ between two versions of a line, sorted and merged.
 * Null when marking them wouldn't help: the lines have little in common, or
 * they are too long to compare quickly.
 */
export function changedWords(oldText: string, newText: string): { old: Range[]; new: Range[] } | null {
  if (oldText.length > MAX_LENGTH || newText.length > MAX_LENGTH) return null;
  const a = tokenize(oldText);
  const b = tokenize(newText);

  // Most edits touch one spot, so the equal ends save nearly all of the work.
  const shortest = Math.min(a.length, b.length);
  let head = 0;
  while (head < shortest && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < shortest - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const ends = totalWeight(a) - totalWeight(midA);
  const total = totalWeight(a) + totalWeight(b);
  const alike = (common: number) => total === 0 || (2 * (ends + common)) / total >= MIN_SIMILARITY;

  // Cheap check first: in a rewritten block most pairs are discarded here.
  if (!alike(sharedWeight(midA, midB)) || midA.length * midB.length > MAX_CELLS) return null;
  const keptA = midA.map(() => false);
  const keptB = midB.map(() => false);
  if (!alike(commonWeight(midA, midB, keptA, keptB))) return null;

  const offset = a.slice(0, head).join("").length;
  return { old: changedRanges(midA, keptA, offset), new: changedRanges(midB, keptB, offset) };
}
