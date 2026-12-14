import { useState } from "react";
import { BranchInfo, RepoInfo } from "../api";

function Section({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="side-section">
      <button className="side-title" onClick={() => setOpen(!open)}>
        <span className={`chevron${open ? " open" : ""}`}>▸</span>
        {title}
        <span className="count">{count}</span>
      </button>
      {open && <div className="side-items">{children}</div>}
    </div>
  );
}

function BranchItem({ b, label, onPick }: { b: BranchInfo; label: string; onPick: (target: string) => void }) {
  return (
    <button className={`side-item${b.isHead ? " current" : ""}`} onClick={() => onPick(b.target)} title={b.upstream ? `Sigue a ${b.upstream}` : b.name}>
      <span className="side-item-name">{label}</span>
      {b.ahead > 0 && <span className="badge ahead" title="Commits por subir">↑{b.ahead}</span>}
      {b.behind > 0 && <span className="badge behind" title="Commits por bajar">↓{b.behind}</span>}
    </button>
  );
}

export function Sidebar({ info, onPick }: { info: RepoInfo; onPick: (target: string) => void }) {
  const byRemote = new Map<string, BranchInfo[]>();
  for (const b of info.remoteBranches) {
    const remote = info.remotes.find((r) => b.name.startsWith(r + "/")) ?? b.name.split("/")[0];
    byRemote.set(remote, [...(byRemote.get(remote) ?? []), b]);
  }

  return (
    <aside className="sidebar">
      <div className="repo-head">
        <div className="repo-name">{info.name}</div>
        <div className="repo-branch">
          {info.head ? <>⎇ {info.head}</> : <span className="muted">HEAD separado</span>}
        </div>
        <div className="repo-stats">
          {info.changedFiles > 0 ? (
            <span className="pill warn">{info.changedFiles} cambios sin confirmar</span>
          ) : (
            <span className="pill ok">Directorio limpio</span>
          )}
          {info.stashes > 0 && <span className="pill">{info.stashes} stash</span>}
        </div>
      </div>

      <div className="side-scroll">
        <Section title="Ramas locales" count={info.localBranches.length}>
          {info.localBranches.map((b) => (
            <BranchItem key={b.name} b={b} label={b.name} onPick={onPick} />
          ))}
        </Section>

        {[...byRemote.entries()].map(([remote, branches]) => (
          <Section key={remote} title={`Remoto: ${remote}`} count={branches.length}>
            {branches.map((b) => (
              <BranchItem key={b.name} b={b} label={b.name.slice(remote.length + 1)} onPick={onPick} />
            ))}
          </Section>
        ))}

        {info.tags.length > 0 && (
          <Section title="Etiquetas" count={info.tags.length}>
            {info.tags.map((t) => (
              <div key={t} className="side-item static">
                <span className="side-item-name">◆ {t}</span>
              </div>
            ))}
          </Section>
        )}
      </div>
    </aside>
  );
}
