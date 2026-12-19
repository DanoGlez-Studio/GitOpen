// What each action does now, and why it can't be done if it can't.

import { useLayoutEffect, useSyncExternalStore } from "react";
import type { IconName } from "../components/icons";
import type { MenuItem } from "../components/ui";
import { layersOpen } from "../layers";
import { t } from "../i18n";
import { ActionId, ACTIONS, IDS } from "./list";
import { keysText } from "./shortcuts";

/** What the view that knows about an action says of it. */
export interface ActionState {
  /** Why it can't be done now. Nothing if it can. */
  off?: string | null;
  run: () => unknown;
  /** Instead of its usual text, if there is something more precise to say. */
  text?: string;
  /** For one of a group to pick from. */
  checked?: boolean;
}

export type States = Partial<Record<ActionId, ActionState>>;

export interface Action {
  id: ActionId;
  text: string;
  icon?: IconName;
  danger: boolean;
  off: string | null;
  checked?: boolean;
  run: () => unknown;
}

/** An action with everything there is to show of it. Without anyone to do it, it needs a repository. */
export function resolve(id: ActionId, states: States): Action {
  const definition: { text: (typeof ACTIONS)[ActionId]["text"]; icon?: IconName; danger?: boolean } = ACTIONS[id];
  const state = states[id];
  return {
    id,
    text: state?.text ?? t(definition.text),
    icon: definition.icon,
    danger: !!definition.danger,
    off: state ? state.off || null : t("commands.noRepo"),
    checked: state?.checked,
    run: state?.run ?? (() => {}),
  };
}

/** What a button says on hover: why it can't be used, or what it does and its shortcut. */
export function hover(action: Action, text = action.text): string {
  const keys = keysText(action.id);
  return action.off ?? (keys ? `${text} (${keys})` : text);
}

/**
 * For a button: the second click of a double click does nothing. On a quick repository the
 * first one may be over by then, and it would be done twice: two commits skipped.
 */
export const once = (run: () => unknown) => (e: { detail: number }) => void (e.detail < 2 && run());

/** An action as an entry of a context menu. */
export const menuItem = (action: Action, change: Partial<MenuItem> = {}): MenuItem => ({
  label: action.text,
  icon: action.icon,
  danger: action.danger,
  disabled: action.off !== null,
  hint: action.off ? undefined : keysText(action.id) ?? undefined,
  checked: action.checked,
  onClick: action.run,
  ...change,
});

// --- Who does what -----------------------------------------------------------

const views = new Map<string, States>();
const listeners = new Set<() => void>();
let changes = 0;

const looks = (states: States | undefined) => JSON.stringify(Object.entries(states ?? {}).map(([id, s]) => [id, s.off || null, s.text, s.checked]));

/** Say what some actions do. Whoever shows them hears of it only if something to show has changed. */
export function provide(view: string, states: States | null) {
  const before = looks(views.get(view));
  if (states) views.set(view, states);
  else views.delete(view);
  if (before === looks(states ?? undefined)) return;
  changes++;
  listeners.forEach((l) => l());
}

/** `provide` for as long as a component is there. `view` tells apart the same actions of two repositories. */
export function useProvide(view: string, states: States) {
  useLayoutEffect(() => provide(view, states));
  useLayoutEffect(() => () => provide(view, null), [view]);
}

const ownerOf = (id: ActionId) => [...views].reverse().find(([, states]) => states[id]);

export const actionOf = (id: ActionId): Action => resolve(id, ownerOf(id)?.[1] ?? {});
export const allActions = (): Action[] => IDS.map(actionOf);

/** Draw again when an action can be done and it couldn't, or the other way round. */
export const useActionChanges = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    () => changes,
  );

// --- Running them ------------------------------------------------------------

type From = "keys" | "menu" | "palette";

/** The ones that haven't ended yet. */
const running = new Set<string>();
let last: { id: ActionId; from: From; at: number } | null = null;
/** A shortcut that the page and the native menu both hear. */
const SAME_PRESS = 250;

/**
 * Run an action that doesn't come from a button. Never behind an open dialog or menu, nor
 * again before it ends. Gives back why it couldn't, if there is something to say.
 */
export function trigger(id: ActionId, from: From, now = Date.now()): string | null {
  if (layersOpen() > 0) return null;
  if (last && last.id === id && last.from !== from && now - last.at < SAME_PRESS) return null;
  last = { id, from, at: now };
  const action = actionOf(id);
  if (action.off) return action.off;
  const key = `${ownerOf(id)?.[0]} ${id}`;
  if (running.has(key)) return null;
  running.add(key);
  // It starts right now, or what is typed next would come before the dialog it opens.
  // Each action tells the user how it went.
  void (async () => action.run())()
    .catch((e) => console.error(e))
    .finally(() => running.delete(key));
  return null;
}
