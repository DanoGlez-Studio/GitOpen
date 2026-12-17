import { RefObject, useEffect, useRef } from "react";
import { BranchInfo, PullMode, UndoInfo } from "../api";
import { undoLabel } from "../undo";
import { Icon, IconName } from "./icons";
import { below, IconButton, shortcut, Spinner, useUI } from "./ui";

const PULL_LABEL: Record<PullMode, string> = {
  ff: "Solo avance rápido (fast-forward)",
  merge: "Con merge",
  rebase: "Con rebase",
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
    <button className={primary ? "tool primary" : "tool"} title={title} aria-label={count ? `${label} (${count})` : label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
      <span className="tool-label">{label}</span>
      {count > 0 && <span className="tool-badge">{count}</span>}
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
  head: BranchInfo | null;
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
}

export function Toolbar(p: Props) {
  const ui = useUI();
  const { head } = p;
  const off = !p.ready || !!p.busy;
  const ahead = head?.ahead ?? 0;
  const noPush = off || !p.hasRemote || !p.onBranch;
  const pushFirst = ahead > 0 && p.ready;

  // The text stays while it fades out.
  const lastBusy = useRef("");
  useEffect(() => {
    if (p.busy) lastBusy.current = p.busy;
  }, [p.busy]);

  return (
    <div className="toolbar" role="toolbar" aria-label="Acciones del repositorio">
      <div className="tool-group">
        <Tool icon="rotate-cw" label="Fetch" title="Traer cambios de todos los remotos" disabled={off || !p.hasRemote} onClick={p.onFetch} />
        <div className="split">
          <Tool
            icon="arrow-down-to-line"
            label="Pull"
            count={head?.behind}
            title={head?.upstream ? `Pull (${PULL_LABEL[p.pullMode].toLowerCase()})` : "La rama no sigue a ninguna rama remota"}
            disabled={off || !head?.upstream}
            onClick={p.onPull}
          />
          <Caret
            label="Opciones de pull"
            disabled={off}
            onClick={(e) =>
              ui.menu(below(e.currentTarget), [
                { heading: "Modo de pull" },
                ...(Object.keys(PULL_LABEL) as PullMode[]).map((m) => ({ label: PULL_LABEL[m], checked: m === p.pullMode, onClick: () => p.onPullMode(m) })),
              ])
            }
          />
        </div>
        <div className="split">
          <Tool
            icon="arrow-up-from-line"
            label="Push"
            count={ahead}
            primary={pushFirst}
            title={head?.upstream ? `Push a ${head.upstream}` : "Push (crea la rama en el remoto)"}
            disabled={noPush}
            onClick={() => p.onPush(false)}
          />
          <Caret
            label="Opciones de push"
            primary={pushFirst}
            disabled={noPush}
            onClick={(e) =>
              ui.menu(below(e.currentTarget), [
                { label: "Push", icon: "arrow-up-from-line", onClick: () => p.onPush(false) },
                { label: "Push forzado (with lease)…", icon: "triangle-alert", danger: true, onClick: () => p.onPush(true) },
              ])
            }
          />
        </div>
      </div>
      <span className="tool-sep" />
      <div className="tool-group">
        <Tool icon="git-branch" label="Rama" title="Nueva rama desde HEAD" disabled={off || p.unborn} onClick={p.onNewBranch} />
        <Tool icon="archive" label="Stash" title="Guardar los cambios en un stash" disabled={off || p.changes === 0} onClick={p.onStash} />
        <Tool icon="archive-restore" label="Pop" title="Aplicar y borrar el último stash" disabled={off || p.stashes === 0} onClick={p.onPop} />
        <div className="split">
          <Tool icon="undo-2" label="Deshacer" title={p.undo ? `${undoLabel(p.undo)} (${shortcut("Z")})` : "No hay nada que deshacer"} disabled={off || !p.undo} onClick={p.onUndo} />
          <Caret
            label="Deshacer y actividad"
            disabled={!p.ready}
            onClick={(e) =>
              ui.menu(below(e.currentTarget), [
                { label: p.undo ? undoLabel(p.undo) : "Nada que deshacer", icon: "undo-2", disabled: off || !p.undo, onClick: p.onUndo },
                { label: "Ver toda la actividad", icon: "list", onClick: p.onActivity },
              ])
            }
          />
        </div>
      </div>
      <span className={p.busy ? "tool-busy on" : "tool-busy"} role="status">
        {p.busy && <Spinner />}
        <span>{p.busy ?? lastBusy.current}</span>
      </span>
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
          placeholder="Buscar commits"
          aria-label="Buscar commits"
          spellCheck={false}
        />
        <div className="search-end">
          {p.matches === null ? (
            <kbd>{shortcut("F")}</kbd>
          ) : (
            <>
              <span role="status">{p.matches === 0 ? "Nada" : p.matchIndex < 0 ? p.matches : `${p.matchIndex + 1} de ${p.matches}`}</span>
              <IconButton icon="chevron-up" label="Coincidencia anterior" size={22} iconSize={13} disabled={!p.matches} onClick={() => p.onJump(-1)} />
              <IconButton icon="chevron-down" label="Coincidencia siguiente" size={22} iconSize={13} disabled={!p.matches} onClick={() => p.onJump(1)} />
            </>
          )}
        </div>
      </div>
      <button className="tool icon-only" onClick={p.onRefresh} disabled={off} title="Volver a leer el repositorio" aria-label="Volver a leer el repositorio">
        <Icon name="refresh-cw" />
      </button>
      {p.busy && <div className="progress" />}
    </div>
  );
}
