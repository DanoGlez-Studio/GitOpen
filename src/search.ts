// A search in the whole history. Git finds the commits little by little, and
// each batch is asked for when the one before has arrived.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, CommitBrief, SearchQuery } from "./api";

export const EMPTY_QUERY: SearchQuery = { message: "", author: "", since: "", until: "", file: "", text: "", regex: false };

/** Whether there is something to look for. */
export const canSearch = (q: SearchQuery) => [q.message, q.author, q.since, q.until, q.file].some((v) => v.trim() !== "") || q.text !== "";

export type SearchPhase = "idle" | "running" | "done" | "cancelled" | "failed";

export interface SearchState {
  phase: SearchPhase;
  results: CommitBrief[];
  error: string | null;
}

const IDLE: SearchState = { phase: "idle", results: [], error: null };

export class Searcher {
  /** Changes with each search and each cancel: whatever comes from an earlier one is thrown away. */
  private turn = 0;
  private id: number | null = null;
  private results: CommitBrief[] = [];
  private running = false;
  private started: Promise<unknown> = Promise.resolve();

  constructor(
    private path: string,
    private show: (state: SearchState) => void,
  ) {}

  private stop() {
    this.turn++;
    this.running = false;
    if (this.id !== null) api.searchCancel(this.id).catch(() => {});
    this.id = null;
  }

  async run(query: SearchQuery): Promise<void> {
    this.stop();
    const turn = this.turn;
    const current = () => turn === this.turn;
    this.running = true;
    this.results = [];
    this.show({ phase: "running", results: [], error: null });
    // One after another: the repository keeps the last search that starts, and that has to be the newest.
    const start = this.started.then(() => (current() ? api.searchStart(this.path, query) : null));
    this.started = start.catch(() => {});
    try {
      const id = await start;
      if (id === null) return;
      if (!current()) return void api.searchCancel(id).catch(() => {});
      this.id = id;
      for (let done = false; !done; ) {
        const found = await api.searchNext(id);
        if (!current()) return;
        done = found.done;
        if (done) {
          this.running = false;
          this.id = null;
        }
        if (found.commits.length > 0) this.results = this.results.concat(found.commits);
        if (found.commits.length > 0 || done) this.show({ phase: done ? "done" : "running", results: this.results, error: null });
      }
    } catch (e) {
      if (!current()) return;
      this.stop();
      this.show({ phase: "failed", results: this.results, error: String(e) });
    }
  }

  /** Stop, and keep what it has found. */
  cancel() {
    if (!this.running) return;
    this.stop();
    this.show({ phase: "cancelled", results: this.results, error: null });
  }

  clear() {
    this.stop();
    this.results = [];
    this.show(IDLE);
  }
}

/** The advanced search of a repository. It is kept while its tab is in front, so going to a result doesn't lose the rest. */
export function useSearch(path: string) {
  const [query, setQuery] = useState(EMPTY_QUERY);
  const [state, setState] = useState(IDLE);
  const scroll = useRef(0);
  const searcher = useMemo(() => new Searcher(path, setState), [path]);
  useEffect(() => () => searcher.cancel(), [searcher]);
  return {
    ...state,
    query,
    setQuery,
    /** Where its list is scrolled to. */
    scroll,
    run: () => {
      scroll.current = 0;
      searcher.run(query);
    },
    cancel: () => searcher.cancel(),
    clear: () => {
      setQuery(EMPTY_QUERY);
      searcher.clear();
    },
  };
}

export type Search = ReturnType<typeof useSearch>;
