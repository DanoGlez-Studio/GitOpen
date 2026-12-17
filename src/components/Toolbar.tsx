import { RefObject, useEffect, useRef } from "react";
import { BranchInfo, PullMode, UndoInfo } from "../api";
import { Key, number, t } from "../i18n";
import { Service } from "../forge";
import { Operation, progressText } from "../operations";
import { undoLabel } from "../undo";
import { Icon, IconName } from "./icons";
import { ProgressBar } from "./ProgressBar";
import { below, Button, IconButton, shortcut, Spinner, useUI } from "./ui";

const PULL: Record<PullMode, { label: Key; title: Key }> = {
  ff: { label: "panels.pullFf", title: "panels.pullTitleFf" },
  merge: { label: "panels.pullMerge", title: "panels.pullTitleMerge" },
  rebase: { label: "panels.pullRebase", title: "panels.pullTitleRebase" },
};

interface ToolProps {
  icon: IconName;
  label: string;
  title: string;
  count?: number;
  primary?: boolean;
  disabled: boolean;
  onClick: () => void;
}

function Tool({ icon, label, title, count = 0, primary, disabled, onClick }: ToolProps) {
  return (
    <button className={primary ? "tool primary" : "tool"} title={title} aria-label={count ? `${label} (${number(count)})` : label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
      <span className="tool-label">{label}</span>
      {count > 0 && <span className="tool-badge">{number(count)}</span>}
    </button>
  );
}

function Caret({ label, primary, disabled, onClick }: { label: string; primary?: boolean; disabled: boolean; onClick: (e: React.MouseEvent<HTMLButtonElement>) => void }) {
  return (
    <button className={primary ? "tool primary" : "tool"} title={label} aria-label={label} aria-haspopup="menu" disabled={disabled} onClick={onClick}>
      <Icon name="chevron-down" size={12} />
    </button>
  );
}

interface Props {
  /** False while the repository is being read for the first time, or couldn't be. */
  ready: boolean;
  /** What is being done, or null. */
  busy: string | null;
  /** The one waiting for the remote, if that is what is being done. */
  operation: Operation | null;
  onCancel: () => void;
  head: BranchInfo | null;
  /** Where it pushes to, as text. Null if it has never been pushed. */
  target: string | null;
  hasRemote: boolean;
  /** HEAD is on a branch. */
  onBranch: boolean;
  unborn: boolean;
  changes: number;
  stashes: number;
  pullMode: PullMode;
  onPullMode: (m: PullMode) => void;
  onFetch: () => void;
  onPull: () => void;
  onPush: (force: boolean) => void;
  /** Propose the current branch: "merge request" in GitLab. Null if its remote has no web page or it is the main branch. */
  request: Service | null;
  onRequest: () => void;
  onNewBranch: () => void;
  onStash: () => void;
  onPop: () => void;
  /** The last action that can be undone. */
  undo: UndoInfo | null;
  onUndo: () => void;
  onActivity: () => void;
  onRefresh: () => void;
  searchRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQuery: (q: string) => void;
  /** How many commits match, or null when not searching. */
  matches: number | null;
  /** Position among the matches, from 0; -1 before jumping to one. */
  matchIndex: number;
  onJump: (dir: 1 | -1) => void;
  /** The quick search only goes through this many commits, if there are more. */
  loaded: number | null;
  searching: boolean;
  onSearchAll: () => void;
}

export function Toolbar(p: Props) {
  const ui = useUI();
  const { head } = p;
  const off = !p.ready || !!p.busy;
  const ahead = head?.ahead ?? 0;
  const noPush = off || !p.hasRemote || !p.onBranch || !!head?.link?.readOnly;
  const pushFirst = ahead > 0 && p.ready;
  const progress = p.operation?.progress ?? null;

  // The text stays while it fades out.
  const lastBusy = useRef("");
  useEffect(() => {
    if (p.busy) lastBusy.current = p.busy;
  }, [p.busy]);

  return (
    <div className="toolbar" role="toolbar" aria-label={t("panels.toolbar")}>
      <div className="tool-group">
        <Tool icon="rotate-cw" label={t("panels.fetch")} title={t("panels.fetchTitle")} disabled={off || !p.hasRemote} onClick={p.onFetch} />
        <div className="split">
          <Tool
            icon="arrow-down-to-line"
            label={t("panels.pull")}
            count={head?.behind}
            title={p.target ? t(PULL[p.pullMode].title) : t("panels.noUpstream")}
            disabled={off || !p.target}
            onClick={p.onPull}
          />
          <Caret
            label={t("panels.pullOptions")}
            disabled={off}
            onClick={(e) =>
              ui.menu(below(e.currentTarget), [
                { heading: t("panels.pullMode") },
                ...(Object.keys(PULL) as PullMode[]).map((m) => ({ label: t(PULL[m].label), checked: m === p.pullMode, onClick: () => p.onPullMode(m) })),
              ])
            }
          />
        </div>
        <div className="split">
          <Tool
            icon="arrow-up-from-line"
            label={t("panels.push")}
            count={ahead}
            primary={pushFirst}
            title={head?.link?.readOnly ? t("panels.pushReadOnly") : p.target ? t("panels.pushTo", { upstream: p.target }) : t("panels.pushNew")}
            disabled={noPush}
            onClick={() => p.onPush(false)}
          />
          <Caret
            label={t("panels.pushOptions")}
            primary={pushFirst}
            disabled={noPush}
            onClick={(e) =>
              ui.menu(below(e.currentTarget), [
                { label: t("panels.forcePush"), icon: "triangle-alert", danger: true, onClick: () => p.onPush(true) },
              ])
            }
          />
        </div>
      </div>
      <span className="tool-sep" />
      <div className="tool-group second">
        {p.request && <Tool icon="git-pull-request" label={t(p.request === "gitlab" ? "panels.newMergeRequest" : "panels.newPullRequest")} title={t("panels.newRequestTitle")} disabled={off} onClick={p.onRequest} />}
        <Tool icon="git-branch" label={t("panels.branch")} title={t("panels.branchTitle")} disabled={off || p.unborn} onClick={p.onNewBranch} />
        <Tool icon="archive" label={t("panels.stash")} title={t("panels.stashTitle")} disabled={off || p.changes === 0} onClick={p.onStash} />
        <Tool icon="archive-restore" label={t("panels.pop")} title={t("panels.popTitle")} disabled={off || p.stashes === 0} onClick={p.onPop} />
        <Tool icon="undo-2" label={t("panels.undo")} title={p.undo ? `${undoLabel(p.undo)} (${shortcut("Z")})` : t("panels.undoNothingTitle")} disabled={off || !p.undo} onClick={p.onUndo} />
        <Tool icon="list" label={t("panels.activity")} title={t("panels.activityTitle")} disabled={!p.ready} onClick={p.onActivity} />
      </div>
      <span className={p.busy ? "tool-busy on" : "tool-busy"} role="status">
        {p.busy && <Spinner />}
        <span>{p.busy ?? lastBusy.current}</span>
      </span>
      {p.operation && (
        <>
          {/* Apart from the status, or screen readers would read out every step. */}
          {progressText(progress) && <span className="tool-progress" title={progress?.transfer ?? undefined}>{progressText(progress)}</span>}
          {progress?.cancellable !== false && (
            <Button small className="tool-cancel" disabled={p.operation.cancelling} onClick={p.onCancel}>{t(p.operation.cancelling ? "sync.cancelling" : "sync.cancel")}</Button>
          )}
        </>
      )}
      <span className="spacer" />
      <div className={p.matches === null ? "search" : "search on"} role="search">
        <Icon name="search" size={14} />
        <input
          ref={p.searchRef}
          value={p.query}
          disabled={!p.ready}
          onChange={(e) => p.onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") p.onJump(e.shiftKey ? -1 : 1);
            if (e.key === "Escape") p.onQuery("");
          }}
          placeholder={t("panels.search")}
          aria-label={t("panels.search")}
          spellCheck={false}
        />
        <div className="search-end">
          {p.matches === null ? (
            <kbd>{shortcut("F")}</kbd>
          ) : (
            <>
              <span role="status" title={p.loaded === null ? undefined : t("history.loadedOnly", { count: p.loaded })}>{p.matches === 0 ? t("panels.searchNone") : p.matchIndex < 0 ? number(p.matches) : t("panels.searchPosition", { i: p.matchIndex + 1, n: p.matches })}</span>
              <IconButton icon="chevron-up" label={t("panels.previousMatch")} size={22} iconSize={13} disabled={!p.matches} onClick={() => p.onJump(-1)} />
              <IconButton icon="chevron-down" label={t("panels.nextMatch")} size={22} iconSize={13} disabled={!p.matches} onClick={() => p.onJump(1)} />
            </>
          )}
        </div>
      </div>
      {/* The search has its own way out. */}
      {!p.searching && (
        <button className="tool icon-only" onClick={p.onSearchAll} disabled={!p.ready} title={t("history.searchAll")} aria-label={t("history.searchAll")}>
          <Icon name="filter" />
        </button>
      )}
      <button className="tool icon-only" onClick={p.onRefresh} disabled={off} title={t("panels.refresh")} aria-label={t("panels.refresh")}>
        <Icon name="refresh-cw" />
      </button>
      {p.busy && <ProgressBar progress={progress} label={p.busy} />}
    </div>
  );
}
