import { CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { api, RepoInfo } from "./api";
import { CloneDialog } from "./components/CloneDialog";
import { Icon, IconName } from "./components/icons";
import { Logo } from "./components/Logo";
import { RepoView } from "./components/RepoView";
import { SettingsDialog, Theme } from "./components/SettingsDialog";
import { RecentRepo, Welcome } from "./components/Welcome";
import { below, IconButton, shortcut, splitError, useStored, useUI } from "./components/ui";
import { UpdateButton, useUpdates } from "./components/UpdateNotice";
import { laneColor } from "./lanes";
import { Key, t, useLanguage } from "./i18n";
import { notifyAway } from "./notify";
import { pickDirectory } from "./pick";
import "./App.css";

type Tab = RecentRepo;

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

const THEMES: Theme[] = ["system", "light", "dark"];
const THEME_LABEL: Record<Theme, Key> = { system: "app.themeSystem", light: "app.themeLight", dark: "app.themeDark" };
const THEME_ICON: Record<Theme, IconName> = { system: "monitor", light: "sun", dark: "moon" };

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
  useLanguage();
  useUpdates();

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
    const dir = await pickDirectory(t("app.openRepo"));
    if (dir) openPath(dir);
  };

  const initFolder = async () => {
    const dir = await pickDirectory(t("app.initFolder"));
    if (!dir) return;
    try {
      await api.initRepo(dir);
      openPath(dir);
      ui.toast(t("app.repoCreated"), "success");
    } catch (e) {
      const { note, detail } = splitError(String(e));
      ui.toast(t("app.repoNotCreated"), "error", { text: note ?? undefined, detail: detail ?? undefined });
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
        // Not on top of another dialog: it would take the focus behind it.
        if (!document.querySelector(".overlay:not(.ghost)")) setSettingsOpen(true);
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
  const onLoaded = useCallback((opened: string, info: RepoInfo, lane: number | undefined) => {
    const tab = { path: info.path, name: info.name, lane };
    setRecent((r) => [tab, ...r.filter((x) => x.path !== info.path)].slice(0, 12));
    setTabs((t) => (t.some((x) => x.path === info.path && x.lane !== lane) ? t.map((x) => (x.path === info.path ? tab : x)) : t));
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
  const currentIndex = current ? tabs.indexOf(current) : -1;

  const tabList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabList.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  return (
    <div className="app">
      <header className="tabbar">
        <div className="brand"><Logo height={22} /></div>
        <div className="tabs">
          <div className="tab-list" role="tablist" aria-label={t("app.openRepos")} ref={tabList}>
            {tabs.map((tab) => (
              <div
                key={tab.path}
                className="tab"
                role="tab"
                tabIndex={0}
                aria-selected={tab === current}
                style={{ "--lane": laneColor(tab.lane) } as CSSProperties}
                title={tab.path}
                onClick={() => setActive(tab.path)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                  e.preventDefault();
                  setActive(tab.path);
                }}
              >
                <span className="tab-dot" />
                <span className="tab-name">{tab.name}</span>
                <IconButton
                  icon="x"
                  label={t("app.closeTab", { name: tab.name })}
                  size={22}
                  iconSize={13}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.path);
                  }}
                />
              </div>
            ))}
            {tabs.length > 0 && (
              <span className="tab-line" style={{ transform: `translateX(calc(var(--tab-w) * ${Math.max(currentIndex, 0)}))`, opacity: current ? 1 : 0 }} />
            )}
          </div>
          <button className="bar-btn" onClick={() => setActive(null)} title={t("app.newTab")} aria-label={t("app.newTab")}><Icon name="plus" /></button>
        </div>
        <span className="spacer" />
        <UpdateButton />
        <button className="bar-btn" onClick={() => setSettingsOpen(true)} title={t("app.settingsShortcut", { keys: shortcut(",") })} aria-label={t("app.settings")}><Icon name="sliders" /></button>
        <button
          className="bar-btn"
          title={t(THEME_LABEL[theme])}
          aria-label={t(THEME_LABEL[theme])}
          onClick={(e) =>
            ui.menu(
              below(e.currentTarget, "right"),
              THEMES.map((x) => ({ label: t(THEME_LABEL[x]), icon: THEME_ICON[x], checked: x === theme, onClick: () => setTheme(x) })),
            )
          }
        >
          <Icon name={THEME_ICON[theme]} />
        </button>
      </header>

      {current ? (
        <RepoView key={current.path} path={current.path} onLoaded={(info, lane) => onLoaded(current.path, info, lane)} onOpenRepo={openPath} />
      ) : (
        <Welcome
          recent={recent}
          onOpen={pickFolder}
          onClone={() => setCloning(true)}
          onInit={initFolder}
          onOpenRecent={openPath}
          onForget={(path) => setRecent((all) => all.filter((x) => x.path !== path))}
        />
      )}
      {settingsOpen && <SettingsDialog repoPath={current?.path ?? null} theme={theme} onTheme={setTheme} onClose={() => setSettingsOpen(false)} />}
      {cloning && (
        <CloneDialog
          onClose={() => setCloning(false)}
          onCloned={(p, submoduleError) => {
            setCloning(false);
            openPath(p);
            ui.toast(t("app.repoCloned"), "success");
            notifyAway(t("app.repoCloned"), baseName(p));
            if (submoduleError) {
              const { note, detail } = splitError(submoduleError);
              ui.toast(t("app.submodulesNotDownloaded"), "warn", { text: note ?? undefined, detail: detail ?? undefined });
            }
          }}
        />
      )}
    </div>
  );
}
