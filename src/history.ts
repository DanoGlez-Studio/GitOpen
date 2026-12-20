// The history on screen: the pages read so far, and how to read more of them.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, CommitLog, CommitRow, RefFilter, RepoInfo } from "./api";
import { CommandError } from "./errors";

export interface History {
  /** The ones loaded, from the first. */
  commits: CommitRow[];
  /** How many there are, loaded or not. */
  total: number;
  /** Branches and tags that can't be shown, by their full name. */
  broken: string[];
  refs: string;
  filter: RefFilter;
  /**
   * Position of each loaded commit. Every page goes to the same map, so adding
   * one doesn't go through all of them again; another map means another reading.
   */
  index: Map<string, number>;
}

/** The row of a commit, if it is loaded. */
export function commitOf(history: History | null, id: string | null | undefined): CommitRow | undefined {
  const i = id ? history?.index.get(id) : undefined;
  return i === undefined ? undefined : history?.commits[i];
}

export const lastOf = (history: History | null): CommitRow | undefined => history?.commits[history.commits.length - 1];

function append(history: History, page: CommitLog): History {
  const from = history.commits.length;
  page.commits.forEach((c, i) => history.index.set(c.id, from + i));
  return { ...history, commits: history.commits.concat(page.commits) };
}

const hasChanged = (e: unknown) => e instanceof CommandError && e.code === "historyChanged";

async function nextPage(path: string, h: History): Promise<CommitLog> {
  const page = await api.commitLog(path, h.filter, h.refs, h.commits.length);
  if (page.commits.length === 0) throw new CommandError("historyChanged");
  return page;
}

/** Read the history from the start, up to the commits in `keep` that are still there. */
export async function readHistory(path: string, filter: RefFilter, keep: string[] = []): Promise<History> {
  for (let tries = 1; ; tries++) {
    const page = await api.commitLog(path, filter);
    let history = append({ commits: [], total: page.total, broken: page.broken, refs: page.refs, filter, index: new Map() }, page);
    const missing = keep.filter((id) => !history.index.has(id));
    if (missing.length === 0 || history.commits.length >= history.total) return history;
    try {
      const places = await api.commitPlaces(path, filter, history.refs, missing);
      const last = Math.max(...places.map((p) => p?.index ?? -1));
      while (history.commits.length <= last) history = append(history, await nextPage(path, history));
      return history;
    } catch (e) {
      // It moved while it was being read: again from the start.
      if (!hasChanged(e) || tries === 3) return history;
    }
  }
}

/** The history that is shown, read as it is needed. */
export class HistoryReader {
  current: History | null = null;
  open = true;
  private wanted = -1;
  private running: Promise<void> | null = null;
  /** The reading that failed to go on. */
  private failed: Map<string, number> | null = null;

  /** `reload` reads it again from the start when it has changed, and calls `show`. */
  constructor(
    private path: string,
    private onShow: (history: History) => void,
    private reload: () => Promise<unknown>,
  ) {}

  show(next: History) {
    const now = this.current;
    // The same reading, from before more of it was loaded.
    if (now && now.index === next.index && now.commits.length >= next.commits.length) return;
    this.current = next;
    this.onShow(next);
  }

  /** Load up to a position. Everyone who asks shares the same reading. */
  loadTo(index: number): Promise<void> {
    this.wanted = Math.max(this.wanted, index);
    this.running ??= this.loadWanted().finally(() => {
      this.running = null;
      this.wanted = -1;
    });
    return this.running;
  }

  private async loadWanted() {
    for (let h = this.current; h && this.open && h.commits.length <= Math.min(this.wanted, h.total - 1); h = this.current) {
      const page = await nextPage(this.path, h).catch((e) => {
        if (this.current === h) throw e;
      });
      // With a new reading meanwhile, it goes on from that one.
      if (page && this.current === h) this.show(append(h, page));
    }
  }

  /** Load up to a commit, by id or name. `shown` is false if the graph doesn't have it; null if it doesn't exist. */
  async reach(target: string): Promise<{ id: string; shown: boolean } | null> {
    for (let tries = 1; ; tries++) {
      const h = this.current;
      if (!h) return null;
      try {
        const [place] = await api.commitPlaces(this.path, h.filter, h.refs, [target]);
        if (!place) return null;
        if (place.index === null) return { id: place.id, shown: false };
        await this.loadTo(place.index);
        if (commitOf(this.current, place.id)) return { id: place.id, shown: true };
        // It ended in a new reading, where it may be further down.
        if (tries === 3) return null;
      } catch (e) {
        if (!hasChanged(e) || tries === 3) throw e;
        await this.reload();
      }
    }
  }

  /**
   * Load what the graph is about to need. `onError` gets what failed and how to try
   * again; until then, or a new reading, scrolling doesn't insist.
   */
  async need(index: number, onError: (e: unknown, retry: () => void) => void): Promise<void> {
    const reading = this.current?.index ?? null;
    if (!reading || this.failed === reading) return;
    try {
      await this.loadTo(index);
    } catch (e) {
      if (!this.open) return;
      if (hasChanged(e)) return void (await this.reload());
      if (this.failed === reading) return;
      this.failed = reading;
      onError(e, () => {
        this.failed = null;
        this.need(index, onError);
      });
    }
  }
}

export function useHistory(path: string, reload: () => Promise<unknown>): [History | null, HistoryReader] {
  const [history, setHistory] = useState<History | null>(null);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const reader = useMemo(() => new HistoryReader(path, setHistory, () => reloadRef.current()), [path]);
  useEffect(() => {
    reader.open = true;
    return () => {
      reader.open = false;
    };
  }, [reader]);
  return [history, reader];
}

// --- Filter by branch --------------------------------------------------------

export const ALL_BRANCHES: RefFilter = { only: [], hidden: [] };

export const refName = (branch: string, remote: boolean) => `refs/${remote ? "remotes" : "heads"}/${branch}`;

/** Without the branches that no longer exist, which filter nothing. */
export function activeFilter(filter: RefFilter, info: RepoInfo): RefFilter {
  const names = new Set([...info.localBranches.map((b) => refName(b.name, false)), ...info.remoteBranches.map((b) => refName(b.name, true))]);
  const only = filter.only.filter((r) => names.has(r));
  return { only, hidden: only.length > 0 ? [] : filter.hidden.filter((r) => names.has(r)) };
}

export const isFiltering = ({ only, hidden }: RefFilter) => only.length + hidden.length > 0;
export const isShown = ({ only, hidden }: RefFilter, ref: string) => (only.length > 0 ? only.includes(ref) : !hidden.includes(ref));

export const showRefs = ({ only, hidden }: RefFilter, refs: string[]): RefFilter =>
  only.length > 0 ? { only: [...new Set([...only, ...refs])], hidden } : { only, hidden: hidden.filter((r) => !refs.includes(r)) };

/** Not the only one shown: without any, there would be no filter, and everything would come back. */
export const canHide = ({ only }: RefFilter, ref: string) => only.length !== 1 || only[0] !== ref;

export function hideRefs({ only, hidden }: RefFilter, refs: string[]): RefFilter {
  if (only.length === 0) return { only, hidden: [...new Set([...hidden, ...refs])] };
  const rest = only.filter((r) => !refs.includes(r));
  return { only: rest.length > 0 ? rest : only, hidden };
}
