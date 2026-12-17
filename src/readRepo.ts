import { api, CommitLog, RepoInfo, StashEntry, SubmoduleInfo, WorkingStatus } from "./api";

export type RepoData = [RepoInfo, CommitLog, WorkingStatus, StashEntry[], SubmoduleInfo[]];

// Kept outside the view: closing a tab doesn't stop a read in progress, so
// opening the same repository again must not pile up another one on top.
const running = new Map<string, Promise<RepoData>>();
const queued = new Map<string, Promise<RepoData>>();

function start(path: string): Promise<RepoData> {
  const read = Promise.all([
    api.repoInfo(path),
    api.commitLog(path),
    api.workingStatus(path),
    api.stashList(path),
    api.submodules(path),
  ]).finally(() => running.delete(path));
  running.set(path, read);
  return read;
}

export const isReading = (path: string) => running.has(path);

/**
 * Read everything the repository view shows, one read at a time per repository.
 * During a read, `fresh` waits for one more that starts after it, shared by
 * everyone who asks meanwhile; otherwise the read in progress is good enough.
 */
export function readRepo(path: string, fresh: boolean): Promise<RepoData> {
  const current = running.get(path);
  if (!current) return start(path);
  if (!fresh) return current;
  let next = queued.get(path);
  if (!next) {
    const again = () => {
      queued.delete(path);
      return start(path);
    };
    next = current.then(again, again);
    queued.set(path, next);
  }
  return next;
}
