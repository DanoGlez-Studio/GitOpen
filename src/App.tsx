import { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, RepoInfo } from "./api";
import { RepoView } from "./components/RepoView";
import "./App.css";

interface Tab {
  path: string;
  name: string;
}

const TABS_KEY = "gitopen.tabs";
const RECENT_KEY = "gitopen.recent";
const ACTIVE_KEY = "gitopen.active";

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export default function App() {
  const [tabs, setTabs] = useState<Tab[]>(() => load(TABS_KEY, []));
  const [active, setActive] = useState<string | null>(() => load(ACTIVE_KEY, null));
  const [recent, setRecent] = useState<Tab[]>(() => load(RECENT_KEY, []));

  useEffect(() => localStorage.setItem(TABS_KEY, JSON.stringify(tabs)), [tabs]);
  useEffect(() => localStorage.setItem(RECENT_KEY, JSON.stringify(recent)), [recent]);
  useEffect(() => localStorage.setItem(ACTIVE_KEY, JSON.stringify(active)), [active]);

  const openPath = (path: string) => {
    setTabs((t) => (t.some((x) => x.path === path) ? t : [...t, { path, name: baseName(path) }]));
    setActive(path);
  };

  useEffect(() => {
    api.initialPath().then((p) => p && openPath(p));
  }, []);

  const pickFolder = async () => {
    const dir = await open({ directory: true, multiple: false, title: "Abrir repositorio" });
    if (typeof dir === "string") openPath(dir);
  };

  const closeTab = (path: string) => {
    setTabs((t) => {
      const i = t.findIndex((x) => x.path === path);
      const next = t.filter((x) => x.path !== path);
      if (active === path) setActive(next[Math.min(i, next.length - 1)]?.path ?? null);
      return next;
    });
  };

  // Once a repo loads, remember it. The tab may have been opened on a subfolder:
  // switch it to the repo root so the same repo never gets two tabs.
  const onLoaded = useCallback((opened: string, info: RepoInfo) => {
    const tab = { path: info.path, name: info.name };
    setRecent((r) => [tab, ...r.filter((x) => x.path !== info.path)].slice(0, 12));
    if (opened !== info.path) {
      setTabs((t) => {
        const others = t.filter((x) => x.path !== opened && x.path !== info.path);
        const i = t.findIndex((x) => x.path === opened);
        others.splice(Math.max(0, i), 0, tab);
        return others;
      });
      setActive((a) => (a === opened ? info.path : a));
    }
  }, []);

  const current = tabs.find((t) => t.path === active) ?? null;

  return (
    <div className="app">
      <header className="tabbar">
        <div className="brand">GitOpen</div>
        <div className="tabs">
          {tabs.map((t) => (
            <div key={t.path} className={`tab${t.path === current?.path ? " active" : ""}`} onClick={() => setActive(t.path)} title={t.path}>
              <span>{t.name}</span>
              <button
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(t.path);
                }}
                aria-label={`Cerrar ${t.name}`}
              >
                ×
              </button>
            </div>
          ))}
          <button className="tab-new" onClick={pickFolder} title="Abrir repositorio">+</button>
        </div>
      </header>

      {current ? (
        <RepoView key={current.path} path={current.path} onLoaded={(info) => onLoaded(current.path, info)} />
      ) : (
        <div className="welcome">
          <h1>GitOpen</h1>
          <p className="muted">Un cliente de Git visual y libre.</p>
          <button className="btn primary" onClick={pickFolder}>Abrir repositorio…</button>
          {recent.length > 0 && (
            <div className="recent">
              <h2>Recientes</h2>
              {recent.map((r) => (
                <button key={r.path} className="recent-item" onClick={() => openPath(r.path)}>
                  <span className="recent-name">{r.name}</span>
                  <span className="recent-path">{r.path}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
