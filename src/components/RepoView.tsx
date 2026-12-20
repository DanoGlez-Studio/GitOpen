import { CSSProperties, lazy, Suspense, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, RepoInfo, Worktree } from "../api";
import type { ActionId } from "../commands/list";
import { once, resolve } from "../commands/registry";
import { STATE_TEXT } from "../conflict";
import { refName as nameOf } from "../compare";
import { Dragging, Thing } from "../drag";
import { ALL_BRANCHES, commitOf, isShown, refName } from "../history";
import { listed, t, tx } from "../i18n";
import { useLfs } from "../lfs";
import { pushTarget, targetsFor } from "../pulls";
import { useFiles } from "../repo/useFiles";
import { useNavigation } from "../repo/useNavigation";
import { useJoin } from "../repo/useJoin";
import { useRefs } from "../repo/useRefs";
import { useRepoActions } from "../repo/useRepoActions";
import { useRemote } from "../repo/useRemote";
import { errorToast, useRepoData } from "../repo/useRepoData";
import { useSubmodules } from "../repo/useSubmodules";
import { useView } from "../repo/useView";
import { useSearch } from "../search";
import { useWorktrees } from "../worktrees";
import { ActivityView } from "./ActivityView";
import { CommitGraph, WIP } from "./CommitGraph";
import { CommitPanel, PanelSkeleton } from "./CommitPanel";
import { ComparePanel, CompareView } from "./CompareView";
import { DiffTarget, DiffView, inHistory } from "./DiffView";
import { FileView } from "./FileView";
import { GraphFilter } from "./GraphFilter";
import { useLfsActions } from "./Lfs";
import { CreatePullDialog, MergePullDialog } from "./PullDialogs";
import { PullPanel } from "./PullPanel";
import { PullSection } from "./PullSection";
import { RebaseDialog } from "./RebaseDialog";
import { SearchView } from "./SearchView";
import { Sidebar, SidebarSkeleton } from "./Sidebar";
import { restoreLabel, StashPanel } from "./StashPanel";
import { Icon } from "./icons";
import { Toolbar } from "./Toolbar";
import { below, Button, EmptyState, ErrorState, IconButton, Resizer, Skeleton, SkeletonLines, useMedia, useStored } from "./ui";
import { PanelHandle, WorkingPanel } from "./WorkingPanel";
import { useDrag } from "./useDrag";
import { useWorktreeActions } from "./Worktrees";

// CodeMirror is only loaded when there is a conflict to resolve.
const ConflictEditor = lazy(() => import("./ConflictEditor"));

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
  const view = useView();
  const repo = useRepoData({ path, view, onLoaded, onOpenRepo });
  const nav = useNavigation(repo, view);
  const remote = useRemote(repo, view, nav);
  const { ui, info, status, stashes, submodules, error, version, log, reader, data, fresh, filter, setRefFilter, busy, setBusy, operation, hasRemotes, head, headName, hosts, wipFiles, load, noteSubmodules, run, runRemote } = repo;
  const trees = useWorktrees(path, data.current?.refs ?? null, onWorktrees);
  const worktrees = useWorktreeActions({ path, info, trees, run, onBusy: setBusy, onOpen: onOpenRepo, onGone: onWorktreesGone, onMoved: onWorktreeMoved, onFollow: noteSubmodules });

  const lfs = useLfsActions({ path, lfs: useLfs(path, status, version), busy: busy !== null, run, runRemote });
  const files = useFiles(repo, nav);
  const { openSubmodule, addSubmodule, submoduleMenu } = useSubmodules(repo, view, files, onOpenRepo);
  const join = useJoin(repo, remote, worktrees);
  const refs = useRefs(repo, view, nav, remote, worktrees, join, onOpenRepo);
  const { newBranch, checkout, branchMenu, tagMenu, addRemote, remoteMenu, commitMenu, refMenu, activate } = refs;
  const { selected, setSelected, reveal, diff, setDiff, fileView, setFileView, activity, setActivity, comparing, setComparing, wholeFile, setWholeFile, rebaseBase, setRebaseBase, query, setQuery, matchIndex, graphView, searching, setSearching } = view;
  const { comparison, stashOnShow, matches, matchSet, reaching, pick, select, compareClick, jumpMatch, openFileView } = nav;
  const { pullMode, setPullMode, request, createOnWeb, requests, forge, pulls, pullMarks, headPull, pullOnShow, creating, setCreating, merging, setMerging, showPull, checkoutPull, createPull, mergePull } = remote;
  const { discard, restoreFile, stashAction, stashMenu, fileMenu, revealFile, wipMenu } = files;

  // A small window has widths of its own, so it doesn't squeeze the history with those of a big one.
  const small = useMedia("(max-width: 1000px)");
  const [sideWidth, setSideWidth] = useStored(small ? "gitopen.sideWidth.small" : "gitopen.sideWidth", small ? 200 : 248);
  const [panelWidth, setPanelWidth] = useStored(small ? "gitopen.panelWidth.small" : "gitopen.panelWidth", small ? 280 : 352);
  // Notices appear beside the panel: over it, they would cover the button to commit.
  useEffect(() => {
    document.documentElement.style.setProperty("--beside", `${panelWidth}px`);
    return () => void document.documentElement.style.removeProperty("--beside");
  }, [panelWidth]);
  const searchRef = useRef<HTMLInputElement>(null);
  const search = useSearch(path);
  // The notice about branches that can't be shown, closed while they are the same ones.
  const [brokenSeen, setBrokenSeen] = useState("");

  const panel = useRef<PanelHandle>(null);
  const { actions, abortFromBanner } = useRepoActions({ repo, view, nav, remote, files, refs, join, worktrees, addSubmodule, lfs, panel, searchRef, search });
  const act = (id: ActionId) => resolve(id, actions);

  const ready = info !== null && log !== null && status !== null;

  // Dropping a branch or a commit opens a menu of what it can do there.
  const labelOf = (what: Thing) => {
    if (what.kind === "branch") return nameOf(what.ref);
    const c = commitOf(log, what.id);
    return c ? `${c.shortId} ${c.summary}` : what.id.slice(0, 7);
  };
  const drag = useDrag({
    describe: (what, on) => {
      if (!join.facts) return null;
      const look = { label: labelOf(what), icon: what.kind === "branch" ? ("git-branch" as const) : ("git-commit" as const) };
      const drop = on && join.drop(what, on);
      if (!on || !drop) return { ...look, text: null, ok: false };
      if (drop.off) return { ...look, text: t(drop.off.key, drop.off.params), ok: false };
      const text =
        what.kind === "commit" ? t("repo.cherryPickInto", { branch: info?.head ?? "" })
        : on.kind === "branch" ? t("drag.dropOn", { branch: nameOf(on.ref) })
        : t("drag.moveTo", { branch: nameOf(what.ref), sha: on.id.slice(0, 7) });
      return { ...look, text, ok: true };
    },
    onDrop: join.dropMenu,
  });
  const dragging: Dragging | null = drag.dragged && { what: drag.dragged, can: (on) => join.drop(drag.dragged!, on)?.off === null };

  const toolbar = (
    <Toolbar
      ready={ready}
      busy={busy}
      operation={operation}
      actions={actions}
      head={head}
      target={head && pushTarget(head, hosts)}
      pullMode={pullMode}
      onPullMode={setPullMode}
      request={headPull ? null : request?.service ?? null}
      searchRef={searchRef}
      query={query}
      onQuery={setQuery}
      matches={matches && matches.length}
      matchIndex={matchIndex}
      onJump={jumpMatch}
      loaded={log && log.commits.length < log.total ? log.commits.length : null}
      searching={searching && !diff && !fileView}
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
          {(status.state === "rebase" || status.state === "cherry-pick") && <Button small disabled={act("skip").off !== null} onClick={once(act("skip").run)}>{act("skip").text}</Button>}
          <Button small disabled={act("abort").off !== null} onClick={once(abortFromBanner)}>{t("repo.abort")}</Button>
          {/* A merge ends with a commit, and the panel has that button already. */}
          {status.state !== "merge" && (
            <Button small variant="primary" disabled={act("continue").off !== null} title={act("continue").off ?? undefined} onClick={once(act("continue").run)}>
              {t("repo.continue")}
            </Button>
          )}
        </div>
      )}

      {lfs.banner(actions)}

      {log.broken.length > 0 && log.broken.join() !== brokenSeen && (
        <div className="state-banner" role="status" title={log.broken.join("\n")}>
          <Icon name="triangle-alert" />
          <strong>{t("repo.broken", { n: log.broken.length })}</strong>
          <span>{t("repo.brokenText", { names: listed(log.broken.slice(0, 3).map((ref) => ref.split("/").slice(2).join("/"))) + (log.broken.length > 3 ? "…" : "") })}</span>
          <span className="spacer" />
          <IconButton icon="x" label={t("app.close")} onClick={() => setBrokenSeen(log.broken.join())} />
        </div>
      )}

      <div className="repo-view" style={layout} onPointerDown={drag.onPointerDown}>
        {drag.ghost}
        <Sidebar
          drag={dragging}
          lfs={(match) => lfs.section(actions, match)}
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
                const back = await api.canUndo(path, { kind: "reset", mode: "keep", sha: e.id }).catch(() => false);
                const ok = await ui.confirm({
                  title: t("repo.returnAsk", { sha: e.shortId }),
                  message: tx(back ? "repo.returnText" : "repo.returnFinal", { branch: headName, commit: <code>{e.summary}</code> }),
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
                drag={dragging}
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
          <WorkingPanel handle={panel} actions={actions} amend={view.amend} onAmend={view.setAmend} repo={info.path} status={status} submodules={submodules} openDiff={diff} onOpenFile={setDiff} run={run} onFileView={openFileView} onDiscard={discard} lfs={lfs.marked} onTrack={lfs.track} />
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
