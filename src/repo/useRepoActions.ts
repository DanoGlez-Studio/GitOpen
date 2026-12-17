import { RefObject } from "react";
import { flushSync } from "react-dom";
import { api, PullRequest } from "../api";
import { ActionState, States, useProvide } from "../commands/registry";
import { useOffering } from "../commands/offers";
import { WIP } from "../components/CommitGraph";
import type { PanelHandle } from "../components/WorkingPanel";
import type { LfsActions } from "../components/Lfs";
import type { WorktreeActions } from "../components/Worktrees";
import { stageable, whyNoCommit } from "../commit";
import { commitOf } from "../history";
import { Key, t } from "../i18n";
import { fileSize } from "../image";
import { cancelOperation } from "../operations";
import { EMPTY_QUERY, Search } from "../search";
import { undoLabel } from "../undo";
import { pushTarget } from "../pulls";
import type { Files } from "./useFiles";
import type { Join } from "./useJoin";
import type { Navigation } from "./useNavigation";
import type { Refs } from "./useRefs";
import type { Remote } from "./useRemote";
import type { Repo } from "./useRepoData";
import type { View } from "./useView";

interface Parts {
  repo: Repo;
  view: View;
  nav: Navigation;
  remote: Remote;
  files: Files;
  refs: Refs;
  join: Join;
  worktrees: WorktreeActions;
  addSubmodule: () => Promise<void>;
  lfs: LfsActions;
  panel: RefObject<PanelHandle | null>;
  searchRef: RefObject<HTMLInputElement | null>;
  search: Search;
}

const NO_PULLS: PullRequest[] = [];

/** The actions of the repository on screen, with what they need to be done. */
export function useRepoActions({ repo, view, nav, remote, files, refs, join, worktrees, addSubmodule, lfs, panel, searchRef, search }: Parts): { actions: States; abortFromBanner: () => unknown } {
  const { path, ui, info, log, status, stashes, undoInfo, busy, busyRef, operation, hasRemotes, head, headName, hosts, wipFiles, run, undo } = repo;
  const { query, setDiff, setFileView, setActivity, setComparing, setSearching, setSelected } = view;
  const { doFetch, doPull, push, request, createRequest, headPull, pulls } = remote;

  const ready = info !== null && log !== null && status !== null;
  const reading = ready ? null : t("commands.reading");
  /** The first reason that applies. */
  const why = (...reasons: [boolean | undefined, Key][]) => reading ?? (reasons.find(([applies]) => applies)?.[1] && t(reasons.find(([applies]) => applies)![1]));

  // One change at a time, from asking until it is done. Not until the view is read again: by then the buttons are back.
  const turn = repo.turn;
  const change = (off: string | null | undefined, work: () => unknown, rest: Partial<ActionState> = {}): ActionState => ({
    off: reading ?? (busy ? t("commands.waitFor", { what: busy }) : off),
    run: async () => {
      if (!busyRef.current) await turn.take(work);
    },
    ...rest,
  });

  const leaveMiddle = () => {
    setDiff(null);
    setFileView(null);
    setActivity(false);
  };
  /** Bring the uncommitted changes to the panel, ready to use. */
  const goToChanges = () =>
    flushSync(() => {
      setComparing(null);
      setSelected(WIP);
    });

  const unstaged = status?.unstaged ?? [];
  const staged = status?.staged.length ?? 0;
  const conflicts = status?.conflicted.length ?? 0;
  const canBeStaged = status ? stageable(status).length : 0;
  const noCommit = status && whyNoCommit(status, view.amend);
  const discardable = unstaged.filter((e) => !e.submodule?.foreign);
  const unborn = status?.unborn ?? false;
  const state = status?.state ?? "clean";
  const noPush = why([!hasRemotes, "commands.noRemotes"], [!info?.head, "commands.noBranch"], [head?.link?.readOnly, "panels.pushReadOnly"]);
  const gitlab = request?.service === "gitlab";
  const others = (info?.localBranches.length ?? 1) - 1 + (info?.remoteBranches.length ?? 0);
  /** The commit chosen in the graph. */
  const chosen = view.selected && commitOf(log, view.selected) ? view.selected : null;

  /** Going back to before the operation. `always`: ask even if nothing that is known would be lost. */
  const abort = async (always: boolean) => {
    let ask = always;
    if (!ask) {
      repo.setBusy(t("commands.checkingAbort"));
      ask = await api.hasResolved(path).catch(() => true);
      // Free again: what follows asks, and then runs as any other.
      repo.setBusy(null);
    }
    if (ask && !(await ui.confirm({ title: t("commands.abortAsk"), message: t("commands.abortText"), confirm: t("repo.abort"), danger: true }))) return;
    await run(() => api.sequence(path, "abort"), t("repo.aborted"));
  };
  const lfsSetup = lfs.status?.setup ?? null;
  const lfsWorks = lfsSetup === "ready" || lfsSetup === "noHook";

  const actions: States = {
    fetch: change(why([!hasRemotes, "commands.noRemotes"]), doFetch),
    pull: change(why([!hasRemotes, "commands.noRemotes"], [!info?.head, "commands.noBranch"], [!(head && pushTarget(head, hosts)), "panels.noUpstream"]), () => doPull()),
    push: change(noPush, () => push(false)),
    forcePush: change(noPush, () => push(true)),
    cancel: { off: reading ?? (operation && !operation.cancelling && operation.progress?.cancellable !== false ? null : t("commands.nothingRunning")), run: () => cancelOperation(path) },
    request: change(why([!!headPull, "commands.alreadyRequested"], [!request, "commands.cantRequest"]), () => head && createRequest(head), { text: gitlab ? t("repo.newMergeRequest") : undefined }),

    newBranch: change(why([unborn, "commands.noCommits"]), () => refs.newBranch(null, headName)),
    newTag: change(why([!info?.headTarget, "commands.noCommits"]), () => refs.newTag(info!.headTarget!)),
    stash: change(why([wipFiles === 0, "commands.noChanges"], [unborn, "commands.noCommits"]), files.stash),
    pop: change(why([stashes.length === 0, "commands.noStashes"]), () => run(() => api.stashAction(path, "pop", stashes[0].id), t("repo.stashApplied"))),
    undo: change(why([!undoInfo, "panels.undoNothingTitle"]), () => undo(undoInfo!), { text: undoInfo ? undoLabel(undoInfo) : undefined }),
    refresh: change(null, () => run(async () => pulls.refresh(), undefined, { label: t("repo.refreshing") })),

    commit: change(why([!!noCommit, noCommit!]), () => {
      if (!panel.current) goToChanges();
      return panel.current?.commit();
    }),
    stageFile: change(why([wipFiles === 0, "commands.noChanges"]), () => {
      if (!panel.current) goToChanges();
      return panel.current?.toggleFile();
    }),
    stageAll: change(why([canBeStaged === 0, "commands.nothingToStage"]), () => run(() => api.stageAll(path))),
    unstageAll: change(why([staged === 0, "commands.nothingStaged"]), () => run(() => api.unstageAll(path))),
    discardAll: change(why([discardable.length === 0, "commands.nothingToDiscard"]), () => files.discard(discardable)),

    continue: change(why([state === "clean", "commands.noOperation"], [conflicts > 0, "panels.resolveFirst"], [state === "merge", "commands.mergeNeedsCommit"]), () => run(() => api.sequence(path, "continue"), t("repo.completed"))),
    skip: change(why([state === "clean", "commands.noOperation"], [state !== "rebase" && state !== "cherry-pick", "commands.cantSkip"]), () => run(() => api.sequence(path, "skip"), t("repo.commitSkipped"))),
    abort: change(why([state === "clean", "commands.noOperation"]), () => abort(true)),

    merge: change(why([!info?.head, "commands.noBranch"], [others === 0, "commands.noOtherBranch"]), () => join.pickBranch("merge")),
    rebase: change(why([!info?.head, "commands.noBranch"], [others === 0, "commands.noOtherBranch"]), () => join.pickBranch("rebase")),
    cherryPick: change(why([!info?.head, "commands.noBranch"], [!chosen, "commands.noCommitChosen"]), () => join.pickHere(chosen!)),
    moveBranch: change(why([!chosen, "commands.noCommitChosen"], [!info?.localBranches.length, "commands.noOtherBranch"]), () => join.moveHere(chosen!)),

    addRemote: change(null, refs.addRemote),
    addSubmodule: change(null, addSubmodule),
    newWorktree: change(null, () => worktrees.create()),
    lfsTrack: change(null, () => lfs.track()),
    lfsDownload: change(why([!lfs.status?.pending, "lfs.nothingPending"], [!lfsWorks, "lfs.cantDownload"]), lfs.download, {
      text: lfs.status?.pendingBytes ? t("lfs.downloadActionSize", { size: fileSize(lfs.status.pendingBytes) }) : undefined,
    }),
    lfsSetUp: change(why([lfsSetup !== "notSetUp" && lfsSetup !== "noHook", "lfs.alreadySetUp"]), lfs.setUp),

    changes: {
      off: why([wipFiles === 0, "commands.noChanges"]),
      run: () => {
        goToChanges();
        panel.current?.focusFiles();
      },
    },
    activity: {
      off: reading,
      run: () => {
        leaveMiddle();
        setComparing(null);
        setSearching(false);
        setActivity(true);
      },
    },
    search: {
      off: reading,
      run: () => {
        searchRef.current?.focus();
        searchRef.current?.select();
      },
    },
    searchAll: {
      off: reading,
      run: () => {
        // What was typed in the quick search is a good start.
        if (search.phase === "idle" && query.trim()) search.setQuery({ ...EMPTY_QUERY, ...search.query, message: query.trim() });
        leaveMiddle();
        setSearching(true);
      },
    },
  };
  useProvide(`repo ${path}`, actions);

  // In the graph, whatever was covering it goes.
  const inGraph = (show: () => void) => {
    leaveMiddle();
    setSearching(false);
    setComparing(null);
    show();
  };
  useOffering(ready ? { info, log, status, trees: worktrees.trees, pulls: remote.forge ? pulls.list?.pulls ?? NO_PULLS : NO_PULLS } : null, {
    switchTo: (b, isRemote) => {
      const used = isRemote ? undefined : worktrees.used.get(b.name);
      if (used) worktrees.open(used);
      else if (turn.taken || busyRef.current) ui.toast(t("repo.waitBusy"));
      else refs.checkout(b.name, isRemote);
    },
    show: (target) => inGraph(() => nav.pick(target)),
    openFile: (f) => {
      setFileView(null);
      setActivity(false);
      setComparing(null);
      setSelected(WIP);
      setDiff({ source: f.source, file: f.path });
    },
    openTree: worktrees.open,
    openPull: (p) => inGraph(() => remote.showPull(p)),
  });

  // Its button is next to what it is about: it only asks if something has been resolved.
  return { actions, abortFromBanner: change(actions.abort!.off, () => abort(false)).run };
}
