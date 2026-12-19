import { useCallback, useEffect, useRef, useState } from "react";
import { api, RefFilter, RepoInfo, StashEntry, SubmoduleFollow, SubmoduleInfo, Task, UndoInfo, WorkingStatus } from "../api";
import { Turn } from "../commands/turn";
import { splitError, ToastOptions, useStored, useUI } from "../components/ui";
import { CommandError } from "../errors";
import { activeFilter, ALL_BRANCHES, commitOf, History, isFiltering, lastOf, useHistory } from "../history";
import { HOSTS } from "../hosts";
import { t } from "../i18n";
import { noteLeft } from "../components/Lfs";
import { notifyAway } from "../notify";
import { follow, inBackground, isCancelled, isInBackground, useOperation } from "../operations";
import { isReading, OnScreen, readRepo, RepoData } from "../readRepo";
import { undoLabel } from "../undo";
import type { View } from "./useView";

export const isFollow = (v: unknown): v is SubmoduleFollow => typeof v === "object" && v !== null && "warnings" in v && "updated" in v;

/** What an error message looks like as a toast: the explanation, then git's own words. */
export function errorToast(error: unknown, openRepo?: (path: string) => void): ToastOptions {
  const { note, detail } = splitError(String(error));
  const used = error instanceof CommandError && error.code === "branchInUse" ? error.params.path : null;
  return {
    text: note ?? undefined,
    detail: detail ?? undefined,
    actions: used && openRepo ? [{ label: t("worktrees.openThat"), primary: true, onClick: () => openRepo(used) }] : undefined,
  };
}

interface RunOptions {
  /** Shown next to the toolbar while it runs. */
  label?: string;
  /** Title of the toast if it fails. */
  failure?: string;
}

/** Commits that a fetch or pull brought, and where they are. */
interface News {
  ids: string[];
  text: string;
}

interface RepoRead {
  info: RepoInfo;
  log: History;
}

// Toasts outlive the view that showed them, since each tab mounts its own: they
// find the one on screen by its repository.
const undoFromToast = new Map<string, (id: number) => void>();

interface Props {
  path: string;
  view: View;
  /** `lane`: graph lane of the current commit, for the color of the tab. */
  onLoaded: (info: RepoInfo, lane: number | undefined) => void;
  onOpenRepo: (path: string) => void;
}

/** Reading a repository and keeping it up to date, and running what changes it. */
export function useRepoData({ path, view, onLoaded, onOpenRepo }: Props) {
  const { selected, query, graphView } = view;
  const ui = useUI();
  const [info, setInfo] = useState<RepoInfo | null>(null);
  const [status, setStatus] = useState<WorkingStatus | null>(null);
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [submodules, setSubmodules] = useState<SubmoduleInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [undoInfo, setUndoInfo] = useState<UndoInfo | null>(null);
  const [version, setVersion] = useState(0);
  const [working, setWorking] = useState<string | null>(null);
  const operation = useOperation(path);
  const busy = working ?? operation?.label ?? null;
  const [turn] = useState(() => new Turn());
  const busyRef = useRef(busy);
  busyRef.current = busy;
  // Known at once, without waiting for the view to be drawn: two key presses may come before.
  const setBusy = useCallback((label: string | null) => {
    busyRef.current = label;
    setWorking(label);
    // The next one can start: by now, what is on screen is up to date.
    if (label === null) turn.release();
  }, [turn]);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const statusKey = useRef("");
  const [fresh, setFresh] = useState<string[]>([]);
  const [log, reader] = useHistory(path, () => load());
  const data = useRef<RepoData | null>(null);
  const read = (): RepoRead | null => data.current && reader.current && { info: data.current.info, log: reader.current };
  const [refFilter, setRefFilter] = useStored<RefFilter>(`gitopen.graph.${path}`, ALL_BRANCHES);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Read what can be undone now, and say if it is something new. */
  const lastUndo = useRef(0);
  const readUndo = useCallback(async () => {
    const info = await api.undoLast(path).catch(() => null);
    if (mounted.current) setUndoInfo(info);
    const isNew = !!info && info.id > lastUndo.current;
    if (isNew) lastUndo.current = info.id;
    return isNew ? info : null;
  }, [path]);

  const onScreen = useRef<() => OnScreen>(null!);
  onScreen.current = () => ({
    last: data.current,
    filter: refFilter,
    // What is on screen and selected; while searching, everything that was being searched.
    keep: [graphView.current.id, selected, query && lastOf(reader.current)?.id].filter((id): id is string => !!id && !!commitOf(reader.current, id)),
  });

  const load = useCallback(async (fresh = true) => {
    readUndo();
    try {
      const now = await readRepo(path, fresh, () => onScreen.current());
      // The tab was closed while reading: don't bring it back.
      if (!mounted.current) return false;
      data.current = now;
      setInfo(now.info);
      reader.show(now.history);
      setStatus(now.status);
      statusKey.current = JSON.stringify(now.status);
      setStashes(now.stashes);
      setSubmodules(now.submodules);
      setError(null);
      setVersion((v) => v + 1);
      onLoadedRef.current(now.info, commitOf(now.history, now.info.headTarget)?.graph.color);
      return true;
    } catch (e) {
      if (mounted.current) setError(String(e));
      return false;
    }
  }, [path, readUndo, reader]);

  useEffect(() => {
    load(false);
  }, [load]);

  /**
   * Reload, and find out which commits the remote branches have that they didn't in `before`.
   * Null if there are none; undefined if there is no telling (the reload failed, or the tab was closed).
   */
  const loadNews = useCallback(async (before: RepoRead | null): Promise<News | null | undefined> => {
    const done = await load();
    const after = read();
    if (!done || !before || !after) return undefined;
    const heads = new Map(before.info.remoteBranches.map((b) => [b.name, b.target]));
    const moved = after.info.remoteBranches.filter((b) => heads.get(b.name) !== b.target);
    // From the new heads back to what was there. A merge or a rebase made by the pull stays out: it is ours.
    const known = before.log.index;
    const oldest = before.log.commits.length < before.log.total ? lastOf(before.log)?.time ?? 0 : 0;
    const found = new Set<string>();
    const queue = moved.map((b) => b.target);
    for (let id = queue.pop(); id; id = queue.pop()) {
      const c = commitOf(after.log, id);
      // Older than anything read before: it was beyond the limit of the history, not new.
      if (!c || known.has(id) || found.has(id) || (c.time !== null && c.time < oldest)) continue;
      found.add(id);
      queue.push(...c.parents);
    }
    // They may be in a branch that the graph doesn't show.
    if (found.size === 0) return moved.length > 0 && isFiltering(after.log.filter) ? undefined : null;
    const place = after.log.index;
    const ids = [...found].sort((a, b) => place.get(a)! - place.get(b)!);
    setFresh(ids);
    return { ids, text: t("repo.newCommits", { n: ids.length, where: moved.length === 1 ? moved[0].name : t("repo.severalBranches", { count: moved.length }) }) };
  }, [load]);

  // Only the moment they arrive: scrolling must not play it again.
  useEffect(() => {
    if (fresh.length === 0) return;
    const t = setTimeout(() => setFresh([]), 700);
    return () => clearTimeout(t);
  }, [fresh]);

  // Pick up changes made elsewhere (editor, terminal): on focus, and every few
  // seconds while the window is in front.
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    // One check at a time: in a slow repository they would pile up.
    let checking = false;
    const timer = setInterval(async () => {
      if (!document.hasFocus() || busy || checking || isReading(path)) return;
      checking = true;
      try {
        const s = await api.workingStatus(path);
        const key = JSON.stringify(s);
        // Also a branch moved in a terminal, or in another worktree.
        if (key !== statusKey.current || (data.current && (await api.refsState(path)) !== data.current.refs)) load();
      } catch {
        /* the full load reports errors */
      } finally {
        checking = false;
      }
    }, 3000);
    return () => {
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [load, path, busy]);

  // Fetch in the background every few minutes (Settings › Fetch automático).
  // Failures stay quiet: a missing credential should not raise a toast every time.
  const lastFetch = useRef(Date.now());
  const hasRemotes = (info?.remotes.length ?? 0) > 0;
  useEffect(() => {
    if (!hasRemotes) return;
    const timer = setInterval(async () => {
      const minutes = Number(localStorage.getItem("gitopen.autoFetchMinutes") ?? "10");
      if (!minutes || busyRef.current || isInBackground(path) || Date.now() - lastFetch.current < minutes * 60_000) return;
      lastFetch.current = Date.now();
      const before = read();
      try {
        await inBackground(path, (task) => api.fetch(path, task));
        const news = await loadNews(before);
        if (news && mounted.current) ui.toast(news.text, "info", { text: t("repo.byAutoFetch") });
      } catch {
        /* try again next time */
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [hasRemotes, path, loadNews, ui]);

  // One started here before leaving the tab and coming back: who started it can't reload this view.
  const left = operation !== null && working === null;
  const wasLeft = useRef(left);
  useEffect(() => {
    if (wasLeft.current && !left) load();
    wasLeft.current = left;
  }, [left, load]);

  /** How something the user started ended: a toast, and a notification if they are elsewhere. */
  const tell = useCallback(
    (title: string, kind: "success" | "error", options?: ToastOptions) => {
      ui.toast(title, kind, options);
      const repo = data.current?.info.name;
      notifyAway(title, [repo, options?.text].filter((x) => typeof x === "string").join("\n"));
    },
    [ui],
  );

  /** Say which submodules moved with the repository, and which could not. */
  const noteSubmodules = useCallback(
    ({ updated, warnings, notes, lfs }: SubmoduleFollow, where = path) => {
      if (notes.length > 0) ui.toast(t("repo.doneBut"), "warn", { text: notes.map((n) => String(CommandError.from(n))).join("\n\n") });
      if (lfs) noteLeft(ui, where, lfs).then(() => load());
      if (updated.length === 1) ui.toast(t("repo.submoduleUpdated", { name: updated[0] }));
      if (updated.length > 1) ui.toast(t("repo.submodulesUpdated", { count: updated.length }));
      if (warnings.length > 0) ui.toast(t("repo.submodulesNotUpdated"), "warn", { text: warnings.map((w) => String(CommandError.from(w))).join("\n\n") });
    },
    [ui, path, load],
  );

  const undoAction = (undo: UndoInfo | null) =>
    undo
      ? [{
          label: t("repo.undo"),
          onClick: () => (undoFromToast.get(path) ?? (() => ui.toast(t("repo.backToTabUndo"))))(undo.id),
        }]
      : undefined;

  const openRepo = useRef(onOpenRepo);
  openRepo.current = onOpenRepo;

  /** Run a Git action: busy state, a toast on failure (or success), then reload. */
  const run = useCallback(
    async (fn: () => Promise<unknown>, success?: string, { label = t("repo.working"), failure = t("repo.failed") }: RunOptions = {}) => {
      setBusy(label);
      try {
        const result = await fn();
        const undo = await readUndo();
        if (success) tell(success, "success", { actions: undoAction(undo) });
        if (isFollow(result)) noteSubmodules(result);
        return true;
      } catch (e) {
        if (isCancelled(e)) ui.toast(t("sync.cancelled"));
        else tell(failure, "error", errorToast(e, openRepo.current));
        return false;
      } finally {
        // Busy until what is on screen is what there is now: with what was there before, it could be done twice.
        setBusy(t("repo.reading"));
        await load();
        setBusy(null);
      }
    },
    [ui, load, noteSubmodules, readUndo, setBusy, tell],
  );

  /** `run` for what waits for a remote: with its progress, and it can be cancelled. */
  const runRemote = (work: (task: Task) => Promise<unknown>, success: string, label: string) => run(() => follow(path, label, work), success, { label });

  /** `runRemote` for what changes the remote, which may have received it before it was cancelled. */
  const runPush = (work: (task: Task) => Promise<unknown>, success: string, label: string) =>
    runRemote(
      (task) =>
        work(task).catch((e) => {
          if (isCancelled(e)) {
            ui.toast(t("sync.mayHaveArrived"), "warn");
            inBackground(path, (task) => api.fetch(path, task)).then(() => load(), () => {});
          }
          throw e;
        }),
      success,
      label,
    );

  const undo = async (info: UndoInfo) => {
    if (
      info.pushed &&
      !(await ui.confirm({
        title: t("repo.undoAsk", { action: undoLabel(info) }),
        message: t("repo.undoPushed"),
        confirm: t("repo.undoHere"),
      }))
    )
      return;
    const done = await run(() => api.undoRun(path, info.id), undefined, { label: t("repo.undoing"), failure: t("repo.undoFailed") });
    if (done) ui.toast(t("repo.undone", { action: undoLabel(info) }), "success");
  };
  useEffect(() => {
    undoFromToast.set(path, (id) => {
      if (busyRef.current) ui.toast(t("repo.waitBusy"));
      else if (undoInfo?.id !== id) ui.toast(t("repo.undoNotLast"));
      else undo(undoInfo);
    });
    return () => void undoFromToast.delete(path);
  });

  const head = info?.localBranches.find((b) => b.isHead) ?? null;
  const headName = info?.head ?? "HEAD";
  const remoteName = info?.remotes.length === 1 ? info.remotes[0] : t("repo.theRemotes");
  const [hosts] = useStored(...HOSTS);
  const filter = info ? activeFilter(refFilter, info) : ALL_BRANCHES;
  const wipFiles = status ? status.staged.length + status.unstaged.length + status.conflicted.length : 0;

  return {
    path, ui, info, status, stashes, submodules, error, version, log, reader, data, mounted, fresh, undoInfo, filter, setRefFilter, refFilter,
    busy, busyRef, turn, operation, setBusy, hasRemotes, head, headName, remoteName, hosts, wipFiles,
    read, load, loadNews, readUndo, tell, noteSubmodules, undoAction, run, runRemote, runPush, undo,
  };
}

export type Repo = ReturnType<typeof useRepoData>;
