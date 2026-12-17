// The search of the palette: what is typed doesn't need to be exact, nor in one piece.

const LATIN = /^[\x20-\x7e]*$/;

/** Without capitals or accents. */
export const fold = (text: string) => (LATIN.test(text) ? text.toLowerCase() : text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase());

const isBreak = (text: string, i: number) => i === 0 || " /-_.:#@()\\".includes(text[i - 1]);

/** Where a word fits in a text, and how well. Null if it doesn't. `loose` lets letters in between. */
function fit(word: string, text: string, loose: boolean): { score: number; at: number[] } | null {
  let best = -1;
  let score = 0;
  for (let i = text.indexOf(word), tries = 0; i >= 0 && tries < 8; i = text.indexOf(word, i + 1), tries++) {
    const s = 60 + (i === 0 ? 30 : isBreak(text, i) ? 22 : 0) + (i + word.length === text.length || isBreak(text, i + word.length + 1) ? 6 : 0) - Math.min(i, 40) * 0.15;
    if (s > score) [score, best] = [s, i];
  }
  if (best >= 0) return { score: score + Math.min(word.length, 20), at: Array.from(word, (_, n) => best + n) };
  if (!loose || word.length < 2) return null;

  // The letters in order, each one preferably where a word starts or right after the one before.
  const at: number[] = [];
  let from = 0;
  score = 0;
  for (const letter of word) {
    let i = text.indexOf(letter, from);
    if (i < 0) return null;
    if (at.length === 0 || i !== from) {
      for (let next = i; next >= 0; next = text.indexOf(letter, next + 1)) {
        if (isBreak(text, next) && canFit(word, at.length + 1, text, next + 1)) {
          i = next;
          break;
        }
      }
    }
    score += isBreak(text, i) ? 8 : at.length > 0 && i === from ? 5 : -2;
    at.push(i);
    from = i + 1;
  }
  // Letters scattered at random say nothing.
  return score > word.length ? { score: Math.min(score, 45), at } : null;
}

function canFit(word: string, from: number, text: string, at: number): boolean {
  for (let n = from; n < word.length; n++) {
    at = text.indexOf(word[n], at) + 1;
    if (at === 0) return false;
  }
  return true;
}

export const words = (query: string) => fold(query).split(/\s+/).filter(Boolean);

/** How well a folded text answers every word, or 0 if one is missing. The shorter of two goes first. */
export function score(query: string[], text: string, loose = true): number {
  let total = 0;
  for (const word of query) {
    const found = fit(word, text, loose);
    if (!found) return 0;
    total += found.score;
  }
  return query.length ? Math.max(1, total / query.length - Math.min(text.length, 80) * 0.08) : 1;
}

/** The letters to stand out in a text: alternating what isn't found and what is. */
export function marks(query: string[], text: string): string[] {
  const folded = fold(text);
  // Some letters take up another length once folded, and the places wouldn't match.
  if (folded.length !== text.length) return [text];
  const hit = new Set(query.flatMap((word) => fit(word, folded, true)?.at ?? []));
  const parts: string[] = [""];
  for (let i = 0; i < text.length; i++) {
    if (hit.has(i) !== (parts.length % 2 === 0)) parts.push("");
    parts[parts.length - 1] += text[i];
  }
  return parts;
}
