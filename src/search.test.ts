import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, CommitBrief } from "./api";
import { canSearch, EMPTY_QUERY, Searcher, SearchState } from "./search";

const query = (message: string) => ({ ...EMPTY_QUERY, message });
const commits = (...ids: string[]) => ids.map((id) => ({ id })) as CommitBrief[];

/** Searches answer only when the test says so. */
function controlled() {
  const pending = new Map<number, (r: { commits: CommitBrief[]; done: boolean } | Error) => void>();
  const events: string[] = [];
  let last = 0;
  vi.spyOn(api, "searchStart").mockImplementation(async (_, q) => (events.push(`start ${q.message}`), ++last));
  vi.spyOn(api, "searchCancel").mockImplementation(async (id) => void events.push(`cancel ${id}`));
  vi.spyOn(api, "searchNext").mockImplementation((id) => new Promise((resolve, reject) => pending.set(id, (r) => (r instanceof Error ? reject(r) : resolve(r)))));
  const give = async (id: number, r: { commits: CommitBrief[]; done: boolean } | Error) => {
    await vi.waitFor(() => expect(pending.has(id)).toBe(true));
    const answer = pending.get(id)!;
    pending.delete(id);
    answer(r);
    await new Promise((r) => setTimeout(r));
  };
  return { events, give };
}

describe("Searcher", () => {
  let state: SearchState;
  let searcher: Searcher;
  const seen = () => [state.phase, ...state.results.map((c) => c.id)];
  beforeEach(() => {
    vi.restoreAllMocks();
    searcher = new Searcher("/repo", (s) => (state = s));
  });

  it("shows the results as they come", async () => {
    const { give } = controlled();
    searcher.run(query("a"));
    expect(seen()).toEqual(["running"]);
    await give(1, { commits: commits("1", "2"), done: false });
    expect(seen()).toEqual(["running", "1", "2"]);
    await give(1, { commits: [], done: false });
    await give(1, { commits: commits("3"), done: true });
    expect(seen()).toEqual(["done", "1", "2", "3"]);
  });

  it("a search never writes over a newer one", async () => {
    const { events, give } = controlled();
    searcher.run(query("old"));
    await give(1, { commits: commits("old 1"), done: false });
    searcher.run(query("new"));
    expect(seen()).toEqual(["running"]);
    await give(1, { commits: commits("old 2"), done: true });
    expect(seen()).toEqual(["running"]);
    await give(2, { commits: commits("new"), done: true });
    expect(seen()).toEqual(["done", "new"]);
    expect(events).toEqual(["start old", "cancel 1", "start new"]);
  });

  it("only starts the last of several in a row", async () => {
    const { events, give } = controlled();
    for (const text of ["a", "b", "c"]) searcher.run(query(text));
    await vi.waitFor(() => expect(events).toContain("start c"));
    const id = events.filter((e) => e.startsWith("start")).length;
    await give(id, { commits: commits("c"), done: true });
    expect(seen()).toEqual(["done", "c"]);
    expect(events[events.length - 1]).toBe("start c");
  });

  it("cancels, and keeps what it found", async () => {
    const { events, give } = controlled();
    searcher.run(query("a"));
    await give(1, { commits: commits("1"), done: false });
    searcher.cancel();
    expect(events).toContain("cancel 1");
    await give(1, { commits: commits("2"), done: false });
    expect(seen()).toEqual(["cancelled", "1"]);
    searcher.cancel();
    expect(events.filter((e) => e === "cancel 1")).toHaveLength(1);
  });

  it("stops git if it was cancelled before it had a number", async () => {
    const { events } = controlled();
    const start = vi.mocked(api.searchStart).getMockImplementation()!;
    vi.mocked(api.searchStart).mockImplementation(async (path, q) => {
      const id = await start(path, q);
      searcher.cancel();
      return id;
    });
    await searcher.run(query("a"));
    expect(events).toEqual(["start a", "cancel 1"]);
    expect(seen()).toEqual(["cancelled"]);
  });

  it("says what failed", async () => {
    const { give } = controlled();
    searcher.run(query("a"));
    await give(1, new Error("boom"));
    expect(state).toMatchObject({ phase: "failed", error: "Error: boom" });
  });
});

it("needs something to look for", () => {
  expect(canSearch({ ...EMPTY_QUERY, regex: true, message: " " })).toBe(false);
  expect(canSearch({ ...EMPTY_QUERY, text: " " })).toBe(true);
  expect(canSearch({ ...EMPTY_QUERY, since: "2024-01-01" })).toBe(true);
});
