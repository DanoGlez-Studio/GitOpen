import { RefObject, useEffect, useRef } from "react";
import { BranchInfo, PullMode } from "../api";
import { ariaKeys, isCombo, isComposing } from "../commands/keys";
import type { ActionId } from "../commands/list";
import { Action, hover, once, menuItem, resolve, States } from "../commands/registry";
import { keysOf, keysText, useShortcuts } from "../commands/shortcuts";
import { Key, number, t } from "../i18n";
import { Service } from "../forge";
import { Operation, progressText } from "../operations";
import { Icon } from "./icons";
import { ProgressBar } from "./ProgressBar";
import { below, Button, IconButton, moveFocus, Spinner, useUI } from "./ui";

const PULL: Record<PullMode, { label: Key; title: Key }> = {
  ff: { label: "panels.pullFf", title: "panels.pullTitleFf" },
  merge: { label: "panels.pullMerge", title: "panels.pullTitleMerge" },
  rebase: { label: "panels.pullRebase", title: "panels.pullTitleRebase" },
};

interface ToolProps {
  action: Action;
  /** Shorter than the text of the action, which is what it says on hover. */
  label: string;
  title?: string;
  count?: number;
  primary?: boolean;
}

function Tool({ action, label, title, count = 0, primary }: ToolProps) {
  const keys = keysOf(action.id);
  return (
    <button
      className={primary ? "tool primary" : "tool"}
      title={hover(action, title)}
      aria-label={count ? `${label} (${number(count)})` : label}
      aria-keyshortcuts={keys ? ariaKeys(keys) : undefined}
      disabled={action.off !== null}
      onClick={once(action.run)}
    >
      <Icon name={action.icon!} />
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
  /** What the repository can do now. */
  actions: States;
  /** False while the repository is being read for the first time, or couldn't be. */
  ready: boolean;
  /** What is being done, or null. */
  busy: string | null;
  /** The one waiting for the remote, if that is what is being done. */
  operation: Operation | null;
  head: BranchInfo | null;
  /** Where it pushes to, as text. Null if it has never been pushed. */
  target: string | null;
  pullMode: PullMode;
  onPullMode: (m: PullMode) => void;
  /** Propose the current branch: "merge request" in GitLab. Null if its remote has no web page or it is the main branch. */
  request: Service | null;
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
}

export function Toolbar(p: Props) {
  const ui = useUI();
  const { head } = p;
  const act = (id: ActionId) => resolve(id, p.actions);
  useShortcuts();
  const ahead = head?.ahead ?? 0;
  const push = act("push");
  const cancel = act("cancel");
  const searchAll = act("searchAll");
  const refresh = act("refresh");
  const findKeys = keysText("search");
  const pushFirst = ahead > 0 && p.ready;
  const progress = p.operation?.progress ?? null;

  // The text stays while it fades out.
  const lastBusy = useRef("");
  useEffect(() => {
    if (p.busy) lastBusy.current = p.busy;
  }, [p.busy]);

  return (
    <div className="toolbar" role="toolbar" aria-label={t("panels.toolbar")} onKeyDown={(e) => moveFocus(e, "button", true)}>
      <div className="tool-group">
        <Tool action={act("fetch")} label={t("panels.fetch")} title={t("panels.fetchTitle")} />
        <div className="split">
          <Tool
            action={act("pull")}
            label={t("panels.pull")}
            count={head?.behind}
            title={t(PULL[p.pullMode].title)}
          />
          <Caret
            label={t("panels.pullOptions")}
            disabled={!p.ready || !!p.busy}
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
            action={push}
            label={t("panels.push")}
            count={ahead}
            primary={pushFirst}
            title={p.target ? t("panels.pushTo", { upstream: p.target }) : t("panels.pushNew")}
          />
          <Caret
            label={t("panels.pushOptions")}
            primary={pushFirst}
            disabled={push.off !== null}
            onClick={(e) => ui.menu(below(e.currentTarget), [menuItem(act("forcePush"))])}
          />
        </div>
      </div>
      <span className="tool-sep" />
      <div className="tool-group second">
        {p.request && <Tool action={act("request")} label={t(p.request === "gitlab" ? "panels.newMergeRequest" : "panels.newPullRequest")} title={t("panels.newRequestTitle")} />}
        <Tool action={act("newBranch")} label={t("panels.branch")} title={t("panels.branchTitle")} />
        <Tool action={act("stash")} label={t("panels.stash")} title={t("panels.stashTitle")} />
        <Tool action={act("pop")} label={t("panels.pop")} title={t("panels.popTitle")} />
        <Tool action={act("undo")} label={t("panels.undo")} />
        <Tool action={act("activity")} label={t("panels.activity")} title={t("panels.activityTitle")} />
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
            <Button small className="tool-cancel" disabled={cancel.off !== null} onClick={cancel.run}>{t(p.operation.cancelling ? "sync.cancelling" : "sync.cancel")}</Button>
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
            if (isComposing(e)) return;
            if (e.key === "Enter" && !isCombo(e)) p.onJump(e.shiftKey ? -1 : 1);
            if (e.key === "Escape") p.onQuery("");
          }}
          placeholder={t("panels.search")}
          aria-label={t("panels.search")}
          spellCheck={false}
        />
        <div className="search-end">
          {p.matches === null ? (
            findKeys && <kbd>{findKeys}</kbd>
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
        <button className="tool icon-only" onClick={searchAll.run} disabled={searchAll.off !== null} title={hover(searchAll)} aria-label={searchAll.text}>
          <Icon name="filter" />
        </button>
      )}
      <button className="tool icon-only" onClick={refresh.run} disabled={refresh.off !== null} title={hover(refresh)} aria-label={refresh.text}>
        <Icon name="refresh-cw" />
      </button>
      {p.busy && <ProgressBar progress={progress} label={p.busy} />}
    </div>
  );
}
