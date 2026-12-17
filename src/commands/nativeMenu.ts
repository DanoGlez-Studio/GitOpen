// The menu bar of macOS, with the same actions as the rest. Windows and Linux have none: the
// window has its own bar of tabs, and under a menu in another style there would be two for the
// same. There, the palette is what lists everything.

import { getVersion } from "@tauri-apps/api/app";
import { CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, PredefinedMenuItemOptions, Submenu } from "@tauri-apps/api/menu";
import { Key, language, t } from "../i18n";
import { accelerator } from "./keys";
import { ActionId, ACTIONS, Group, GROUPS, inGroup } from "./list";
import type { Action } from "./registry";
import { keysOf } from "./shortcuts";

type Native = Exclude<PredefinedMenuItemOptions["item"], object>;
type Entry = ActionId | "-" | { item: Native; text: Key } | "about";

const native = (item: Native, text: Key): Entry => ({ item, text });

const actions = (group: Group): Entry[] => inGroup(group).flatMap((id, i) => ((ACTIONS[id] as { apart?: boolean }).apart && i > 0 ? ["-" as const, id] : [id]));

/** What goes in each menu. The ones of the system do what they do in every app, also in text fields. */
export const layout = (): [title: Key | null, entries: Entry[]][] => [
  [null, [
    "about", "-", ...actions("app"), "-",
    native("Services", "commands.services"), "-",
    native("Hide", "commands.hide"), native("HideOthers", "commands.hideOthers"), native("ShowAll", "commands.showAll"), "-",
    native("Quit", "commands.quit"),
  ]],
  [GROUPS.file, [...actions("file"), native("CloseWindow", "commands.closeWindow")]],
  [GROUPS.edit, [
    native("Undo", "commands.undoText"), native("Redo", "commands.redo"), "-",
    native("Cut", "commands.cut"), native("Copy", "commands.copy"), native("Paste", "commands.paste"), native("SelectAll", "commands.selectAll"), "-",
    ...actions("edit"),
  ]],
  [GROUPS.view, [...actions("view"), "-", native("Fullscreen", "commands.fullscreen")]],
  [GROUPS.repo, actions("repo")],
  [GROUPS.branch, actions("branch")],
  [GROUPS.window, [native("Minimize", "commands.minimize"), native("Maximize", "commands.zoom"), "-", ...actions("window")]],
  [GROUPS.help, actions("help")],
];

/** How an action shows in the menu. */
export interface Look {
  text: string;
  enabled: boolean;
  keys: string | null;
  checked?: boolean;
}

/** `blocked`: a dialog is open, and nothing can be done behind it. */
export function lookOf(action: Action, blocked: boolean): Look {
  const keys = keysOf(action.id);
  return {
    text: action.text,
    enabled: !blocked && action.off === null,
    // ⌘Z is already Edit › Undo, which is the one that text fields need.
    keys: keys === "mod+Z" ? null : keys && accelerator(keys),
    checked: action.checked,
  };
}

type Item = MenuItem | CheckMenuItem;

let items = new Map<ActionId, { item: Item; look: Look }>();
let shownIn: string | null = null;
let old: Menu | null = null;
let last: Promise<unknown> = Promise.resolve();
let wanted: { all: Action[]; blocked: boolean } | null = null;

function chosen(id: ActionId, run: (id: ActionId) => void) {
  const shown = items.get(id);
  // The system has already changed its mark, right or wrong: it has to be set again.
  if (shown?.look.checked !== undefined) shown!.look = { ...shown!.look, checked: !shown!.look.checked };
  run(id);
}

async function build(all: Action[], blocked: boolean, run: (id: ActionId) => void) {
  const name = "GitOpen";
  const version = await getVersion();
  const made = new Map<ActionId, { item: Item; look: Look }>();
  const submenus: Submenu[] = [];
  for (const [title, entries] of layout()) {
    const content = [];
    for (const e of entries) {
      if (e === "-") content.push(await PredefinedMenuItem.new({ item: "Separator" }));
      else if (e === "about") content.push(await PredefinedMenuItem.new({ text: t("commands.about"), item: { About: { name, version, copyright: "© DanoGlez Studio", website: "https://github.com/DanoGlez-Studio/GitOpen" } } }));
      else if (typeof e === "object") content.push(await PredefinedMenuItem.new({ text: t(e.text), item: e.item }));
      else {
        const look = lookOf(all.find((a) => a.id === e)!, blocked);
        const options = { text: look.text, enabled: look.enabled, accelerator: look.keys ?? undefined, action: () => chosen(e, run) };
        const item = look.checked === undefined ? await MenuItem.new(options) : await CheckMenuItem.new({ ...options, checked: look.checked });
        made.set(e, { item, look });
        content.push(item);
      }
    }
    submenus.push(await Submenu.new({ text: title ? t(title) : name, items: content }));
  }
  const menu = await Menu.new({ items: submenus });
  await menu.setAsAppMenu();
  await submenus[submenus.length - 2].setAsWindowsMenuForNSApp();
  await submenus[submenus.length - 1].setAsHelpMenuForNSApp();
  items = made;
  shownIn = language();
  await old?.close().catch(() => {});
  old = menu;
}

async function change(id: ActionId, next: Look) {
  const shown = items.get(id);
  if (!shown) return;
  const { item, look } = shown;
  if (look.text !== next.text) await item.setText(next.text);
  if (look.enabled !== next.enabled) await item.setEnabled(next.enabled);
  if (look.keys !== next.keys) await item.setAccelerator(next.keys);
  if (next.checked !== undefined && look.checked !== next.checked) await (item as CheckMenuItem).setChecked(next.checked);
  shown.look = next;
}

/** Bring the menu up to date. Calls pile up into one, in order. */
export function showMenu(all: Action[], blocked: boolean, run: (id: ActionId) => void) {
  const waiting = wanted !== null;
  wanted = { all, blocked };
  if (waiting) return;
  last = last.then(async () => {
    const now = wanted!;
    wanted = null;
    try {
      if (shownIn !== language()) await build(now.all, now.blocked, run);
      else for (const a of now.all) await change(a.id, lookOf(a, now.blocked));
    } catch (e) {
      console.error("The menu couldn't be updated", e);
    }
  });
}
