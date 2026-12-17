import { useState } from "react";
import { BranchInfo, RepoInfo, StashEntry, SubmoduleInfo } from "../api";
import { useStored } from "./ui";

function Section({
  id,
  title,
  count,
  children,
  action,
  onMenu,
}: {
  id: string;
  title: string;
  count: number;
  children: React.ReactNode;
  action?: { label: string; title: string; onClick: () => void };
  onMenu?: (e: React.MouseEvent) => void;
}) {
  const [open, setOpen] = useStored(`gitopen.section.${id}`, true);
  return (
    <div className="side-section">
      <div className="side-title-row" onContextMenu={onMenu}>
        <button className="side-title" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className={`chevron${open ? " open" : ""}`}>▸</span>
          {title}
          <span className="count">{count}</span>
        </button>
        {action && (
          <button className="side-add" onClick={action.onClick} title={action.title} aria-label={action.title}>
            {action.label}
          </button>
        )}
      </div>
      {open && <div className="side-items">{children}</div>}
    </div>
  );
}

function SubmoduleBadge({ s }: { s: SubmoduleInfo }) {
  if (s.state === "conflicted") return <span className="badge sub-conflict">conflicto</span>;
  if (s.state === "missing") return <span className="badge sub-missing">sin descargar</span>;
  if (s.state === "moved") return <span className="badge behind">otro commit</span>;
  if (s.dirty) return <span className="badge behind">con cambios</span>;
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
          {info.head ? <>⎇ {info.head}</> : <span className="warn-text">HEAD separado</span>}
          {head?.upstream && (
            <span className="muted small"> → {head.upstream}</span>
          )}
        </div>
        <div className="repo-stats">
          {info.changedFiles > 0 ? (
            <span className="pill warn">{info.changedFiles} sin confirmar</span>
          ) : (
            <span className="pill ok">Directorio limpio</span>
          )}
          {head && head.ahead > 0 && <span className="pill">↑{head.ahead} por subir</span>}
          {head && head.behind > 0 && <span className="pill warn">↓{head.behind} por bajar</span>}
        </div>
      </div>

      <div className="side-filter">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrar ramas, etiquetas…" spellCheck={false} />
      </div>

      <div className="side-scroll">
        <Section id="local" title="Ramas locales" count={locals.length} action={{ label: "+", title: "Nueva rama", onClick: p.onNewBranch }}>
          {locals.map((b) => (
            <button
              key={b.name}
              className={`side-item${b.isHead ? " current" : ""}`}
              onClick={() => p.onPick(b.target)}
              onDoubleClick={() => !b.isHead && p.onCheckout(b.name, false)}
              onContextMenu={(e) => p.onBranchMenu(e, b, false)}
              title={`${b.name}${b.upstream ? ` → ${b.upstream}` : ""}\nDoble clic para cambiar a esta rama`}
            >
              <span className="side-icon">{b.isHead ? "✓" : "⎇"}</span>
              <span className="side-item-name">{b.name}</span>
              {b.ahead > 0 && <span className="badge ahead" title="Commits por subir">↑{b.ahead}</span>}
              {b.behind > 0 && <span className="badge behind" title="Commits por bajar">↓{b.behind}</span>}
            </button>
          ))}
          {locals.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin ramas todavía"}</div>}
        </Section>

        {[...byRemote.entries()].map(([remote, branches]) => (
          <Section key={remote} id={`remote.${remote}`} title={`Remoto: ${remote}`} count={branches.length} onMenu={(e) => p.onRemoteMenu(e, remote)}>
            {branches.map((b) => (
              <button
                key={b.name}
                className="side-item"
                onClick={() => p.onPick(b.target)}
                onDoubleClick={() => p.onCheckout(b.name, true)}
                onContextMenu={(e) => p.onBranchMenu(e, b, true)}
                title={`${b.name}\nDoble clic para traerla como rama local`}
              >
                <span className="side-icon muted">☁</span>
                <span className="side-item-name">{b.name.slice(remote.length + 1)}</span>
              </button>
            ))}
            {branches.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin ramas (haz fetch)"}</div>}
          </Section>
        ))}
        {info.remotes.length === 0 && (
          <Section id="remotes" title="Remotos" count={0} action={{ label: "+", title: "Añadir remoto", onClick: p.onAddRemote }}>
            <div className="side-empty">Sin remotos</div>
          </Section>
        )}

        <Section id="stashes" title="Stashes" count={p.stashes.length} action={{ label: "+", title: "Guardar cambios en un stash", onClick: p.onStash }}>
          {p.stashes.map((s) => (
            <button key={s.id} className="side-item" onClick={() => p.onPick(s.id)} onContextMenu={(e) => p.onStashMenu(e, s)} title={s.message}>
              <span className="side-icon muted">▤</span>
              <span className="side-item-name">{s.message.replace(/^On [^:]+: /, "").replace(/^WIP on [^:]+: /, "WIP: ")}</span>
            </button>
          ))}
          {p.stashes.length === 0 && <div className="side-empty">Sin stashes</div>}
        </Section>

        <Section id="submodules" title="Submódulos" count={submodules.length} action={{ label: "+", title: "Añadir submódulo", onClick: p.onAddSubmodule }}>
          {submodules.map((s) => (
            <button
              key={s.path}
              className="side-item"
              onDoubleClick={() => p.onSubmoduleOpen(s)}
              onKeyDown={(e) => e.key === "Enter" && p.onSubmoduleOpen(s)}
              onContextMenu={(e) => p.onSubmoduleMenu(e, s)}
              title={submoduleTitle(s)}
            >
              <span className="side-icon muted">❐</span>
              <span className="side-item-name">{s.path}</span>
              <SubmoduleBadge s={s} />
            </button>
          ))}
          {submodules.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin submódulos"}</div>}
        </Section>

        <Section id="tags" title="Etiquetas" count={tags.length}>
          {tags.map((t) => (
            <button key={t} className="side-item" onContextMenu={(e) => p.onTagMenu(e, t)} onClick={() => p.onPick(`tag:${t}`)}>
              <span className="side-icon tag-icon">◆</span>
              <span className="side-item-name">{t}</span>
            </button>
          ))}
          {tags.length === 0 && <div className="side-empty">{f ? "Nada coincide" : "Sin etiquetas"}</div>}
        </Section>
      </div>
    </aside>
  );
}
