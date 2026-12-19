import { CSSProperties, ReactNode, useState } from "react";
import { BranchInfo, RepoInfo, StashEntry, SubmoduleInfo, Worktree } from "../api";
import { STATE_TEXT } from "../conflict";
import { dragClass, Dragging } from "../drag";
import { number, t } from "../i18n";
import { laneColor } from "../lanes";
import { stashName } from "../stash";
import { isCombo } from "../commands/keys";
import { Icon } from "./icons";
import { IconButton, moveFocus, Pill, Skeleton, useStored } from "./ui";
import { folderOf, WorktreeActions } from "./Worktrees";

interface SectionProps {
  id: string;
  title: string;
  count: number;
  children: ReactNode;
  action?: { title: string; onClick: () => void };
}

export function Section({ id, title, count, children, action }: SectionProps) {
  const [open, setOpen] = useStored(`gitopen.section.${id}`, true);
  return (
    <div className="side-section">
      <div className="side-title-row">
        <button className="side-title" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Icon name="chevron-down" size={12} className={open ? "chevron" : "chevron closed"} />
          {title}
          <span className="side-count">{number(count)}</span>
        </button>
        {action && <IconButton icon="plus" label={action.title} size={20} iconSize={13} onClick={action.onClick} />}
      </div>
      {open && children}
    </div>
  );
}

/** One remote and its branches. Clicking its name folds them. */
function Remote({ name, children, onMenu }: { name: string; children: ReactNode; onMenu: (e: React.MouseEvent) => void }) {
  const [open, setOpen] = useStored(`gitopen.section.remote.${name}`, true);
  return (
    <>
      <button className="side-item remote" onClick={() => setOpen(!open)} aria-expanded={open} onContextMenu={onMenu}>
        <Icon name="cloud" size={14} />
        <span className="side-name">{name}</span>
        {!open && <Icon name="chevron-down" size={12} className="chevron closed" />}
      </button>
      {open && children}
    </>
  );
}

/** The bar in the color the branch has in the graph. */
function Swatch({ lane, hollow }: { lane: number | undefined; hollow?: boolean }) {
  return <span className={hollow ? "swatch hollow" : "swatch"} style={{ "--lane": laneColor(lane) } as CSSProperties} />;
}

function SubmoduleBadge({ s }: { s: SubmoduleInfo }) {
  if (s.state === "conflicted") return <Pill tone="bad">{t("panels.submoduleConflict")}</Pill>;
  if (s.state === "missing") return <Pill>{t("panels.submoduleMissing")}</Pill>;
  if (s.state === "moved") return <Pill tone="warn">{t("panels.submoduleMoved")}</Pill>;
  if (s.dirty) return <Pill tone="warn">{t("panels.submoduleDirty")}</Pill>;
  return null;
}

function submoduleTitle(s: SubmoduleInfo): string {
  return [
    s.path,
    s.url,
    s.checkedOut &&
      (s.branch
        ? t("panels.submoduleOnBranch", { sha: s.checkedOut.slice(0, 7), branch: s.branch })
        : t("panels.submoduleDetached", { sha: s.checkedOut.slice(0, 7) })),
    s.state === "moved" && s.recorded && t("panels.submoduleRecorded", { sha: s.recorded.slice(0, 7) }),
    s.dirty && t("panels.submoduleDirtyInside"),
    s.looseCommits > 0 && t("panels.submoduleLoose", { n: s.looseCommits }),
    s.state === "missing" ? t("panels.submoduleDownloadHint") : t("panels.submoduleOpenHint"),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Two lines: the folder, and what is in it. */
function WorktreeItem({ w, changes, actions, onPick }: { w: Worktree; changes: number; actions: WorktreeActions; onPick: (id: string) => void }) {
  const locked = w.locked === null ? null : w.locked ? t("worktrees.lockedWhy", { reason: w.locked }) : t("worktrees.locked");
  const state = STATE_TEXT[w.state] ? t(STATE_TEXT[w.state]) : null;
  const files = changes > 0 ? t("worktrees.changes", { n: changes }) : null;
  const title = [
    w.path,
    w.main && t("worktrees.main"),
    files,
    state,
    locked,
    w.missing ? t("worktrees.missingHint") : w.current ? t("worktrees.current") : !w.bare && t("worktrees.openHint"),
  ];
  return (
    <button
      className={w.current ? "side-item tall current" : "side-item tall"}
      aria-current={w.current || undefined}
      onClick={() => w.head && onPick(w.head)}
      onDoubleClick={() => actions.open(w)}
      onKeyDown={(e) => e.key === "Enter" && !isCombo(e) && actions.open(w)}
      onContextMenu={(e) => actions.menu(e, w)}
      title={title.filter(Boolean).join("\n")}
    >
      <Icon name="folder-tree" size={14} />
      <span className="side-two">
        <span className="side-name">{folderOf(w)}</span>
        <span className="side-sub">{w.bare ? t("worktrees.bare") : w.branch ?? (w.head ? t("worktrees.detached", { sha: w.head.slice(0, 7) }) : "")}</span>
      </span>
      {locked && <span role="img" aria-label={locked} className="side-lock"><Icon name="lock" size={12} /></span>}
      {w.missing ? <Pill tone="bad">{t("worktrees.missing")}</Pill> : state ? <Pill tone="warn">{state}</Pill> : files && <Pill tone="warn"><span aria-label={files}>{number(changes)}</span></Pill>}
    </button>
  );
}

interface Props {
  info: RepoInfo;
  /** Where the current branch pushes to, as text. */
  target: string | null;
  stashes: StashEntry[];
  submodules: SubmoduleInfo[];
  conflicts: number;
  /** The graph lane of a commit, if it is in the history shown. */
  laneOf: (commit: string) => number | undefined;
  /** Whether the graph shows a branch, or the user has hidden it. */
  inGraph: (branch: string, remote: boolean) => boolean;
  onPick: (target: string) => void;
  onCheckout: (branch: string, remote: boolean) => void;
  onBranchMenu: (e: React.MouseEvent, b: BranchInfo, remote: boolean) => void;
  onTagMenu: (e: React.MouseEvent, tag: string) => void;
  /** The stash on show in the panel, if any. */
  stash: string | null;
  onStashMenu: (e: React.MouseEvent, s: StashEntry) => void;
  onRemoteMenu: (e: React.MouseEvent, remote: string) => void;
  onAddRemote: () => void;
  onSubmoduleOpen: (s: SubmoduleInfo) => void;
  onSubmoduleMenu: (e: React.MouseEvent, s: SubmoduleInfo) => void;
  onAddSubmodule: () => void;
  worktrees: WorktreeActions;
  /** While something is dragged: branches can be dragged from here and dropped here. */
  drag: Dragging | null;
  /** The section of pull requests, given what the filter lets through. */
  pulls: (match: (text: string) => boolean) => ReactNode;
  /** The section of Git LFS, likewise. */
  lfs: (match: (text: string) => boolean) => ReactNode;
}

export function Sidebar(p: Props) {
  const { info } = p;
  const [filter, setFilter] = useState("");
  const f = filter.trim().toLowerCase();
  const match = (s: string) => !f || s.toLowerCase().includes(f);

  const byRemote = new Map<string, BranchInfo[]>(info.remotes.map((r) => [r, []]));
  for (const b of info.remoteBranches) {
    const remote = info.remotes.find((r) => b.name.startsWith(r + "/")) ?? b.name.split("/")[0];
    if (match(b.name)) byRemote.set(remote, [...(byRemote.get(remote) ?? []), b]);
  }
  const locals = info.localBranches.filter((b) => match(b.name));
  const tags = info.tags.filter(match);
  const submodules = p.submodules.filter((s) => match(s.path));
  const { trees, used } = p.worktrees;
  // The main one alone is what the rest of the view is already about.
  const worktrees = trees.length > 1 ? trees.filter((w) => match(`${folderOf(w)} ${w.branch ?? ""}`)) : [];
  const usedIn = (branch: string) => used.has(branch) && t("worktrees.usedIn", { folder: folderOf(used.get(branch)!) });
  const head = info.localBranches.find((b) => b.isHead);

  return (
    <aside className="sidebar" aria-label={t("commands.sidebar")}>
      <div className="repo-head">
        <div className="repo-name" title={info.path}>{info.name}</div>
        <div className="repo-branch">
          <Icon name="git-branch" size={13} />
          <span title={p.target ? `${info.head} → ${p.target}` : undefined}>
            {info.head ?? <span className="warn-text">{t("panels.detachedHead")}</span>}
            {p.target && <span className="muted"> → {p.target}</span>}
          </span>
        </div>
        <div className="repo-stats">
          {info.changedFiles > 0 ? <Pill tone="warn">{t("panels.uncommitted", { n: info.changedFiles })}</Pill> : <Pill>{t("panels.clean")}</Pill>}
          {info.worktreeOf && <Pill>{t("worktrees.of", { name: info.worktreeOf })}</Pill>}
          {p.conflicts > 0 && <Pill tone="bad">{t("panels.inConflict", { n: p.conflicts })}</Pill>}
          {head && head.ahead > 0 && <Pill><Icon name="arrow-up" size={11} />{t("panels.toPush", { n: head.ahead })}</Pill>}
          {head && head.behind > 0 && <Pill tone="warn"><Icon name="arrow-down" size={11} />{t("panels.toPull", { n: head.behind })}</Pill>}
        </div>
      </div>

      <div className="side-filter">
        <Icon name="search" size={13} />
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("panels.filter")} aria-label={t("panels.filter")} spellCheck={false} />
      </div>

      <div className="side-scroll" data-autoscroll="" onKeyDown={(e) => moveFocus(e, ".side-title, .side-item")}>
        <Section id="local" title={t("panels.localBranches")} count={locals.length}>
          {locals.map((b) => (
            <button
              key={b.name}
              data-ref={`refs/heads/${b.name}`}
              className={`side-item${b.isHead ? " current" : ""}${p.inGraph(b.name, false) ? "" : " off"}${dragClass(p.drag, { kind: "branch", ref: `refs/heads/${b.name}` })}`}
              aria-current={b.isHead || undefined}
              onClick={() => p.onPick(b.target)}
              onDoubleClick={() => !b.isHead && p.onCheckout(b.name, false)}
              onContextMenu={(e) => p.onBranchMenu(e, b, false)}
              title={`${b.name}${b.upstream ? ` → ${b.upstream}` : ""}${b.isHead ? `\n${t("panels.currentBranch")}` : `\n${usedIn(b.name) || t("panels.switchHint")}`}`}
            >
              <Swatch lane={p.laneOf(b.target)} />
              <span className="side-name">{b.name}</span>
              {used.has(b.name) && <span role="img" aria-label={usedIn(b.name) || ""} className="side-lock"><Icon name="folder-tree" size={12} /></span>}
              {b.ahead > 0 && <span className="counter ahead" title={t("panels.commitsToPush")}>↑{number(b.ahead)}</span>}
              {b.behind > 0 && <span className="counter behind" title={t("panels.commitsToPull")}>↓{number(b.behind)}</span>}
            </button>
          ))}
          {locals.length === 0 && <div className="side-empty">{f ? t("panels.noMatches") : t("panels.noBranches")}</div>}
        </Section>

        <Section id="remotes" title={t("panels.remotes")} count={byRemote.size} action={info.remotes.length === 0 ? { title: t("panels.addRemote"), onClick: p.onAddRemote } : undefined}>
          {[...byRemote.entries()].map(([remote, branches]) => (
            <Remote key={remote} name={remote} onMenu={(e) => p.onRemoteMenu(e, remote)}>
              {branches.map((b) => (
                <button
                  key={b.name}
                  data-ref={`refs/remotes/${b.name}`}
                  className={`side-item nested${p.inGraph(b.name, true) ? "" : " off"}${dragClass(p.drag, { kind: "branch", ref: `refs/remotes/${b.name}` })}`}
                  onClick={() => p.onPick(b.target)}
                  onDoubleClick={() => p.onCheckout(b.name, true)}
                  onContextMenu={(e) => p.onBranchMenu(e, b, true)}
                  title={`${b.name}\n${t("panels.trackHint")}`}
                >
                  <Swatch lane={p.laneOf(b.target)} hollow />
                  <span className="side-name">{b.name.slice(remote.length + 1)}</span>
                </button>
              ))}
              {branches.length === 0 && <div className="side-empty">{f ? t("panels.noMatches") : t("panels.remoteEmpty")}</div>}
            </Remote>
          ))}
          {byRemote.size === 0 && <div className="side-empty">{t("panels.noRemotes")}</div>}
        </Section>

        {p.pulls(match)}

        <Section id="stashes" title={t("panels.stashes")} count={p.stashes.length}>
          {p.stashes.map((s) => (
            <button key={s.id} className="side-item" aria-current={p.stash === s.id || undefined} onClick={() => p.onPick(s.id)} onContextMenu={(e) => p.onStashMenu(e, s)} title={s.message}>
              <Icon name="archive" size={14} />
              <span className="side-name">{stashName(s.message).title}</span>
            </button>
          ))}
          {p.stashes.length === 0 && <div className="side-empty">{t("panels.noStashes")}</div>}
        </Section>

        <Section id="submodules" title={t("panels.submodules")} count={submodules.length} action={{ title: t("panels.addSubmodule"), onClick: p.onAddSubmodule }}>
          {submodules.map((s) => (
            <button
              key={s.path}
              className="side-item"
              onDoubleClick={() => p.onSubmoduleOpen(s)}
              onKeyDown={(e) => e.key === "Enter" && !isCombo(e) && p.onSubmoduleOpen(s)}
              onContextMenu={(e) => p.onSubmoduleMenu(e, s)}
              title={submoduleTitle(s)}
            >
              <Icon name="box" size={14} />
              <span className="side-name">{s.path}</span>
              <SubmoduleBadge s={s} />
            </button>
          ))}
          {submodules.length === 0 && <div className="side-empty">{f ? t("panels.noMatches") : t("panels.noSubmodules")}</div>}
        </Section>

        <Section id="worktrees" title={t("worktrees.title")} count={worktrees.length} action={{ title: t("worktrees.add"), onClick: () => p.worktrees.create() }}>
          {worktrees.map((w) => <WorktreeItem key={w.id} w={w} changes={w.current ? info.changedFiles : w.changes ?? 0} actions={p.worktrees} onPick={p.onPick} />)}
          {worktrees.length === 0 && <div className="side-empty">{f && trees.length > 1 ? t("panels.noMatches") : t("worktrees.none")}</div>}
        </Section>

        {p.lfs(match)}

        <Section id="tags" title={t("panels.tags")} count={tags.length}>
          {tags.map((tag) => (
            <button key={tag} className="side-item" onContextMenu={(e) => p.onTagMenu(e, tag)} onClick={() => p.onPick(`tag:${tag}`)}>
              <Icon name="tag" size={14} />
              <span className="side-name">{tag}</span>
            </button>
          ))}
          {tags.length === 0 && <div className="side-empty">{f ? t("panels.noMatches") : t("panels.noTags")}</div>}
        </Section>
      </div>
    </aside>
  );
}

/** The sidebar while the repository is being read. */
export function SidebarSkeleton() {
  return (
    <aside className="sidebar">
      <div className="skeleton-lines">
        <Skeleton width={140} height={14} />
        <Skeleton width={110} />
        <Skeleton width={180} height={18} />
        <Skeleton width="100%" height={30} />
        {[[70, 20], [55, 20], [62, 20], [40, 8], [58, 20], [50, 20], [40, 8], [45, 20]].map(([w, left], i) => (
          <Skeleton key={i} width={`${w}%`} style={{ marginLeft: left }} />
        ))}
      </div>
    </aside>
  );
}
