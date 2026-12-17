import { CSSProperties, ReactNode, useState } from "react";
import { BranchInfo, RepoInfo, StashEntry, SubmoduleInfo } from "../api";
import { laneColor } from "../lanes";
import { Icon } from "./icons";
import { IconButton, Pill, Skeleton, useStored } from "./ui";

interface SectionProps {
  id: string;
  title: string;
  count: number;
  children: ReactNode;
  action?: { title: string; onClick: () => void };
}

function Section({ id, title, count, children, action }: SectionProps) {
  const [open, setOpen] = useStored(`gitopen.section.${id}`, true);
  return (
    <div className="side-section">
      <div className="side-title-row">
        <button className="side-title" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Icon name="chevron-down" size={12} className={open ? "chevron" : "chevron closed"} />
          {title}
          <span className="side-count">{count}</span>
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
  if (s.state === "conflicted") return <Pill tone="bad">conflicto</Pill>;
  if (s.state === "missing") return <Pill>sin descargar</Pill>;
  if (s.state === "moved") return <Pill tone="warn">otro commit</Pill>;
  if (s.dirty) return <Pill tone="warn">con cambios</Pill>;
  return null;
}

function submoduleTitle(s: SubmoduleInfo): string {
  return [
    s.path,
    s.url,
    s.checkedOut && `En ${s.checkedOut.slice(0, 7)} (${s.branch ? `rama ${s.branch}` : "HEAD separado"})`,
    s.state === "moved" && `Este repositorio registra ${s.recorded?.slice(0, 7)}`,
    s.dirty && "Con cambios sin confirmar dentro",
    s.looseCommits > 0 && `${s.looseCommits} ${s.looseCommits === 1 ? "commit" : "commits"} sin rama`,
    s.state === "missing" ? "Doble clic para descargarlo" : "Doble clic para abrirlo en una pestaña",
  ]
    .filter(Boolean)
    .join("\n");
}

interface Props {
  info: RepoInfo;
  stashes: StashEntry[];
  submodules: SubmoduleInfo[];
  conflicts: number;
  /** The graph lane of a commit, if it is in the history shown. */
  laneOf: (commit: string) => number | undefined;
  onPick: (target: string) => void;
  onCheckout: (branch: string, remote: boolean) => void;
  onBranchMenu: (e: React.MouseEvent, b: BranchInfo, remote: boolean) => void;
  onTagMenu: (e: React.MouseEvent, tag: string) => void;
  onStashMenu: (e: React.MouseEvent, s: StashEntry) => void;
  onRemoteMenu: (e: React.MouseEvent, remote: string) => void;
  onNewBranch: () => void;
  onAddRemote: () => void;
  onStash: () => void;
  onSubmoduleOpen: (s: SubmoduleInfo) => void;
  onSubmoduleMenu: (e: React.MouseEvent, s: SubmoduleInfo) => void;
  onAddSubmodule: () => void;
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
  const head = info.localBranches.find((b) => b.isHead);

  return (
    <aside className="sidebar">
      <div className="repo-head">
        <div className="repo-name" title={info.path}>{info.name}</div>
        <div className="repo-branch">
          <Icon name="git-branch" size={13} />
          <span title={head?.upstream ? `${info.head} → ${head.upstream}` : undefined}>
            {info.head ?? <span className="warn-text">HEAD separado</span>}
            {head?.upstream && <span className="muted"> → {head.upstream}</span>}
          </span>
        </div>
        <div className="repo-stats">
          {info.changedFiles > 0 ? <Pill tone="warn">{info.changedFiles} sin confirmar</Pill> : <Pill>Directorio limpio</Pill>}
          {p.conflicts > 0 && <Pill tone="bad">{p.conflicts} en conflicto</Pill>}
          {head && head.ahead > 0 && <Pill><Icon name="arrow-up" size={11} />{head.ahead} por subir</Pill>}
          {head && head.behind > 0 && <Pill tone="warn"><Icon name="arrow-down" size={11} />{head.behind} por bajar</Pill>}
        </div>
      </div>

      <div className="side-filter">
        <Icon name="search" size={13} />
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrar ramas y etiquetas" aria-label="Filtrar ramas y etiquetas" spellCheck={false} />
      </div>

      <div className="side-scroll">
        <Section id="local" title="Ramas locales" count={locals.length} action={{ title: "Nueva rama", onClick: p.onNewBranch }}>
          {locals.map((b) => (
            <button
              key={b.name}
              className={`side-item${b.isHead ? " current" : ""}`}
              aria-current={b.isHead || undefined}
              onClick={() => p.onPick(b.target)}
              onDoubleClick={() => !b.isHead && p.onCheckout(b.name, false)}
              onContextMenu={(e) => p.onBranchMenu(e, b, false)}
              title={`${b.name}${b.upstream ? ` → ${b.upstream}` : ""}${b.isHead ? "\nRama actual" : "\nDoble clic para cambiar a esta rama"}`}
            >
              <Swatch lane={p.laneOf(b.target)} />
              <span className="side-name">{b.name}</span>
              {b.ahead > 0 && <span className="counter ahead" title="Commits por subir">↑{b.ahead}</span>}
              {b.behind > 0 && <span className="counter behind" title="Commits por bajar">↓{b.behind}</span>}
            </button>
          ))}
          {locals.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin ramas todavía"}</div>}
        </Section>

        <Section id="remotes" title="Remotos" count={byRemote.size} action={info.remotes.length === 0 ? { title: "Añadir remoto", onClick: p.onAddRemote } : undefined}>
          {[...byRemote.entries()].map(([remote, branches]) => (
            <Remote key={remote} name={remote} onMenu={(e) => p.onRemoteMenu(e, remote)}>
              {branches.map((b) => (
                <button
                  key={b.name}
                  className="side-item nested"
                  onClick={() => p.onPick(b.target)}
                  onDoubleClick={() => p.onCheckout(b.name, true)}
                  onContextMenu={(e) => p.onBranchMenu(e, b, true)}
                  title={`${b.name}\nDoble clic para traerla como rama local`}
                >
                  <Swatch lane={p.laneOf(b.target)} hollow />
                  <span className="side-name">{b.name.slice(remote.length + 1)}</span>
                </button>
              ))}
              {branches.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin ramas (haz fetch)"}</div>}
            </Remote>
          ))}
          {byRemote.size === 0 && <div className="side-empty">Sin remotos</div>}
        </Section>

        <Section id="stashes" title="Stashes" count={p.stashes.length} action={{ title: "Guardar cambios en un stash", onClick: p.onStash }}>
          {p.stashes.map((s) => (
            <button key={s.id} className="side-item" onClick={() => p.onPick(s.id)} onContextMenu={(e) => p.onStashMenu(e, s)} title={s.message}>
              <Icon name="archive" size={14} />
              <span className="side-name">{s.message.replace(/^On [^:]+: /, "").replace(/^WIP on [^:]+: /, "WIP: ")}</span>
            </button>
          ))}
          {p.stashes.length === 0 && <div className="side-empty">Sin stashes</div>}
        </Section>

        <Section id="submodules" title="Submódulos" count={submodules.length} action={{ title: "Añadir submódulo", onClick: p.onAddSubmodule }}>
          {submodules.map((s) => (
            <button
              key={s.path}
              className="side-item"
              onDoubleClick={() => p.onSubmoduleOpen(s)}
              onKeyDown={(e) => e.key === "Enter" && p.onSubmoduleOpen(s)}
              onContextMenu={(e) => p.onSubmoduleMenu(e, s)}
              title={submoduleTitle(s)}
            >
              <Icon name="box" size={14} />
              <span className="side-name">{s.path}</span>
              <SubmoduleBadge s={s} />
            </button>
          ))}
          {submodules.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin submódulos"}</div>}
        </Section>

        <Section id="tags" title="Etiquetas" count={tags.length}>
          {tags.map((t) => (
            <button key={t} className="side-item" onContextMenu={(e) => p.onTagMenu(e, t)} onClick={() => p.onPick(`tag:${t}`)}>
              <Icon name="tag" size={14} />
              <span className="side-name">{t}</span>
            </button>
          ))}
          {tags.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin etiquetas"}</div>}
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
