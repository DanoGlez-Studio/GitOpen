import type { Token } from "./colorize";

export type { Token };
export { languageOf } from "./languages";

/** In UTF-16 units. Bigger files take seconds and are rarely read by a person. */
const MAX_LENGTH = 500_000;
/** Minified code: one line like this can keep the grammar busy for seconds. */
const MAX_LINE = 5_000;
/** Time for one file, loading its language included. A regular expression can get stuck. */
const TIMEOUT = 10_000;
/** Both sides of the last few files. */
const CACHED = 8;

type Result = Token[][] | null;

interface Job {
  text: string;
  lang: string;
  done: (result: Result) => void;
}

const cache = new Map<string, Promise<Result>>();
const waiting: Job[] = [];
let worker: Worker | null = null;
let busy = false;

function tooBig(text: string): boolean {
  if (text.length > MAX_LENGTH) return true;
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    if ((end < 0 ? text.length : end) - start > MAX_LINE) return true;
    if (end < 0) break;
    start = end + 1;
  }
  return false;
}

/**
 * Hand the worker one file at a time: if it fails or gets stuck, only that file
 * is lost. The last one asked for goes first, since it is the one on screen.
 */
function next() {
  if (busy) return;
  const job = waiting.pop();
  if (!job) return;
  busy = true;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const finish = (result: Result, broken: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (broken) {
      worker?.terminate();
      worker = null;
    }
    busy = false;
    job.done(result);
    next();
  };
  try {
    worker ??= new Worker(new URL("./highlight.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<Result>) => finish(data, false);
    worker.onerror = () => finish(null, true);
    worker.onmessageerror = () => finish(null, true);
    timer = setTimeout(() => finish(null, true), TIMEOUT);
    worker.postMessage({ text: job.text, lang: job.lang });
  } catch {
    finish(null, true);
  }
}

/**
 * The colours of a whole file, one entry per line, for both themes. Null when
 * it has to be shown without them: too big, unknown language or any failure.
 * It never rejects. The result is shared, so don't change it.
 */
export function highlight(text: string, lang: string): Promise<Result> {
  if (tooBig(text)) return Promise.resolve(null);
  const key = `${lang}\n${text}`;
  let result = cache.get(key);
  if (!result) {
    result = new Promise<Result>((done) => {
      waiting.push({ text, lang, done });
      next();
    });
  }
  // A map keeps the order of insertion: the first key is the one unused for longest.
  cache.delete(key);
  cache.set(key, result);
  if (cache.size > CACHED) cache.delete(cache.keys().next().value!);
  return result;
}
