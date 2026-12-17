import { CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { api, RepoInfo, Worktree } from "./api";
import { hover, menuItem, resolve, States, useProvide } from "./commands/registry";
import { useShortcuts } from "./commands/shortcuts";
import { CloneDialog } from "./components/CloneDialog";
import { Commands, PaletteButton } from "./components/Commands";
import { Icon } from "./components/icons";
import { Logo } from "./components/Logo";
import { RepoView } from "./components/RepoView";
import { SettingsDialog, Theme } from "./components/SettingsDialog";
import { Welcome } from "./components/Welcome";
import { below, IconButton, moveFocus, splitError, useStored, useUI } from "./components/ui";
import { UpdateButton, useUpdates } from "./components/UpdateNotice";
import { laneColor } from "./lanes";
import { t, useLanguage } from "./i18n";
import { notifyAway } from "./notify";
import { pickDirectory } from "./pick";
import { RepoTab, sameRepo, settleTabs, splitPath, tabLabel, withBranches } from "./worktrees";
import "./App.css";

type Tab = RepoTab;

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
const THEME_ACTION = { system: "themeSystem", light: "themeLight", dark: "themeDark" } as const;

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

  const closeTab = (path: string) => {
    setTabs((t) => {
      const i = t.findIndex((x) => x.path === path);
      const next = t.filter((x) => x.path !== path);
      if (active === path) setActive(next[Math.min(i, next.length - 1)]?.path ?? null);
      return next;
    });
  };

  const tabsNow = useRef(tabs);
  tabsNow.current = tabs;

  // Once a repo loads, remember it.
  const onLoaded = useCallback((opened: string, info: RepoInfo, lane: number | undefined) => {
    const tab: Tab = { path: info.path, name: info.name, lane, id: info.id, common: info.common, worktreeOf: info.worktreeOf };
    setRecent((r) => [{ branch: r.find((x) => sameRepo(x, tab))?.branch, ...tab }, ...r.filter((x) => !sameRepo(x, tab))].slice(0, 12));
    const before = tabsNow.current;
    if (settleTabs(before, opened, tab) === before) return;
    setTabs((t) => settleTabs(t, opened, tab));
    setActive((a) => (a === opened ? tab.path : a));
  }, []);

  const onWorktrees = useCallback((trees: Worktree[]) => {
    setTabs((t) => withBranches(t, trees));
    setRecent((r) => withBranches(r, trees));
  }, []);

  const onWorktreesGone = (gone: Worktree[], next: string | null) => {
    const isGone = (x: Tab) => gone.some((w) => sameRepo(w, x));
    setRecent((r) => r.filter((x) => !isGone(x)));
    if (current && isGone(current)) {
      if (next) openPath(next);
      else setActive(null);
    }
    setTabs((t) => t.filter((x) => !isGone(x)));
  };

  const onWorktreeMoved = (w: Worktree, to: string) => {
    const move = (all: Tab[]) => all.map((x) => (sameRepo(w, x) ? { ...x, path: to, name: splitPath(to)[1] } : x));
    setTabs(move);
    setRecent(move);
  };

  const current = tabs.find((t) => t.path === active) ?? null;
  const currentIndex = current ? tabs.indexOf(current) : -1;

  /** To the tab at a place, from 0. Past the end goes back to the start, and the other way round. */
  const goTo = (at: number) => tabs.length > 0 && setActive(tabs[(at + tabs.length) % tabs.length].path);
  const oneTab = tabs.length === 0 ? t("commands.noTab") : tabs.length === 1 && current ? t("commands.oneTab") : null;
  const states: States = {
    settings: { run: () => setSettingsOpen(true) },
    newTab: { run: () => setActive(null) },
    openRepo: { run: pickFolder },
    cloneRepo: { run: () => setCloning(true) },
    initRepo: { run: initFolder },
    closeTab: { off: current ? null : t("commands.noTab"), run: () => current && closeTab(current.path) },
    nextTab: { off: oneTab, run: () => goTo(currentIndex + 1) },
    previousTab: { off: oneTab, run: () => goTo(currentIndex < 0 ? -1 : currentIndex - 1) },
    ...Object.fromEntries(THEMES.map((x) => [THEME_ACTION[x], { checked: x === theme, run: () => setTheme(x) }])),
  };
  useProvide("app", states);
  useShortcuts();
  const now = resolve(THEME_ACTION[theme], states);
  const bar = { newTab: resolve("newTab", states), settings: resolve("settings", states) };

  const tabList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabList.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  return (
    <div className="app">
      <header className="tabbar">
        <div className="brand"><Logo height={22} /></div>
        <div className="tabs">
          <div className="tab-list" role="tablist" aria-label={t("app.openRepos")} ref={tabList} onKeyDown={(e) => moveFocus(e, ".tab", true)}>
            {tabs.map((tab) => [tab, tabLabel(tab, tabs)] as const).map(([tab, label]) => (
              <div
                key={tab.path}
                className="tab"
                role="tab"
                tabIndex={tab === (current ?? tabs[0]) ? 0 : -1}
                aria-selected={tab === current}
                style={{ "--lane": laneColor(tab.lane) } as CSSProperties}
                title={[label.branch && `${label.name} · ${label.branch}`, tab.path].filter(Boolean).join("\n")}
                onClick={() => setActive(tab.path)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                  e.preventDefault();
                  setActive(tab.path);
                }}
              >
                <span className="tab-dot" />
                <span className="tab-name">{label.name}{label.branch && <span className="tab-branch"> · {label.branch}</span>}</span>
                <IconButton
                  icon="x"
                  label={t("app.closeTab", { name: [label.name, label.branch].filter(Boolean).join(" · ") })}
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
          <button className="bar-btn" onClick={bar.newTab.run} title={hover(bar.newTab)} aria-label={bar.newTab.text}><Icon name="plus" /></button>
        </div>
        <span className="spacer" />
        <UpdateButton />
        <PaletteButton />
        <button className="bar-btn" onClick={bar.settings.run} title={hover(bar.settings, t("app.settings"))} aria-label={t("app.settings")}><Icon name="sliders" /></button>
        <button
          className="bar-btn"
          title={now.text}
          aria-label={now.text}
          onClick={(e) =>
            ui.menu(
              below(e.currentTarget, "right"),
              THEMES.map((x) => menuItem(resolve(THEME_ACTION[x], states))),
            )
          }
        >
          <Icon name={now.icon!} />
        </button>
      </header>

      {current ? (
        <RepoView key={current.path} path={current.path} onLoaded={(info, lane) => onLoaded(current.path, info, lane)} onOpenRepo={openPath} onWorktrees={onWorktrees} onWorktreesGone={onWorktreesGone} onWorktreeMoved={onWorktreeMoved} />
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
      <Commands recent={recent} current={active} onOpen={openPath} onTab={(at) => (at < 0 ? goTo(-1) : tabs[at] && setActive(tabs[at].path))} />
      {settingsOpen && <SettingsDialog repoPath={current?.path ?? null} theme={theme} onTheme={setTheme} onClose={() => setSettingsOpen(false)} />}
      {cloning && (
        <CloneDialog
          onClose={() => setCloning(false)}
          onCloned={(p, failed) => {
            setCloning(false);
            openPath(p);
            ui.toast(t("app.repoCloned"), "success");
            notifyAway(t("app.repoCloned"), baseName(p));
            for (const { what, error } of failed) {
              const { note, detail } = splitError(error);
              ui.toast(t(what === "lfs" ? "lfs.downloadFailed" : "app.submodulesNotDownloaded"), "warn", { text: note ?? undefined, detail: detail ?? undefined });
            }
          }}
        />
      )}
    </div>
  );
}
