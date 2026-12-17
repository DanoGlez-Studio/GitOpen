import { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, RepoInfo } from "./api";
import { CloneDialog } from "./components/CloneDialog";
import { RepoView } from "./components/RepoView";
import { SettingsDialog, Theme } from "./components/SettingsDialog";
import { useStored, useUI } from "./components/ui";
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

const THEME_LABEL: Record<Theme, string> = { system: "Tema del sistema", dark: "Tema oscuro", light: "Tema claro" };
const THEME_ICON: Record<Theme, string> = { system: "◐", dark: "☾", light: "☀" };

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useStored<Theme>("gitopen.theme", "system");
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const light = theme === "light" || (theme === "system" && media.matches);
      document.documentElement.dataset.theme = light ? "light" : "dark";
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  return [theme, setTheme];
}

export default function App() {
  const [tabs, setTabs] = useState<Tab[]>(() => load(TABS_KEY, []));
  const [active, setActive] = useState<string | null>(() => load(ACTIVE_KEY, null));
  const [recent, setRecent] = useState<Tab[]>(() => load(RECENT_KEY, []));
  const [cloning, setCloning] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useTheme();
  const ui = useUI();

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

  const initFolder = async () => {
    const dir = await open({ directory: true, multiple: false, title: "Carpeta del nuevo repositorio" });
    if (typeof dir !== "string") return;
    try {
      await api.initRepo(dir);
      openPath(dir);
      ui.toast("Repositorio creado", "success");
    } catch (e) {
      ui.toast(String(e), "error");
    }
  };

  // ⌘/Ctrl+O opens a repository; ⌘/Ctrl+, opens the settings.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
        e.preventDefault();
        pickFolder();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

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
          <button className="tab-new" onClick={() => setActive(null)} title="Nueva pestaña" aria-label="Nueva pestaña">+</button>
        </div>
        <span className="spacer" />
        <button className="theme-btn" onClick={() => setSettingsOpen(true)} title="Ajustes (⌘,)" aria-label="Ajustes">
          ⚙
        </button>
        <button
          className="theme-btn"
          title={THEME_LABEL[theme]}
          aria-label={THEME_LABEL[theme]}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            ui.menu(
              { clientX: r.right - 200, clientY: r.bottom + 4 },
              (Object.keys(THEME_LABEL) as Theme[]).map((t) => ({ label: `${t === theme ? "✓ " : "   "}${THEME_LABEL[t]}`, onClick: () => setTheme(t) })),
            );
          }}
        >
          {THEME_ICON[theme]}
        </button>
      </header>

      {current ? (
        <RepoView key={current.path} path={current.path} onLoaded={(info) => onLoaded(current.path, info)} onOpenRepo={openPath} />
      ) : (
        <div className="welcome">
          <h1>GitOpen</h1>
          <p className="muted">Un cliente de Git visual y libre.</p>
          <div className="welcome-actions">
            <button className="welcome-card" onClick={pickFolder}>
              <span className="welcome-icon">📂</span>
              <strong>Abrir</strong>
              <span className="muted small">Un repositorio de tu equipo · ⌘O</span>
            </button>
            <button className="welcome-card" onClick={() => setCloning(true)}>
              <span className="welcome-icon">⤓</span>
              <strong>Clonar</strong>
              <span className="muted small">Desde GitHub, GitLab o cualquier URL</span>
            </button>
            <button className="welcome-card" onClick={initFolder}>
              <span className="welcome-icon">✦</span>
              <strong>Iniciar</strong>
              <span className="muted small">Un repositorio nuevo en una carpeta</span>
            </button>
          </div>
          {recent.length > 0 && (
            <div className="recent">
              <h2>Recientes</h2>
              {recent.map((r) => (
                <div key={r.path} className="recent-item" onClick={() => openPath(r.path)} role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && openPath(r.path)}>
                  <span className="recent-name">{r.name}</span>
                  <span className="recent-path">{r.path}</span>
                  <button
                    className="recent-remove"
                    title="Quitar de recientes"
                    aria-label={`Quitar ${r.name} de recientes`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setRecent((all) => all.filter((x) => x.path !== r.path));
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {settingsOpen && <SettingsDialog repoPath={current?.path ?? null} theme={theme} onTheme={setTheme} onClose={() => setSettingsOpen(false)} />}
      {cloning && (
        <CloneDialog
          onClose={() => setCloning(false)}
          onCloned={(p, submoduleError) => {
            setCloning(false);
            openPath(p);
            ui.toast("Repositorio clonado", "success");
            if (submoduleError) ui.toast(`No se pudieron descargar todos los submódulos.\n${submoduleError}`, "warn");
          }}
        />
      )}
    </div>
  );
}
