import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api, PullList } from "./api";
import { CommandError } from "./errors";
import type { RemotePage } from "./forge";

export interface Pulls {
  /** The last ones read, even if reading them again failed. */
  list: PullList | null;
  error: CommandError | null;
  loading: boolean;
  /** When they were last asked for. */
  at: number;
}

const MINUTE = 60_000;
const EVERY = 3 * MINUTE;
/** After "too many requests", asking again only makes it last longer. */
const REST = 15 * MINUTE;

const NONE: Pulls = { list: null, error: null, loading: false, at: 0 };
// By repository and kept outside the views, so a tab opens with what is known, and an
// answer that comes late can't end up in another repository.
const known = new Map<string, Pulls>();
const again = new Set<string>();
const listeners = new Set<() => void>();

const keyOf = (f: RemotePage) => `${f.service} ${f.host}/${f.repo}`.toLowerCase();
const stateOf = (key: string | null) => (key === null ? NONE : known.get(key) ?? NONE);

function set(key: string, change: Partial<Pulls>) {
  known.set(key, { ...stateOf(key), ...change });
  listeners.forEach((l) => l());
}

const resting = ({ error, at }: Pulls) => error?.code === "forgeRateLimited" && Date.now() - at < REST;

/** One at a time for each repository. Asking meanwhile means once more afterwards. */
async function read(forge: RemotePage): Promise<void> {
  const key = keyOf(forge);
  if (stateOf(key).loading) return void again.add(key);
  set(key, { loading: true });
  try {
    set(key, { list: await api.pullRequests(forge), error: null });
  } catch (e) {
    set(key, { error: CommandError.from(e) });
  }
  set(key, { loading: false, at: Date.now() });
  if (again.delete(key) && !resting(stateOf(key))) await read(forge);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/**
 * The open pull requests of a repository, kept up to date while the window is in
 * front. Null reads nothing. `refresh(true)` asks even if the service said to wait.
 */
export function usePulls(forge: RemotePage | null): Pulls & { refresh: (force?: boolean) => void } {
  const key = forge && keyOf(forge);
  const state = useSyncExternalStore(subscribe, () => stateOf(key));
  // `forge` is another object each time the repository is read: its key says if it is another one.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const refresh = useCallback((force = false) => void (forge && (force || !resting(stateOf(key))) && read(forge)), [key]);

  useEffect(() => {
    if (key === null) return;
    const ifOlder = (age: number) => {
      const { at, loading } = stateOf(key);
      if (!loading && Date.now() - at >= age) refresh();
    };
    // Going back and forth between tabs doesn't ask each time.
    ifOlder(MINUTE / 2);
    const timer = setInterval(() => document.hasFocus() && ifOlder(EVERY), MINUTE / 2);
    // Back from the terminal, where they may have just signed in.
    const onFocus = () => ifOlder(stateOf(key).error ? MINUTE / 12 : EVERY);
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [key, refresh]);

  return { ...state, refresh };
}
