import { CSSProperties, lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, BranchInfo, CommitRow, MergeMethod, NewPull, PullDetail, PullMode, PullRequest, RefFilter, RefLabel, RepoInfo, StashEntry, StashFile, StatusEntry, SubmoduleFollow, SubmoduleInfo, Task, UndoInfo, WorkingStatus, Worktree } from "../api";
import { CompareTarget, branchRef, headRef, tagRef } from "../compare";
import { STATE_TEXT } from "../conflict";
import { CommandError } from "../errors";
import { commitWebUrl, isTrusted, RequestPage, requestFor, requestsHome } from "../forge";
import { activeFilter, ALL_BRANCHES, canHide, commitOf, hideRefs, History, isFiltering, isShown, lastOf, refName, showRefs, useHistory } from "../history";
import { HOSTS } from "../hosts";
import { t, tx } from "../i18n";
import { notifyAway } from "../notify";
import { cancelOperation, follow, inBackground, isCancelled, isInBackground, useOperation } from "../operations";
import { EMPTY_QUERY, useSearch } from "../search";
import { checkoutName, pullRef, pullsByBranch, pushTarget, remoteOf, targetsFor } from "../pulls";
import { undoLabel } from "../undo";
import { usePulls } from "../usePulls";
import { isReading, OnScreen, readRepo, RepoData } from "../readRepo";
import { useWorktrees } from "../worktrees";
import { ActivityView } from "./ActivityView";
import { CommitGraph, GraphView, WIP } from "./CommitGraph";
import { repoNameFromUrl } from "./CloneDialog";
import { CommitPanel, PanelSkeleton } from "./CommitPanel";
import { ComparePanel, CompareView, useComparison } from "./CompareView";
import { DiffTarget, DiffView, inHistory } from "./DiffView";
import { FileTab, FileView } from "./FileView";
import { GraphFilter } from "./GraphFilter";
import { CreatePullDialog, MergePullDialog } from "./PullDialogs";
import { PullPanel } from "./PullPanel";
import { PullSection } from "./PullSection";
import { RebaseDialog } from "./RebaseDialog";
import { SearchView } from "./SearchView";
import { Sidebar, SidebarSkeleton } from "./Sidebar";
import { restoreLabel, StashPanel } from "./StashPanel";
import { Icon } from "./icons";
import { Toolbar } from "./Toolbar";
import { below, Button, EmptyState, ErrorState, MenuEntry, MenuPoint, modKey, Resizer, Skeleton, SkeletonLines, splitError, ToastOptions, useMedia, useStored, useUI } from "./ui";
import { WorkingPanel } from "./WorkingPanel";
import { useWorktreeActions } from "./Worktrees";

// CodeMirror is only loaded when there is a conflict to resolve.
const ConflictEditor = lazy(() => import("./ConflictEditor"));

const isFollow = (v: unknown): v is SubmoduleFollow => typeof v === "object" && v !== null && "warnings" in v && "updated" in v;

const badBranchName = (name: string) => (/\s/.test(name) ? t("repo.branchNoSpaces") : null);

/** What an error message looks like as a toast: the explanation, then git's own words. */
function errorToast(error: unknown, openRepo?: (path: string) => void): ToastOptions {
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
  /** `lane`: graph lane of the current commit, for the color of the tab. */
  onLoaded: (info: RepoInfo, lane: number | undefined) => void;
  /** Open another repository (a submodule, a worktree) in its own tab. */
  onOpenRepo: (path: string) => void;
  onWorktrees: (trees: Worktree[]) => void;
  /** Worktrees that have been removed, and the one to show if it was the one on screen. */
  onWorktreesGone: (gone: Worktree[], next: string | null) => void;
  onWorktreeMoved: (w: Worktree, to: string) => void;
}

export function RepoView({ path, onLoaded, onOpenRepo, onWorktrees, onWorktreesGone, onWorktreeMoved }: Props) {
  const ui = useUI();
  const [info, setInfo] = useState<RepoInfo | null>(null);
  const [status, setStatus] = useState<WorkingStatus | null>(null);
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [submodules, setSubmodules] = useState<SubmoduleInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ id: string } | null>(null);
  const [diff, setDiff] = useState<DiffTarget | null>(null);
  const [fileView, setFileView] = useState<{ file: string; tab: FileTab } | null>(null);
  const [activity, setActivity] = useState(false);
  const [comparing, setComparing] = useState<CompareTarget | null>(null);
  const comparison = useComparison(path, comparing, info);
  const [undoInfo, setUndoInfo] = useState<UndoInfo | null>(null);
  /** The conflicted file where whole versions are chosen, instead of going conflict by conflict. */
  const [wholeFile, setWholeFile] = useState<string | null>(null);
  const [rebaseBase, setRebaseBase] = useState<{ sha: string; label: string } | null>(null);
  const [version, setVersion] = useState(0);
  const [working, setBusy] = useState<string | null>(null);
  const operation = useOperation(path);
  const busy = working ?? operation?.label ?? null;
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const [pullMode, setPullMode] = useStored<PullMode>("gitopen.pullMode", "ff");
  // A small window has widths of its own, so it doesn't squeeze the history with those of a big one.
  const small = useMedia("(max-width: 1000px)");
  const [sideWidth, setSideWidth] = useStored(small ? "gitopen.sideWidth.small" : "gitopen.sideWidth", small ? 200 : 248);
  const [panelWidth, setPanelWidth] = useStored(small ? "gitopen.panelWidth.small" : "gitopen.panelWidth", small ? 280 : 352);
  const searchRef = useRef<HTMLInputElement>(null);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const statusKey = useRef("");
  const [fresh, setFresh] = useState<string[]>([]);
  const [log, reader] = useHistory(path, () => load());
  const data = useRef<RepoData | null>(null);
  const read = (): RepoRead | null => data.current && reader.current && { info: data.current.info, log: reader.current };
  const [refFilter, setRefFilter] = useStored<RefFilter>(`gitopen.graph.${path}`, ALL_BRANCHES);
  const graphView = useRef<GraphView>({ row: 0, id: null, shift: 0, revealed: null });
  const search = useSearch(path);
  const [searching, setSearching] = useState(false);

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

  // Another filter is another graph. `afterFilter` goes to the commit that the one before was hiding.
  const afterFilter = useRef<string | null>(null);
  useEffect(() => {
    if (!data.current) return;
    load().then(() => {
      if (afterFilter.current && mounted.current) pickRef.current(afterFilter.current);
      afterFilter.current = null;
    });
  }, [refFilter, load]);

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
      if (!c || known.has(id) || found.has(id) || c.time < oldest) continue;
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
  const busyRef = useRef(busy);
  busyRef.current = busy;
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
    ({ updated, warnings }: SubmoduleFollow) => {
      if (updated.length === 1) ui.toast(t("repo.submoduleUpdated", { name: updated[0] }));
      if (updated.length > 1) ui.toast(t("repo.submodulesUpdated", { count: updated.length }));
      if (warnings.length > 0) ui.toast(t("repo.submodulesNotUpdated"), "warn", { text: warnings.map((w) => String(CommandError.from(w))).join("\n\n") });
    },
    [ui],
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
        setBusy(null);
        await load();
      }
    },
    [ui, load, noteSubmodules, readUndo, tell],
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

  const trees = useWorktrees(path, data.current?.refs ?? null, onWorktrees);
  const worktrees = useWorktreeActions({ path, info, trees, run, onBusy: setBusy, onOpen: onOpenRepo, onGone: onWorktreesGone, onMoved: onWorktreeMoved, onFollow: noteSubmodules });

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

  const doFetch = async () => {
    const before = read();
    const label = t("repo.fetchingFrom", { remote: remoteName });
    setBusy(label);
    try {
      await follow(path, label, (task) => api.fetch(path, task));
      const news = await loadNews(before);
      tell(t("repo.fetched"), "success", { text: news ? t("repo.sentence", { text: news.text }) : news === null ? t("repo.noNewCommits") : undefined });
    } catch (e) {
      if (isCancelled(e)) ui.toast(t("sync.fetchCancelled"));
      else tell(t("repo.fetchFailed"), "error", errorToast(e));
      await load();
    } finally {
      setBusy(null);
      pulls.refresh();
    }
  };

  const doPull = async (mode = pullMode) => {
    const before = read();
    const label = t("repo.fetchingFrom", { remote: (head && pushTarget(head, hosts)) ?? remoteName });
    setBusy(label);
    try {
      const moved = await follow(path, label, (task) => api.pull(path, mode, task));
      const undo = await readUndo();
      const news = await loadNews(before);
      tell(t("repo.pulled"), "success", { text: news ? t("repo.sentence", { text: news.text }) : undefined, actions: undoAction(undo) });
      if (isFollow(moved)) noteSubmodules(moved);
    } catch (e) {
      if (isCancelled(e)) ui.toast(t("sync.pullCancelled"), "info", { text: t("sync.pullCancelledText") });
      else tell(t("repo.pullFailed"), "error", errorToast(e));
      await load();
    } finally {
      setBusy(null);
    }
  };

  /** After cancelling a push: the remote may have received it before that. */
  const checkPush = async (sha: string, target: string) => {
    const label = t("sync.checkingPush");
    setBusy(label);
    const checked = await follow(path, label, (task) => api.fetch(path, task)).then(() => load(), () => false);
    const there = data.current?.info.remoteBranches.find((b) => b.name === target)?.target === sha;
    ui.toast(t("sync.pushCancelled"), checked && !there ? "info" : "warn", { text: !checked ? t("sync.pushUnknown") : there ? t("sync.pushArrived", { target }) : t("sync.pushNotArrived", { target }) });
  };

  const doPush = async (force: boolean) => {
    const ahead = head?.ahead ?? 0;
    const target = head && pushTarget(head, hosts);
    const label = t("repo.pushingTo", { remote: target ?? remoteName });
    setBusy(label);
    try {
      await follow(path, label, (task) => api.push(path, force, task));
      // The first push of a branch is usually to propose it.
      const first = !target && request ? [{ label: t(request.service === "gitlab" ? "repo.newMergeRequest" : "repo.newPullRequest"), onClick: () => createLater.current(head!.name, request.url) }] : undefined;
      tell(t("repo.pushed"), "success", { text: target && ahead > 0 ? t("repo.commitsPushed", { n: ahead, target }) : undefined, actions: first, stays: !!first });
      return true;
    } catch (e) {
      if (isCancelled(e) && head?.link) return void ui.toast(t("sync.pushCancelled"), "warn", { text: t("sync.pushUnknown") });
      if (isCancelled(e) && head) return void (await checkPush(head.target, target ?? `${info?.remotes.includes("origin") ? "origin" : info?.remotes[0]}/${head.name}`));
      const rejected = e instanceof CommandError && e.code === "pushRejected";
      const canPull = rejected && !force && !!target;
      tell(rejected ? t("repo.pushRejected") : t("repo.pushFailed"), "error", {
        ...errorToast(e),
        actions: !canPull
          ? undefined
          : pullMode !== "ff"
            ? [{ label: t("repo.doPull"), primary: true, onClick: () => pullLater.current(pullMode) }]
            : // Both sides have commits: a fast-forward pull, the default, would only fail again.
              [
                { label: t("repo.pullMerge"), primary: true, onClick: () => pullLater.current("merge") },
                { label: t("repo.pullRebase"), onClick: () => pullLater.current("rebase") },
              ],
      });
    } finally {
      setBusy(null);
      pulls.refresh();
      await load();
    }
  };

  const [hosts] = useStored(...HOSTS);
  const requestOf = (b: BranchInfo | null) => (info && b && !b.link ? requestFor(info, b.name, b.upstream, hosts) : null);
  const request = requestOf(head);

  /** Propose a branch: from here with the user's `gh` or `glab`, or else on the website. */
  const createRequest = (b: BranchInfo) => {
    const page = requestOf(b);
    if (!page) return;
    if (pulls.list && !pulls.error && page.to.repo === forge?.repo) setCreating({ branch: b, page });
    else createOnWeb(b, page);
  };

  /** Open the website with the pull request ready, pushing first what it would lack. */
  const createOnWeb = async (b: BranchInfo, page: RequestPage) => {
    if (b.upstream && b.ahead === 0) return void openUrl(page.url);
    const v = await ui.confirm({
      title: t("repo.requestPushTitle"),
      message: b.upstream ? t("repo.requestPushAhead", { n: b.ahead, branch: b.name }) : t("repo.requestPushNew", { branch: b.name }),
      confirm: b.isHead ? t("repo.pushAndCreate") : t("repo.createWithout"),
    });
    if (v && (!b.isHead || (await doPush(false)))) openUrl(page.url);
  };
  const createLater = useRef<(branch: string, url: string) => void>(() => {});
  createLater.current = (name, url) => {
    const b = mounted.current && !busyRef.current ? info?.localBranches.find((b) => b.name === name) : undefined;
    b ? createRequest(b) : void openUrl(url);
  };

  // --- Pull requests ---------------------------------------------------------
  const requests = useMemo(() => info && requestsHome(info, hosts), [info, hosts]);
  const forge = requests && (requests.service === "github" || requests.service === "gitlab") && isTrusted(requests, hosts) ? requests : null;
  const pulls = usePulls(forge);
  const pullMarks = useMemo(() => (info && forge && pulls.list ? { home: forge, byBranch: pullsByBranch(pulls.list.pulls, info, forge.host, hosts) } : null), [info, forge, pulls.list, hosts]);
  const pullOf = (name: string, remote: boolean) => pullMarks?.byBranch.get(`${remote ? "remote" : "local"}:${name}`);
  const headPull = head && pullOf(head.name, false);
  /** What is chosen can also be a pull request: "pull:12". */
  const pullOnShow = forge && !comparing && selected?.startsWith("pull:") ? Number(selected.slice(5)) : null;
  const [creating, setCreating] = useState<{ branch: BranchInfo; page: RequestPage } | null>(null);
  const [merging, setMerging] = useState<PullDetail | null>(null);

  const showPull = (p: PullRequest) => {
    pick(`pull:${p.number}`);
    setReveal({ id: p.headSha });
  };

  const pullName = (p: PullRequest) => checkoutName(p, info!, forge!.host, hosts);
  const checkoutPull = (p: PullRequest) =>
    runRemote((task) => api.pullCheckout(path, forge!, p.number, pullName(p), remoteOf(info!, forge!, hosts), task), t("repo.nowOn", { branch: pullName(p) }), t("repo.switching"));

  const createPull = async (b: BranchInfo, page: RequestPage, pull: NewPull) => {
    let made: number | null = null;
    const pr = page.service === "gitlab" ? "MR" : "PR";
    await run(
      async () => {
        if (b.isHead && (!b.upstream || b.ahead > 0)) {
          // Only the current branch can be pushed, and it may not be this one any more.
          if ((await api.repoInfo(path)).head !== b.name) throw new CommandError("badAction");
          await follow(path, t("repo.pushingTo", { remote: b.upstream ?? remoteName }), (task) => api.push(path, false, task));
        }
        made = (await api.pullCreate(page.to, pull)).number;
      },
      undefined,
      { label: t("pulls.creating", { pr }), failure: t("pulls.createFailed") },
    );
    if (made === null) return false;
    ui.toast(t("pulls.created", { ref: pullRef(page.service, made) }), "success");
    pulls.refresh();
    pick(`pull:${made}`);
    return true;
  };

  const mergePull = async (p: PullDetail, method: MergeMethod) => {
    setMerging(null);
    const ref = pullRef(forge!.service, p.number);
    await run(
      async () => {
        await api.pullMerge(forge!, p.number, method, p.headSha);
        // Bring the result. If it fails, the next fetch will.
        await inBackground(path, (task) => api.fetch(path, task)).catch(() => {});
      },
      t("pulls.mergedDone", { ref, target: p.target }),
      { label: t("pulls.merging", { ref }), failure: t("pulls.mergeFailed") },
    );
    pulls.refresh();
  };

  // A toast can outlive the moment it was shown: by then something else may be
  // running, or this repository may not be the one on screen.
  const pullLater = useRef<(mode: PullMode) => void>(() => {});
  pullLater.current = (mode) => {
    if (!mounted.current) ui.toast(t("repo.backToTabPull"));
    else if (busyRef.current) ui.toast(t("repo.waitBusy"));
    else doPull(mode);
  };

  const wipFiles = status ? status.staged.length + status.unstaged.length + status.conflicted.length : 0;

  // A working-copy diff whose file no longer has changes there closes itself.
  useEffect(() => {
    if (!diff || inHistory(diff.source) || !status) return;
    const list = diff.source === "staged" ? status.staged : [...status.unstaged, ...status.conflicted];
    if (!list.some((e) => e.path === diff.file)) setDiff(null);
  }, [status, diff]);

  // When an operation stops on conflicts, show where to resolve them.
  const conflictCount = status?.conflicted.length ?? 0;
  const lastConflicts = useRef(0);
  useEffect(() => {
    if (conflictCount > 0 && lastConflicts.current === 0) {
      setSelected(WIP);
      setComparing(null);
    }
    lastConflicts.current = conflictCount;
  }, [conflictCount]);

  // A stash that is gone (popped, dropped) takes its panel and its diff with it.
  const stashOnShow = !comparing && stashes.some((s) => s.id === selected) ? selected : null;
  const lastStash = useRef<string | null>(null);
  useEffect(() => {
    const id = lastStash.current;
    lastStash.current = stashOnShow;
    if (!id || id !== selected || stashes.some((s) => s.id === id)) return;
    setSelected(null);
    setDiff((d) => (d?.source === "commit" ? null : d));
  }, [stashes, stashOnShow, selected]);

  // A branch moved while one of its files is open: show what it is now.
  useEffect(() => {
    const now = comparison.data;
    if (!now) return;
    setDiff((d) => (d?.source === "compare" && (d.base !== now.base || d.commit !== now.to.id) ? { ...d, base: now.base, commit: now.to.id } : d));
  }, [comparison.data]);

  // --- Search --------------------------------------------------------------
  const typed = useDeferredValue(query);
  const matches = useMemo(() => {
    const q = typed.trim().toLowerCase();
    if (!q || !log) return null;
    return log.commits.filter(
      (c) =>
        c.summary.toLowerCase().includes(q) ||
        c.author.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        c.id.startsWith(q) ||
        c.refs.some((r) => r.name.toLowerCase().includes(q)),
    );
  }, [typed, log]);
  const matchSet = useMemo(() => (matches ? new Set(matches.map((c) => c.id)) : null), [matches]);

  const picks = useRef(0);
  const [reaching, setReaching] = useState(false);
  /** Select a commit, or a tag as `tag:name`, and go to it in the graph. What isn't loaded yet is loaded up to there. */
  const pick = async (target: string) => {
    const turn = ++picks.current;
    const latest = () => turn === picks.current && mounted.current;
    const tag = target.startsWith("tag:") ? `refs/tags/${target.slice(4)}` : null;
    const choose = (id: string) => {
      setSelected(id);
      setComparing(null);
      if (diff && inHistory(diff.source) && diff.commit !== id) setDiff(null);
    };
    if (!tag) choose(target);
    setReaching(false);
    if (commitOf(reader.current, target)) return setReveal({ id: target });
    const slow = setTimeout(() => latest() && setReaching(true), 150);
    try {
      const place = await reader.reach(tag ?? target);
      if (!place || !latest()) return;
      if (tag) choose(place.id);
      if (place.shown) setReveal({ id: place.id });
      else if (isFiltering(filter) && !stashes.some((s) => s.id === place.id))
        ui.toast(t("history.notShown"), "info", {
          actions: [{
            label: t("history.showAndGo"),
            onClick: () => {
              afterFilter.current = place.id;
              setRefFilter(ALL_BRANCHES);
            },
          }],
        });
    } catch (e) {
      if (latest()) ui.toast(t("history.jumpFailed"), "error", errorToast(e));
    } finally {
      clearTimeout(slow);
      if (latest()) setReaching(false);
    }
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;

  const select = (id: string) => {
    picks.current++;
    setReaching(false);
    setSelected(id);
    if (diff && (id === WIP ? inHistory(diff.source) : diff.commit !== id)) setDiff(null);
  };

  // --- Comparing -----------------------------------------------------------
  const compareHead = info && headRef(info);
  const compare = (from: string, to: string, mode: CompareTarget["mode"]) => {
    setDiff(null);
    setFileView(null);
    setActivity(false);
    setComparing({ from, to, mode });
  };

  /** Two commits, with the oldest first; the current one goes by the name of its branch. */
  const compareCommits = async (a: string, b: string) => {
    const turn = ++picks.current;
    setReaching(false);
    const name = (id: string) => (id === info?.headTarget && compareHead ? compareHead : id);
    try {
      const [from, to] = await api.olderFirst(path, a, b);
      if (turn === picks.current && mounted.current) compare(name(from), name(to), "direct");
    } catch (e) {
      if (mounted.current) ui.toast(t("repo.failed"), "error", errorToast(e));
    }
  };

  const compareClick = (id: string) => {
    if (selected && selected !== id && log?.commits.some((c) => c.id === selected)) compareCommits(selected, id);
    else select(id);
  };

  const jumpMatch = (dir: 1 | -1) => {
    if (!matches?.length) return;
    const next = matchIndex < 0 && dir < 0 ? matches.length - 1 : (matchIndex + dir + matches.length) % matches.length;
    setMatchIndex(next);
    pick(matches[next].id);
  };

  useEffect(() => setMatchIndex(-1), [query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
      // In a text field it undoes text, and a dialog on top has to be answered first.
      const typing = e.target instanceof HTMLElement && e.target.closest("input:not([type=checkbox]), textarea, [contenteditable]");
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing && !document.querySelector(".overlay:not(.ghost)")) {
        e.preventDefault();
        if (undoInfo && !busy) undo(undoInfo);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // --- Actions -------------------------------------------------------------
  const newBranch = async (start: string | null, startLabel: string) => {
    const v = await ui.prompt({
      title: t("repo.newBranch"),
      message: tx("repo.from", { ref: <code>{startLabel}</code> }),
      fields: [
        { name: "name", label: t("repo.name"), placeholder: t("repo.branchExample"), mono: true, validate: badBranchName },
        { name: "switch", label: t("repo.switchToNew"), checkbox: true, value: "true" },
      ],
      confirm: t("repo.createBranch"),
    });
    if (!v?.name.trim()) return;
    run(() => api.createBranch(path, v.name.trim(), start, v.switch === "true"), t("repo.branchCreated", { name: v.name.trim() }));
  };

  const newTag = async (sha: string) => {
    const v = await ui.prompt({
      title: t("repo.newTag"),
      message: tx("repo.at", { ref: <code>{sha.slice(0, 7)}</code> }),
      fields: [
        { name: "name", label: t("repo.name"), placeholder: "v1.0.0", mono: true },
        { name: "message", label: t("repo.tagMessage"), multiline: true },
      ],
      confirm: t("repo.createTag"),
    });
    if (!v?.name.trim()) return;
    run(() => api.createTag(path, v.name.trim(), sha, v.message || null), t("repo.tagCreated", { name: v.name.trim() }));
  };

  const checkout = (branch: string, remote: boolean) =>
    run(() => api.checkout(path, branch, remote), t("repo.nowOn", { branch: remote ? branch.split("/").slice(1).join("/") : branch }), { label: t("repo.switching") });

  const stash = async () => {
    if (!wipFiles) return ui.toast(t("repo.nothingToStash"));
    const v = await ui.prompt({
      title: t("repo.stashTitle"),
      fields: [
        { name: "message", label: t("repo.optionalMessage") },
        { name: "untracked", label: t("repo.stashUntracked"), checkbox: true, value: "true" },
      ],
      confirm: t("repo.saveStash"),
    });
    if (v) run(() => api.stashSave(path, v.message || null, v.untracked === "true"), t("repo.stashed"));
  };

  /** Throw away the unstaged changes of these entries, after asking. */
  const discard = async (entries: StatusEntry[]) => {
    if (entries.length === 0) return false;
    const subs = entries.filter((e) => e.submodule);
    const loose = submodules.filter((s) => s.looseCommits > 0 && subs.some((e) => e.path === s.path));
    const [only] = entries;
    const back = await api.canRestore(path, entries.map((e) => e.path)).catch(() => false);
    const ok = await ui.confirm({
      title: t("repo.discardAsk", { n: entries.length }),
      message: (
        <>
          {entries.length > 1 ? (
            t("repo.discardMany")
          ) : only.submodule ? (
            tx("repo.discardSubmodule", { path: <code>{only.path}</code>, sha: <code>{only.submodule.from?.slice(0, 7)}</code> })
          ) : (
            tx("repo.discardOne", { path: <code>{only.path}</code> })
          )}
          {entries.length > 1 && subs.length > 0 && <> {t("repo.discardSubmodules")}</>}
          {loose.map((s) => (
            <span key={s.path}> <strong>{t("repo.looseCommits", { n: s.looseCommits, path: s.path })}</strong></span>
          ))}
          {" "}
          {back ? t("repo.canUndo") : <strong>{t("repo.cannotUndo")}</strong>}
        </>
      ),
      confirm: t("repo.discard"),
      danger: true,
    });
    return ok && run(() => api.discard(path, entries.map((e) => e.path)), t("repo.discarded"));
  };

  /** Bring one file back from a stash, after asking if that writes over something. */
  const restoreFile = async (f: StashFile) => {
    const changed = await api.fileChanged(path, f.path).catch(() => true);
    if (changed) {
      const back = await api.canRestore(path, [f.path]).catch(() => false);
      const ok = await ui.confirm({
        title: t("inspect.overwriteAsk"),
        message: <>{tx("inspect.overwriteText", { path: <code>{f.path}</code> })} {back ? t("repo.canUndo") : <strong>{t("repo.cannotUndo")}</strong>}</>,
        confirm: t("inspect.overwrite"),
        danger: true,
      });
      if (!ok) return;
    }
    run(() => api.restoreFile(path, f.commit, f.path), t(f.status === "deleted" ? "inspect.restoredDeleted" : "inspect.restored", { name: f.path.split("/").pop()! }));
  };

  // --- Submodules ----------------------------------------------------------
  const downloadSubmodules = (files: string[]) =>
    runRemote((task) => api.submoduleUpdate(path, files, task), files.length === 1 ? t("repo.submoduleDownloaded", { name: files[0] }) : t("repo.submodulesDownloaded"), t("repo.downloadingSubmodules"));

  const openSubmodule = (s: SubmoduleInfo) => {
    if (s.state === "missing") downloadSubmodules([s.path]);
    else if (info) onOpenRepo(`${info.path}/${s.path}`);
  };

  /** Ask before leaving commits that nothing else in the submodule points to. */
  const canLeave = async (s: SubmoduleInfo) =>
    s.looseCommits === 0 ||
    ui.confirm({
      title: t("repo.looseTitle"),
      message: tx("repo.looseText", { n: s.looseCommits, path: <code>{s.path}</code> }),
      confirm: t("repo.moveAnyway"),
      danger: true,
    });

  const addSubmodule = async () => {
    const v = await ui.prompt({
      title: t("repo.addSubmodule"),
      message: t("repo.addSubmoduleText"),
      fields: [
        { name: "url", label: t("repo.repoUrl"), placeholder: t("repo.urlExample"), mono: true },
        { name: "dest", label: t("repo.submoduleFolder"), placeholder: "vendor/repo", mono: true },
        { name: "branch", label: t("repo.submoduleBranch") },
      ],
      confirm: t("repo.add"),
    });
    if (!v?.url.trim()) return;
    const dest = v.dest.trim() || repoNameFromUrl(v.url);
    runRemote((task) => api.submoduleAdd(path, v.url.trim(), dest, v.branch.trim() || null, task), t("repo.submoduleAdded", { name: dest }), t("repo.downloadingSubmodule"));
  };

  const removeSubmodule = async (s: SubmoduleInfo) => {
    const ok = await ui.confirm({
      title: t("repo.removeSubmoduleAsk", { name: s.path }),
      message: (
        <>
          {tx("repo.removeSubmoduleText", { file: <code>.gitmodules</code> })}
          {s.dirty && <strong> {t("repo.removeSubmoduleDirty")}</strong>}
          {s.looseCommits > 0 && <strong> {t("repo.removeSubmoduleLoose", { n: s.looseCommits })}</strong>}
        </>
      ),
      confirm: t("repo.remove"),
      danger: true,
    });
    // Forced only for what the message mentioned: git refuses if something else changed meanwhile.
    if (ok) run(() => api.submoduleRemove(path, s.path, s.dirty || s.state === "moved"), t("repo.submoduleRemoved", { name: s.path }));
  };

  const submoduleMenu = (e: React.MouseEvent, s: SubmoduleInfo) => {
    const missing = submodules.filter((x) => x.state === "missing" && x.url);
    const changed = status?.unstaged.some((x) => x.path === s.path) ?? false;
    ui.menu(e, [
      s.state === "missing"
        ? { label: t("repo.download"), icon: "download", disabled: !s.url, onClick: () => downloadSubmodules([s.path]) }
        : { label: t("repo.openInTab"), icon: "external-link", onClick: () => openSubmodule(s) },
      ...(missing.length > 1 ? [{ label: t("repo.downloadMissing", { count: missing.length }), onClick: () => downloadSubmodules(missing.map((x) => x.path)) }] : []),
      {
        label: t("repo.viewChanges"),
        disabled: !changed,
        onClick: () => {
          setComparing(null);
          setSelected(WIP);
          setDiff({ source: "unstaged", file: s.path });
        },
      },
      "-",
      {
        label: t("repo.backToRecorded"),
        hint: s.recorded?.slice(0, 7),
        disabled: s.state !== "moved" || !s.url,
        onClick: async () => {
          if (await canLeave(s)) runRemote((task) => api.submoduleUpdate(path, [s.path], task), t("repo.submoduleBack", { name: s.path, sha: s.recorded?.slice(0, 7) ?? "" }), t("repo.updatingSubmodule"));
        },
      },
      {
        label: t("repo.updateToLatest"),
        disabled: !s.url || s.state === "conflicted",
        onClick: async () => {
          if (await canLeave(s)) runRemote((task) => api.submoduleLatest(path, s.path, task), t("repo.submoduleLatest", { name: s.path }), t("repo.updatingSubmodule"));
        },
      },
      "-",
      { label: t("repo.showInFolder"), icon: "folder-open", onClick: () => revealFile(s.path) },
      { label: t("repo.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(s.path) },
      ...(s.url ? [{ label: t("repo.copyUrl"), onClick: () => navigator.clipboard.writeText(s.url!) }] : []),
      "-",
      { label: t("repo.addAnotherSubmodule"), icon: "plus", onClick: addSubmodule },
      { label: t("repo.removeMenu"), icon: "trash-2", danger: true, disabled: s.state === "conflicted", onClick: () => removeSubmodule(s) },
    ]);
  };

  const deleteBranch = async (b: BranchInfo) => {
    const ok = await ui.confirm({ title: t("repo.deleteBranchAsk", { name: b.name }), message: t("repo.onlyLocalBranch"), confirm: t("repo.delete"), danger: true });
    if (!ok) return;
    try {
      await api.deleteBranch(path, b.name, false);
      ui.toast(t("repo.branchDeleted", { name: b.name }), "success", { actions: undoAction(await readUndo()) });
    } catch (e) {
      if (e instanceof CommandError && e.code === "branchNotMerged") {
        const force = await ui.confirm({
          title: t("repo.unmergedTitle"),
          message: t("repo.unmergedText", { name: b.name }),
          confirm: t("repo.deleteAnyway"),
          danger: true,
        });
        if (force) await run(() => api.deleteBranch(path, b.name, true), t("repo.branchDeleted", { name: b.name }));
        return;
      }
      ui.toast(t("repo.branchNotDeleted", { name: b.name }), "error", errorToast(e, onOpenRepo));
    }
    load();
  };

  const filter = info ? activeFilter(refFilter, info) : ALL_BRANCHES;

  /** What the branch's menu says about the graph. */
  const graphMenu = (b: BranchInfo, remote: boolean): MenuEntry[] => {
    const ref = refName(b.name, remote);
    // Its own remote branch would keep the same commits in the graph.
    const refs = !remote && b.upstream?.endsWith(`/${b.name}`) ? [ref, refName(b.upstream, true)] : [ref];
    const only = filter.only.length > 0;
    const own = only ? [ref] : refs;
    return [
      isShown(filter, ref)
        ? { label: t("history.hide"), icon: "filter", disabled: (!remote && b.isHead && !only) || !canHide(filter, ref), onClick: () => setRefFilter(hideRefs(filter, own)) }
        : { label: t("history.show"), icon: "filter", onClick: () => setRefFilter(showRefs(filter, own)) },
      { label: t("history.onlyThis"), disabled: only && filter.only.length === 1 && filter.only[0] === ref, onClick: () => setRefFilter({ only: [ref], hidden: [] }) },
      ...(isFiltering(filter) ? [{ label: t("history.showAll"), onClick: () => setRefFilter(ALL_BRANCHES) }] : []),
    ];
  };

  const branchMenu = (e: React.MouseEvent, b: BranchInfo, remote: boolean): void => {
    const isHead = !remote && b.isHead;
    const used = remote ? undefined : worktrees.used.get(b.name);
    const items: MenuEntry[] = [
      used ? { label: t("worktrees.openUsing"), icon: "folder-tree", disabled: used.missing, onClick: () => worktrees.open(used) } :
      { label: remote ? t("repo.checkoutRemote") : t("repo.checkout"), icon: "square-check", hint: t("repo.doubleClick"), disabled: isHead, onClick: () => checkout(b.name, remote) },
      "-",
      { label: t("repo.mergeInto", { from: b.name, into: headName }), icon: "git-merge", disabled: isHead || !info?.head, onClick: () => run(() => api.merge(path, branchRef(b.name, remote), false), t("repo.merged"), { label: t("repo.merging") }) },
      { label: t("repo.rebaseOnto", { branch: headName, onto: b.name }), icon: "list", disabled: isHead || !info?.head, onClick: () => run(() => api.rebase(path, branchRef(b.name, remote)), t("repo.rebased"), { label: t("repo.rebasing") }) },
      "-",
      { label: t("inspect.compareWith", { name: headName }), icon: "arrow-left-right", disabled: isHead || !compareHead, onClick: () => compareHead && compare(compareHead, branchRef(b.name, remote), "contribution") },
      { label: t("repo.branchFromHere"), icon: "git-branch", onClick: () => newBranch(branchRef(b.name, remote), b.name) },
      { label: t("worktrees.from"), icon: "folder-tree", onClick: () => worktrees.create({ branch: b, remote }) },
    ];
    if (!remote) {
      items.push({
        label: t("repo.rename"),
        onClick: async () => {
          const v = await ui.prompt({ title: t("repo.renameTitle"), fields: [{ name: "name", label: t("repo.newName"), value: b.name, mono: true, validate: badBranchName }], confirm: t("repo.renameConfirm") });
          if (v?.name.trim() && v.name.trim() !== b.name) run(() => api.renameBranch(path, b.name, v.name.trim()), t("repo.branchRenamed"));
        },
      });
      if (isHead) items.push({ label: "Push", icon: "arrow-up-from-line", disabled: b.link?.readOnly, onClick: () => push(false) });
    }
    const page = remote ? null : requestOf(b);
    const pull = pullOf(b.name, remote);
    if (pull) {
      items.push({ label: t("pulls.see", { ref: pullRef(forge!.service, pull.number) }), icon: "git-pull-request", onClick: () => showPull(pull) });
    } else if (page) {
      items.push({
        label: t(page.service === "gitlab" ? "repo.newMergeRequest" : "repo.newPullRequest"),
        icon: "git-pull-request",
        // Only the current branch can be pushed from here.
        hint: !b.upstream && !b.isHead ? t("repo.notPushed") : undefined,
        disabled: !b.upstream && !b.isHead,
        onClick: () => createRequest(b),
      });
    }
    items.push("-", { label: t("repo.copyName"), icon: "copy", onClick: () => navigator.clipboard.writeText(b.name) }, "-", ...graphMenu(b, remote), "-");
    if (remote) {
      items.push({
        label: t("repo.deleteFromRemote"),
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: t("repo.deleteRemoteAsk", { name: b.name }), message: t("repo.deleteRemoteText"), confirm: t("repo.delete"), danger: true });
          if (ok) runPush((task) => api.deleteRemoteBranch(path, b.name, task), t("repo.remoteDeleted", { name: b.name }), t("repo.deleting"));
        },
      });
    } else {
      items.push({ label: t("repo.deleteMenu"), icon: "trash-2", danger: true, disabled: isHead, onClick: () => deleteBranch(b) });
    }
    ui.menu(e, items);
  };

  const tagMenu = (e: React.MouseEvent, tag: string) => {
    const remote = info?.remotes.includes("origin") ? "origin" : info?.remotes[0];
    ui.menu(e, [
      { label: remote ? t("repo.pushTag", { remote }) : t("repo.pushTagNoRemote"), disabled: !remote, onClick: () => remote && runPush((task) => api.pushTag(path, remote, tag, task), t("repo.tagPushed", { name: tag }), t("repo.pushing")) },
      // From the tag, to see what came after it: a tag is usually behind.
      { label: t("inspect.compareWith", { name: headName }), icon: "arrow-left-right", disabled: !compareHead, onClick: () => compareHead && compare(tagRef(tag), compareHead, "contribution") },
      { label: t("repo.branchFromHere"), icon: "git-branch", onClick: () => newBranch(`refs/tags/${tag}`, tag) },
      { label: t("repo.copyName"), icon: "copy", onClick: () => navigator.clipboard.writeText(tag) },
      "-",
      {
        label: t("repo.deleteTagMenu"),
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: t("repo.deleteTagAsk", { name: tag }), message: t("repo.onlyLocal"), confirm: t("repo.delete"), danger: true });
          if (ok) run(() => api.deleteTag(path, tag), t("repo.tagDeleted", { name: tag }));
        },
      },
    ]);
  };

  const stashAction = async (s: StashEntry, action: "apply" | "pop" | "drop") => {
    if (action === "drop" && !(await ui.confirm({ title: t("repo.dropAsk"), message: s.message, confirm: t("repo.drop"), danger: true }))) return;
    const done = { apply: "repo.stashApplied", pop: "repo.stashPopped", drop: "repo.stashDropped" } as const;
    run(() => api.stashAction(path, action, s.id), t(done[action]));
  };

  const stashMenu = (e: React.MouseEvent, s: StashEntry) =>
    ui.menu(e, [
      { label: t("repo.apply"), icon: "archive-restore", onClick: () => stashAction(s, "apply") },
      { label: t("repo.pop"), onClick: () => stashAction(s, "pop") },
      "-",
      { label: t("repo.dropMenu"), icon: "trash-2", danger: true, onClick: () => stashAction(s, "drop") },
    ]);

  const addRemote = async () => {
    const v = await ui.prompt({
      title: t("repo.addRemote"),
      fields: [
        { name: "name", label: t("repo.name"), value: info?.remotes.length ? "" : "origin" },
        { name: "url", label: "URL", placeholder: t("repo.urlExample"), mono: true },
      ],
      confirm: t("repo.add"),
    });
    if (v?.name.trim() && v.url.trim()) run(() => api.addRemote(path, v.name.trim(), v.url.trim()), t("repo.remoteAdded"));
  };

  const remoteMenu = (e: React.MouseEvent, remote: string) =>
    ui.menu(e, [
      { label: "Fetch", icon: "rotate-cw", onClick: () => doFetch() },
      { label: t("repo.addAnotherRemote"), icon: "plus", onClick: addRemote },
      "-",
      {
        label: t("repo.removeNamed", { name: remote }),
        icon: "trash-2",
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({ title: t("repo.removeRemoteAsk", { name: remote }), message: t("repo.removeRemoteText"), confirm: t("repo.remove"), danger: true });
          if (ok) run(() => api.removeRemote(path, remote), t("repo.remoteRemoved"));
        },
      },
    ]);

  const webUrl = (sha: string) => {
    if (!info) return null;
    const i = Math.max(0, info.remotes.indexOf("origin"));
    return info.remoteUrls[i] ? commitWebUrl(info.remoteUrls[i], sha, hosts) : null;
  };

  const commitMenu = (e: MenuPoint, c: { id: string; summary: string; parents?: string[] }) => {
    const short = c.id.slice(0, 7);
    const isHead = c.id === info?.headTarget;
    const parents = c.parents ?? commitOf(log, c.id)?.parents ?? [];
    const url = webUrl(c.id);
    const host = url ? new URL(url).hostname.replace(/^www\./, "") : "";
    ui.menu(e, [
      { label: t("repo.checkoutCommit"), icon: "square-check", hint: t("repo.detached"), disabled: isHead, onClick: () => run(() => api.checkoutCommit(path, c.id), t("repo.headAt", { sha: short }), { label: t("repo.switchingShort") }) },
      { label: t("repo.branchHere"), icon: "git-branch", onClick: () => newBranch(c.id, short) },
      { label: t("worktrees.from"), icon: "folder-tree", onClick: () => worktrees.create({ sha: c.id }) },
      { label: t("repo.tagHere"), icon: "tag", onClick: () => newTag(c.id) },
      { label: t("inspect.compareWith", { name: headName }), icon: "arrow-left-right", hint: t("inspect.compareClick", { key: modKey }), disabled: isHead || !info?.headTarget, onClick: () => info?.headTarget && compareCommits(c.id, info.headTarget) },
      "-",
      ...(isHead
        ? [
            {
              label: t("repo.undoCommit"),
              icon: "undo-2" as const,
              hint: t("repo.keepsChanges"),
              disabled: parents.length !== 1,
              onClick: () => run(() => api.reset(path, "HEAD~1", "soft"), t("repo.commitUndone")),
            },
          ]
        : []),
      { label: t("repo.cherryPickInto", { branch: headName }), icon: "git-commit", disabled: isHead, onClick: () => run(() => api.cherryPick(path, c.id), t("repo.cherryPicked"), { label: t("repo.cherryPicking") }) },
      { label: t("repo.revertCommit"), icon: "undo-2", onClick: () => run(() => api.revert(path, c.id), t("repo.reverted"), { label: t("repo.reverting") }) },
      { label: t("repo.rebaseFromHere"), icon: "list", hint: t("repo.rebaseHint"), disabled: isHead || !info?.head, onClick: () => setRebaseBase({ sha: c.id, label: short }) },
      "-",
      { heading: t("repo.resetHere", { branch: headName }) },
      { label: "Soft", hint: t("repo.softHint"), disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "soft"), t("repo.resetTo", { sha: short })) },
      { label: "Mixed", hint: t("repo.mixedHint"), disabled: isHead, onClick: () => run(() => api.reset(path, c.id, "mixed"), t("repo.resetTo", { sha: short })) },
      {
        label: "Hard…",
        hint: t("repo.hardHint"),
        danger: true,
        onClick: async () => {
          const ok = await ui.confirm({
            title: t("repo.resetHardAsk"),
            message: t("repo.resetHardText", { branch: headName, sha: short }),
            confirm: t("repo.resetHard"),
            danger: true,
          });
          if (ok) run(() => api.reset(path, c.id, "hard"), t("repo.resetTo", { sha: short }));
        },
      },
      "-",
      ...(url ? [{ label: t("repo.openOn", { host }), icon: "external-link" as const, onClick: () => openUrl(url) }] : []),
      { label: t("repo.copySha"), icon: "copy", onClick: () => navigator.clipboard.writeText(c.id) },
      { label: t("repo.copyMessage"), onClick: () => navigator.clipboard.writeText(c.summary) },
    ]);
  };

  const fileMenu = (e: React.MouseEvent, file: string, submodule: boolean, extra: MenuEntry[] = []) =>
    ui.menu(e, [
      ...extra,
      { label: t("repo.fileHistory"), onClick: () => openFileView(file, "history") },
      { label: "Blame", hint: t("repo.blameHint"), disabled: submodule, onClick: () => openFileView(file, "blame") },
      { label: t("repo.showInFolder"), icon: "folder-open", onClick: () => revealFile(file) },
      { label: t("repo.copyPath"), icon: "copy", onClick: () => navigator.clipboard.writeText(file) },
    ]);

  const openFileView = (file: string, tab: FileTab) => {
    setDiff(null);
    setActivity(false);
    setFileView({ file, tab });
  };

  const revealFile = (file: string) => {
    if (!info) return;
    revealItemInDir(`${info.path}/${file}`).catch((e) => ui.toast(t("repo.folderFailed"), "error", errorToast(e)));
  };

  const refMenu = (e: React.MouseEvent, r: RefLabel) => {
    if (r.kind === "tag") return tagMenu(e, r.name);
    const list = r.kind === "remote" ? info?.remoteBranches : info?.localBranches;
    const b = list?.find((x) => x.name === r.name);
    if (b) branchMenu(e, b, r.kind === "remote");
  };

  const wipMenu = (e: React.MouseEvent) =>
    ui.menu(e, [
      { label: t("repo.stageAll"), icon: "plus", onClick: () => run(() => api.stageAll(path)) },
      { label: t("repo.stashMenu"), icon: "archive", onClick: stash },
      "-",
      {
        label: t("repo.discardAll"),
        icon: "undo-2",
        danger: true,
        onClick: () => discard(status?.unstaged.filter((x) => !x.submodule?.foreign) ?? []),
      },
    ]);

  const activate = (c: CommitRow) => {
    const local = c.refs.find((r) => r.kind === "local");
    const remote = c.refs.find((r) => r.kind === "remote");
    if (local) checkout(local.name, false);
    else if (remote && !c.refs.some((r) => r.kind === "head")) checkout(remote.name, true);
  };

  const push = async (force: boolean) => {
    if (force) {
      const ok = await ui.confirm({
        title: t("repo.forcePushAsk"),
        message: t("repo.forcePushText"),
        confirm: t("repo.forcePush"),
        danger: true,
      });
      if (!ok) return;
    }
    doPush(force);
  };

  const ready = info !== null && log !== null && status !== null;

  const toolbar = (
    <Toolbar
      ready={ready}
      busy={busy}
      operation={operation}
      onCancel={() => cancelOperation(path)}
      head={head}
      target={head && pushTarget(head, hosts)}
      hasRemote={hasRemotes}
      onBranch={!!info?.head}
      unborn={status?.unborn ?? false}
      changes={wipFiles}
      stashes={stashes.length}
      pullMode={pullMode}
      onPullMode={setPullMode}
      onFetch={doFetch}
      onPull={() => doPull()}
      onPush={push}
      request={headPull ? null : request?.service ?? null}
      onRequest={() => head && createRequest(head)}
      onNewBranch={() => newBranch(null, headName)}
      onStash={stash}
      onPop={() => stashes[0] && run(() => api.stashAction(path, "pop", stashes[0].id), t("repo.stashApplied"))}
      undo={undoInfo}
      onUndo={() => undoInfo && undo(undoInfo)}
      onActivity={() => {
        setDiff(null);
        setFileView(null);
        setComparing(null);
        setSearching(false);
        setActivity(true);
      }}
      onRefresh={() => run(async () => pulls.refresh(), undefined, { label: t("repo.refreshing") })}
      searchRef={searchRef}
      query={query}
      onQuery={setQuery}
      matches={matches && matches.length}
      matchIndex={matchIndex}
      onJump={jumpMatch}
      loaded={log && log.commits.length < log.total ? log.commits.length : null}
      searching={searching && !diff && !fileView}
      onSearchAll={() => {
        // What was typed in the quick search is a good start.
        if (search.phase === "idle" && query.trim()) search.setQuery({ ...EMPTY_QUERY, ...search.query, message: query.trim() });
        setDiff(null);
        setFileView(null);
        setActivity(false);
        setSearching(true);
      }}
    />
  );

  // --- Render --------------------------------------------------------------
  const layout = { "--side": `${sideWidth}px`, "--panel": `${panelWidth}px` } as CSSProperties;
  const columns = (
    <div className="history-head">
      <span className="col-graph">{t("repo.colMessage")}</span>
      <span className="col-author">{t("repo.colAuthor")}</span>
      <span className="col-time">{t("repo.colDate")}</span>
      <span className="col-sha">SHA</span>
    </div>
  );

  if (!ready) {
    const failed = error !== null;
    return (
      <div className="repo-wrap">
        {toolbar}
        {failed ? (
          <ErrorState title={t("repo.openFailed")} message={error} onRetry={() => load()} />
        ) : (
          <div className="repo-view" style={layout} role="status" aria-label={t("repo.reading")}>
            <SidebarSkeleton />
            <span />
            <main className="history">
              {columns}
              <div className="skeleton-rows">
                {Array.from({ length: 24 }, (_, i) => (
                  <div key={i} className="skeleton-row">
                    <Skeleton width={12} round style={{ marginLeft: i % 5 === 2 ? 22 : 0 }} />
                    <Skeleton width={[240, 300, 200, 340, 260, 220][i % 6]} height={11} />
                    <span className="spacer" />
                    <span className="col-author"><Skeleton width={110} height={11} /></span>
                    <span className="col-time"><Skeleton width={70} height={11} /></span>
                    <span className="col-sha"><Skeleton width={52} height={11} /></span>
                  </div>
                ))}
              </div>
            </main>
            <span />
            <aside className="panel"><PanelSkeleton /></aside>
          </div>
        )}
      </div>
    );
  }

  // As it is now: it may have been pushed since the dialog opened.
  const creatingFrom = creating && (info.localBranches.find((b) => b.name === creating.branch.name) ?? creating.branch);
  const empty = log.commits.length === 0;
  // Uncommitted changes are what you most likely came for, until you choose a commit.
  const showChanges = empty || (wipFiles > 0 && (selected === null || selected === WIP));
  const editable = ({ source, file }: DiffTarget) =>
    !inHistory(source) && wholeFile !== file && status.conflicted.some((e) => e.path === file && e.gone === null) && !submodules.some((s) => s.path === file);
  const openNextConflict = (after: string) => {
    const rest = status.conflicted.filter((e) => e.path !== after);
    const next = rest.find((e) => e.path > after) ?? rest[0];
    setDiff(next ? { source: "unstaged", file: next.path } : null);
  };
  /** Settle a conflicted file at once: with one side, or as it is on disk. */
  const settleFile = async (file: string, action: "stage" | "ours" | "theirs") => {
    const done = await run(() => (action === "stage" ? api.stage(path, [file]) : api.resolve(path, file, action)), t("repo.conflictResolved"));
    if (done) openNextConflict(file);
  };
  const canOpen = (file: string) =>
    submodules.some((s) => s.path === file && s.state !== "missing") || status.unstaged.some((e) => e.path === file && e.submodule?.foreign);

  return (
    <div className="repo-wrap">
      {toolbar}

      {status.state !== "clean" && (
        <div className="state-banner" role="status">
          <Icon name="triangle-alert" />
          <strong>{STATE_TEXT[status.state] ? t(STATE_TEXT[status.state]) : status.state}</strong>
          <span>
            {status.conflicted.length > 0
              ? t("repo.conflicts", { n: status.conflicted.length })
              : status.state === "merge"
                ? t("repo.mergeReady")
                : t("repo.noConflicts")}
          </span>
          <span className="spacer" />
          {(status.state === "rebase" || status.state === "cherry-pick") && (
            <Button small onClick={() => run(() => api.sequence(path, "skip"), t("repo.commitSkipped"))}>{t("repo.skipCommit")}</Button>
          )}
          <Button small onClick={() => run(() => api.sequence(path, "abort"), t("repo.aborted"))}>{t("repo.abort")}</Button>
          {/* A merge ends with a commit, and the panel has that button already. */}
          {status.state !== "merge" && (
            <Button small variant="primary" disabled={status.conflicted.length > 0} onClick={() => run(() => api.sequence(path, "continue"), t("repo.completed"))}>
              {t("repo.continue")}
            </Button>
          )}
        </div>
      )}

      <div className="repo-view" style={layout}>
        <Sidebar
          info={info}
          target={head && pushTarget(head, hosts)}
          stashes={stashes}
          submodules={submodules}
          conflicts={status.conflicted.length}
          laneOf={(id) => commitOf(log, id)?.graph.color}
          inGraph={(branch, remote) => isShown(filter, refName(branch, remote))}
          onPick={pick}
          onCheckout={checkout}
          onBranchMenu={branchMenu}
          onTagMenu={tagMenu}
          stash={stashOnShow}
          onStashMenu={stashMenu}
          onRemoteMenu={remoteMenu}
          onAddRemote={addRemote}
          onSubmoduleOpen={openSubmodule}
          onSubmoduleMenu={submoduleMenu}
          onAddSubmodule={addSubmodule}
          worktrees={worktrees}
          pulls={(match) => <PullSection home={requests} hasRemotes={hasRemotes} pulls={pulls} match={match} current={pullOnShow} onPick={showPull} />}
        />
        <Resizer value={sideWidth} onChange={setSideWidth} min={180} max={420} />
        <main className="history">
          {diff && editable(diff) ? (
            <Suspense fallback={<SkeletonLines widths={["45%", "70%", "60%", "85%"]} />}>
              <ConflictEditor
                key={diff.file}
                repo={info.path}
                file={diff.file}
                state={status.state}
                onClose={() => setDiff(null)}
                onWholeFile={() => setWholeFile(diff.file)}
                onFileAction={(action) => settleFile(diff.file, action)}
                onSaved={() => {
                  openNextConflict(diff.file);
                  load();
                }}
              />
            </Suspense>
          ) : diff ? (
            <DiffView
              repo={info.path}
              target={diff}
              state={status.state}
              version={version}
              onClose={() => setDiff(null)}
              onApply={async (picks, action, lines) => {
                const what = lines === null ? t("repo.discardHunkAsk") : t("repo.discardLinesAsk", { n: lines });
                const discarding = action === "discard";
                if (discarding && !(await ui.confirm({ title: what, message: (await api.canRestore(path, [diff.file]).catch(() => false)) ? t("repo.canUndo") : <strong>{t("repo.cannotUndo")}</strong>, confirm: t("repo.discard"), danger: true }))) return;
                run(() => api.applyLines(path, diff.file, picks, action), discarding ? t("repo.discarded") : undefined);
              }}
              onFileView={(tab) => openFileView(diff.file, tab)}
              onReveal={() => revealFile(diff.file)}
              onOpenSubmodule={canOpen(diff.file) ? () => onOpenRepo(`${info.path}/${diff.file}`) : undefined}
              onFileAction={(action) => settleFile(diff.file, action)}
            />
          ) : fileView ? (
            <FileView
              repo={info.path}
              file={fileView.file}
              tab={fileView.tab}
              version={version}
              onTab={(tab) => setFileView({ ...fileView, tab })}
              onClose={() => setFileView(null)}
              onOpenCommit={(c) => {
                setComparing(null);
                setSelected(c.id);
                setDiff({ source: "commit", file: fileView.file, commit: c.id });
              }}
              onPickCommit={(id) => {
                setFileView(null);
                pick(id);
              }}
            />
          ) : activity ? (
            <ActivityView
              repo={info.path}
              version={version}
              onClose={() => setActivity(false)}
              onPick={(id) => {
                setActivity(false);
                pick(id);
              }}
              onBranchHere={(e) => newBranch(e.id, e.shortId)}
              onReturn={async (e) => {
                const ok = await ui.confirm({
                  title: t("repo.returnAsk", { sha: e.shortId }),
                  message: tx("repo.returnText", { branch: headName, commit: <code>{e.summary}</code> }),
                  confirm: t("repo.return"),
                });
                if (ok) run(() => api.reset(path, e.id, "keep"), t("repo.returned", { branch: headName, sha: e.shortId }));
              }}
            />
          ) : comparing ? (
            <CompareView target={comparing} info={info} state={comparison} onChange={setComparing} onClose={() => setComparing(null)} onPick={pick} />
          ) : searching ? (
            <SearchView
              search={search}
              selected={selected}
              onClose={() => setSearching(false)}
              onOpen={select}
              onPick={(id) => {
                setSearching(false);
                pick(id);
              }}
            />
          ) : empty && wipFiles === 0 ? (
            <EmptyState
              title={t("repo.noCommits")}
              art={
                <svg width="220" height="70" viewBox="0 0 220 70" fill="none" strokeLinecap="round" aria-hidden="true">
                  <path d="M20 35H200" stroke="var(--line2)" strokeWidth="5" strokeDasharray="2 12" />
                  <circle cx="110" cy="35" r="15" fill="var(--bg)" stroke="var(--acc)" strokeWidth="5" />
                  <path d="M110 28v14M103 35h14" stroke="var(--acc)" strokeWidth="2.6" />
                </svg>
              }
            >
              {t("repo.noCommitsText")}
            </EmptyState>
          ) : (
            <>
              <GraphFilter filter={filter} onShowAll={() => setRefFilter(ALL_BRANCHES)} />
              {columns}
              <CommitGraph
                log={log}
                view={graphView}
                onNeed={(index) => reader.need(index, (e, retry) => ui.toast(t("history.loadFailed"), "error", { ...errorToast(e), actions: [{ label: t("history.retry"), onClick: retry }] }))}
                headTarget={info.headTarget}
                headName={info.head}
                fresh={fresh}
                wip={wipFiles > 0 ? { files: wipFiles, conflicts: status.conflicted.length } : null}
                selected={selected ?? (showChanges && !comparing && !stashOnShow ? WIP : null)}
                onSelect={select}
                onCompare={compareClick}
                reveal={reveal}
                matches={matchSet}
                onCommitMenu={commitMenu}
                onRefMenu={(e, r) => refMenu(e, r)}
                onWipMenu={wipMenu}
                onActivate={activate}
                pulls={pullMarks}
                onPull={showPull}
                key={path}
              />
              {reaching && <div className="history-foot" role="status">{t("history.loading")}</div>}
            </>
          )}
        </main>
        <Resizer value={panelWidth} onChange={setPanelWidth} min={280} max={640} invert />
        {comparing ? (
          <ComparePanel
            target={comparing}
            state={comparison}
            activeFile={diff?.source === "compare" ? diff.file : null}
            onOpenFile={(f, { base, to }) => setDiff({ source: "compare", file: f.path, base, commit: to.id })}
            onFileMenu={(e, f, { base, to }) => fileMenu(e, f.path, f.submodule, [{ label: t("repo.viewChanges"), onClick: () => setDiff({ source: "compare", file: f.path, base, commit: to.id }) }, "-"])}
          />
        ) : stashOnShow ? (
          <StashPanel
            key={stashOnShow}
            repo={info.path}
            id={stashOnShow}
            isActive={(f) => diff?.source === "commit" && diff.file === f.path && diff.commit === f.commit}
            onOpenFile={(f) => setDiff({ source: "commit", file: f.path, commit: f.commit, label: t("inspect.stash") })}
            onFileMenu={(e, f) => fileMenu(e, f.path, f.submodule, [{ label: restoreLabel(f), icon: "archive-restore", disabled: f.submodule, onClick: () => restoreFile(f) }, "-"])}
            onRestore={restoreFile}
            onAction={(action) => {
              const s = stashes.find((s) => s.id === stashOnShow);
              if (s) stashAction(s, action);
            }}
            onPick={pick}
          />
        ) : pullOnShow !== null ? (
          <PullPanel
            key={pullOnShow}
            home={forge!}
            number={pullOnShow}
            version={pulls.at}
            busy={busy !== null}
            current={headPull?.number === pullOnShow}
            onCheckout={checkoutPull}
            onMerge={setMerging}
            onOpen={(url) => void openUrl(url)}
          />
        ) : showChanges ? (
          <WorkingPanel repo={info.path} status={status} submodules={submodules} openDiff={diff} onOpenFile={setDiff} run={run} onFileView={openFileView} onDiscard={discard} />
        ) : selected && selected !== WIP && !selected.startsWith("pull:") ? (
          <CommitPanel
            repo={info.path}
            id={selected}
            onPick={pick}
            activeFile={diff?.source === "commit" ? diff.file : null}
            onOpenFile={(file) => setDiff({ source: "commit", file, commit: selected })}
            onFileMenu={(e, f) => fileMenu(e, f.path, f.submodule, [{ label: t("repo.viewChanges"), onClick: () => setDiff({ source: "commit", file: f.path, commit: selected }) }, "-"])}
            onMenu={(e) => {
              const c = commitOf(log, selected);
              commitMenu(below(e.currentTarget, "right"), c ?? { id: selected, summary: "" });
            }}
          />
        ) : (
          <aside className="panel">
            <EmptyState
              art={
                <svg width="120" height="44" viewBox="0 0 120 44" fill="var(--bg2)" strokeWidth="4" strokeLinecap="round" aria-hidden="true">
                  <path d="M10 22H110" stroke="var(--line2)" />
                  <circle cx="34" cy="22" r="8" stroke="var(--line2)" />
                  <circle cx="86" cy="22" r="8" stroke="var(--acc)" />
                </svg>
              }
            >
              {t("repo.chooseCommit")}
            </EmptyState>
          </aside>
        )}
      </div>
      {worktrees.dialog}
      {creating && creatingFrom && (
        <CreatePullDialog
          page={creating.page}
          branch={creatingFrom}
          title={log.commits.find((c) => c.id === creatingFrom.target)?.summary ?? ""}
          targets={targetsFor(info, creating.page, hosts)}
          onCreate={(pull) => createPull(creatingFrom, creating.page, pull)}
          onWeb={() => {
            setCreating(null);
            createOnWeb(creatingFrom, creating.page);
          }}
          onClose={() => setCreating(null)}
        />
      )}
      {merging && forge && <MergePullDialog home={forge} pull={merging} onMerge={(method) => mergePull(merging, method)} onClose={() => setMerging(null)} />}
      {rebaseBase && (
        <RebaseDialog
          repo={info.path}
          base={rebaseBase.sha}
          baseLabel={rebaseBase.label}
          onClose={() => setRebaseBase(null)}
          onDone={(ok, message, follow) => {
            setRebaseBase(null);
            if (ok) ui.toast(message, "success");
            else ui.toast(t("repo.rebaseStopped"), "error", errorToast(message));
            if (follow) noteSubmodules(follow);
            load();
          }}
        />
      )}
    </div>
  );
}
