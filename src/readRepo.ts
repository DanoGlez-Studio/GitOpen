import { api, RefFilter, RepoInfo, StashEntry, SubmoduleInfo, WorkingStatus } from "./api";
import { History, readHistory } from "./history";

export interface RepoData {
  info: RepoInfo;
  history: History;
  status: WorkingStatus;
  stashes: StashEntry[];
  submodules: SubmoduleInfo[];
  /** State of the references before reading the rest. */
  refs: string;
}

/** What the view that asks has on screen. */
export interface OnScreen {
  last: RepoData | null;
  filter: RefFilter;
  /** Commits that a new reading has to reach, such as the one selected. */
  keep: string[];
}

// Kept outside the view: closing a tab doesn't stop a read in progress, so
// opening the same repository again must not pile up another one on top.
const running = new Map<string, Promise<RepoData>>();
const queued = new Map<string, Promise<RepoData>>();

function withChanges(info: RepoInfo, { staged, unstaged, conflicted }: WorkingStatus): RepoInfo {
  const changedFiles = new Set([...staged, ...unstaged, ...conflicted].map((e) => e.path)).size;
  return changedFiles === info.changedFiles ? info : { ...info, changedFiles };
}

async function readAll(path: string, { last, filter, keep }: OnScreen): Promise<RepoData> {
  // Before the rest: if something moves while reading, the next time it will be another one.
  const refs = await api.refsState(path);
  if (last && last.refs === refs && JSON.stringify(last.history.filter) === JSON.stringify(filter)) {
    // Only files have changed. Reading the history again could take seconds.
    const [status, submodules] = await Promise.all([api.workingStatus(path), api.submodules(path)]);
    return { ...last, info: withChanges(last.info, status), status, submodules };
  }
  const [info, history, status, stashes, submodules] = await Promise.all([
    api.repoInfo(path),
    readHistory(path, filter, keep),
    api.workingStatus(path),
    api.stashList(path),
    api.submodules(path),
  ]);
  return { info: withChanges(info, status), history, status, stashes, submodules, refs };
}

function start(path: string, onScreen: () => OnScreen): Promise<RepoData> {
  const read = readAll(path, onScreen()).finally(() => running.delete(path));
  running.set(path, read);
  return read;
}

export const isReading = (path: string) => running.has(path);

/**
 * Read everything the repository view shows, one read at a time per repository.
 * During a read, `fresh` waits for one more that starts after it, shared by
 * everyone who asks meanwhile; otherwise the read in progress is good enough.
 * If no branch has moved since what is `onScreen`, only the files are read again.
 */
export function readRepo(path: string, fresh: boolean, onScreen: () => OnScreen): Promise<RepoData> {
  const current = running.get(path);
  if (!current) return start(path, onScreen);
  if (!fresh) return current;
  let next = queued.get(path);
  if (!next) {
    const again = () => {
      queued.delete(path);
      return start(path, onScreen);
    };
    next = current.then(again, again);
    queued.set(path, next);
  }
  return next;
}
