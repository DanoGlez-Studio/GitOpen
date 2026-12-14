import { useCallback, useEffect, useRef, useState } from "react";
import { api, CommitLog, RepoInfo } from "../api";
import { CommitGraph } from "./CommitGraph";
import { CommitPanel } from "./CommitPanel";
import { Sidebar } from "./Sidebar";

export function RepoView({ path, onLoaded }: { path: string; onLoaded: (info: RepoInfo) => void }) {
  const [info, setInfo] = useState<RepoInfo | null>(null);
  const [log, setLog] = useState<CommitLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ id: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [i, l] = await Promise.all([api.repoInfo(path), api.commitLog(path)]);
      setInfo(i);
      setLog(l);
      setError(null);
      onLoadedRef.current(i);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    load();
  }, [load]);

  // Pick up changes made outside the app (terminal, editor) when the window regains focus.
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const pick = (id: string) => {
    setSelected(id);
    setReveal({ id });
  };

  if (error) {
    return (
      <div className="center">
        <div className="error">{error}</div>
        <button className="btn" onClick={load}>Reintentar</button>
      </div>
    );
  }
  if (!info || !log) return <div className="center muted">Leyendo el repositorio…</div>;

  return (
    <div className="repo-view">
      <Sidebar info={info} onPick={pick} />
      <main className="history">
        <div className="history-bar">
          <span className="muted">
            {log.commits.length.toLocaleString("es")} commits{log.truncated && " (mostrando los más recientes)"}
          </span>
          <button className="btn small" onClick={load} disabled={loading} title="Volver a leer el repositorio">
            {loading ? "Actualizando…" : "↻ Actualizar"}
          </button>
        </div>
        {log.commits.length === 0 ? (
          <div className="center muted">Este repositorio todavía no tiene commits.</div>
        ) : (
          <CommitGraph
            commits={log.commits}
            headTarget={info.headTarget}
            selected={selected}
            onSelect={setSelected}
            revealId={reveal?.id ?? null}
            key={path}
          />
        )}
      </main>
      {selected ? (
        <CommitPanel repo={info.path} id={selected} onPick={pick} />
      ) : (
        <aside className="panel">
          <div className="muted pad">Elige un commit para ver sus cambios.</div>
        </aside>
      )}
    </div>
  );
}
