import type { IconName } from "../components/icons";
import type { Key } from "../i18n";

/** Where an action is in the native menu and in the list of shortcuts. */
export type Group = "app" | "file" | "edit" | "view" | "repo" | "branch" | "window" | "help";

interface Definition {
  text: Key;
  icon?: IconName;
  group: Group;
  /** The shortcut it comes with (see keys.ts). */
  keys?: string;
  danger?: boolean;
  /** Starts a block of its own in the native menu. */
  apart?: boolean;
}

const define = <T extends string>(all: Record<T, Definition>) => all;

/**
 * Every action that has a name: the palette, the shortcuts, the native menu, the toolbar
 * and the context menus take theirs from here. What each one does, and whether it can be
 * done now, is given by the view that knows (`useProvide`).
 */
export const ACTIONS = define({
  settings: { text: "commands.settings", icon: "sliders", group: "app", keys: "mod+," },

  newTab: { text: "app.newTab", icon: "plus", group: "file", keys: "mod+T" },
  openRepo: { text: "commands.openRepo", icon: "folder-open", group: "file", keys: "mod+O" },
  cloneRepo: { text: "commands.cloneRepo", icon: "download", group: "file" },
  initRepo: { text: "commands.initRepo", icon: "folder-plus", group: "file" },
  closeTab: { text: "commands.closeTab", icon: "x", group: "file", apart: true },

  search: { text: "panels.search", icon: "search", group: "edit", keys: "mod+F", apart: true },
  searchAll: { text: "history.searchAll", icon: "filter", group: "edit" },

  palette: { text: "commands.palette", icon: "command", group: "view", keys: "mod+K" },
  changes: { text: "commands.changes", icon: "list", group: "view", keys: "mod+L", apart: true },
  activity: { text: "commands.activity", icon: "list", group: "view" },
  refresh: { text: "panels.refresh", icon: "refresh-cw", group: "view", keys: "mod+R" },
  themeSystem: { text: "app.themeSystem", icon: "monitor", group: "view", apart: true },
  themeLight: { text: "app.themeLight", icon: "sun", group: "view" },
  themeDark: { text: "app.themeDark", icon: "moon", group: "view" },

  commit: { text: "commands.commit", icon: "git-commit", group: "repo", keys: "mod+Enter" },
  stageFile: { text: "commands.stageFile", icon: "plus", group: "repo", keys: "mod+shift+D" },
  stageAll: { text: "panels.stageAll", icon: "plus", group: "repo" },
  unstageAll: { text: "commands.unstageAll", icon: "minus", group: "repo" },
  discardAll: { text: "repo.discardAll", icon: "undo-2", group: "repo", danger: true },
  fetch: { text: "panels.fetch", icon: "rotate-cw", group: "repo", keys: "mod+shift+F", apart: true },
  pull: { text: "panels.pull", icon: "arrow-down-to-line", group: "repo", keys: "mod+shift+L" },
  push: { text: "panels.push", icon: "arrow-up-from-line", group: "repo", keys: "mod+shift+P" },
  forcePush: { text: "panels.forcePush", icon: "triangle-alert", group: "repo", danger: true },
  cancel: { text: "commands.cancel", icon: "x", group: "repo" },
  stash: { text: "commands.stash", icon: "archive", group: "repo", keys: "mod+shift+S", apart: true },
  pop: { text: "commands.pop", icon: "archive-restore", group: "repo" },
  undo: { text: "commands.undo", icon: "undo-2", group: "repo", keys: "mod+Z", apart: true },
  continue: { text: "commands.continue", icon: "check", group: "repo", apart: true },
  skip: { text: "repo.skipCommit", group: "repo" },
  abort: { text: "commands.abort", icon: "x", group: "repo" },
  addRemote: { text: "repo.addRemote", icon: "cloud", group: "repo", apart: true },
  addSubmodule: { text: "repo.addSubmodule", icon: "box", group: "repo" },
  newWorktree: { text: "worktrees.add", icon: "folder-tree", group: "repo" },
  lfsTrack: { text: "lfs.trackTitle", icon: "cloud", group: "repo", apart: true },
  lfsDownload: { text: "lfs.downloadAction", icon: "download", group: "repo" },
  lfsSetUp: { text: "lfs.setUpAction", icon: "cloud", group: "repo" },

  newBranch: { text: "commands.newBranch", icon: "git-branch", group: "branch", keys: "mod+shift+B" },
  newTag: { text: "commands.newTag", icon: "tag", group: "branch" },
  request: { text: "repo.newPullRequest", icon: "git-pull-request", group: "branch" },
  merge: { text: "commands.merge", icon: "git-merge", group: "branch", apart: true },
  rebase: { text: "commands.rebase", icon: "list", group: "branch" },
  cherryPick: { text: "commands.cherryPick", icon: "git-commit", group: "branch" },
  moveBranch: { text: "commands.moveBranch", icon: "git-branch", group: "branch" },

  previousTab: { text: "commands.previousTab", icon: "arrow-left", group: "window", keys: "ctrl+shift+Tab" },
  nextTab: { text: "commands.nextTab", icon: "arrow-right", group: "window", keys: "ctrl+Tab" },

  shortcuts: { text: "commands.shortcuts", icon: "keyboard", group: "help", keys: "?" },
});

export type ActionId = keyof typeof ACTIONS;
export const IDS = Object.keys(ACTIONS) as ActionId[];
export const GROUPS: Record<Group, Key> = {
  app: "commands.groupApp",
  file: "commands.groupFile",
  edit: "commands.groupEdit",
  view: "commands.groupView",
  repo: "commands.groupRepo",
  branch: "commands.groupBranch",
  window: "commands.groupWindow",
  help: "commands.groupHelp",
};
export const inGroup = (group: Group) => IDS.filter((id) => ACTIONS[id].group === group);
