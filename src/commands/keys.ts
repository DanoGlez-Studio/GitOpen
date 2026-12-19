// Key combinations as text: "mod+shift+P". `mod` is ⌘ on a Mac and Ctrl elsewhere;
// `ctrl` is only apart from it on a Mac.

export const isMac = /mac/i.test(navigator.platform);

const ORDER = ["mod", "ctrl", "alt", "shift"] as const;
type Mod = (typeof ORDER)[number];

/** The same combination always written the same way on this system. */
export function normalize(combo: string, mac = isMac): string {
  const parts = combo.split("+");
  const key = parts.pop()!;
  const mods = new Set(parts.map((m) => (m === "ctrl" && !mac ? "mod" : m)));
  return [...ORDER.filter((m) => mods.has(m)), key].join("+");
}

interface Composing {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
}

/** Whether a word is being written with an input method, and when the last one ended. */
const writing = { on: false, ended: -Infinity };
/** The key that ends a word comes this long after, at most. */
const RIGHT_AFTER = 100;

/** Note the start or the end of a word written with an input method. */
export function noteWriting(event: "compositionstart" | "compositionend", now = Date.now()) {
  writing.on = event === "compositionstart";
  if (!writing.on) writing.ended = now;
}

/** Follow the words written with an input method in a page. */
export function watchWriting(target: Pick<Window, "addEventListener" | "removeEventListener">) {
  const note = (e: Event) => noteWriting(e.type as "compositionstart" | "compositionend");
  const events = ["compositionstart", "compositionend"] as const;
  events.forEach((n) => target.addEventListener(n, note, true));
  return () => events.forEach((n) => target.removeEventListener(n, note, true));
}

/**
 * A key that the user is writing with, as with a Chinese or Japanese keyboard: Enter picks a
 * word and Escape drops it. WebKit says it is no longer composing when the key that ends the
 * word arrives, right after; it marks it with 229. Some systems send 229 with every key, even
 * with no word being written: alone it says nothing.
 */
export const isComposing = (e: Composing | { nativeEvent: Composing }, now = Date.now()): boolean => {
  const { isComposing, keyCode, key } = "nativeEvent" in e ? e.nativeEvent : e;
  if (isComposing === true || writing.on) return true;
  return keyCode === 229 && (key === "Process" || now - writing.ended <= RIGHT_AFTER);
};

type KeyPress = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & Composing & { getModifierState?: (key: string) => boolean };

const ALONE = ["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Dead", "Process", "Unidentified", "Fn", "OS"];

/** What has been pressed, or null if it isn't a combination of its own. */
export function pressed(e: KeyPress, mac = isMac): string | null {
  // With AltGr characters are written: "@" on many keyboards.
  if (isComposing(e) || ALONE.includes(e.key) || (!mac && (e.metaKey || e.getModifierState?.("AltGraph")))) return null;
  const mod = mac ? e.metaKey : e.ctrlKey;
  const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
  const digit = /^Digit(\d)$/.exec(e.code)?.[1];
  let key = e.key === " " ? "Space" : e.key;
  if (/^[a-z]$/i.test(key)) key = key.toUpperCase();
  // On a keyboard with other letters, or with Alt on a Mac, the place of the key says which one it is.
  else if (letter && key.length === 1 && (key > "\x7f" || e.altKey)) key = letter;
  // On some keyboards digits need Shift.
  else if (digit && mod) key = digit;
  // Symbols already say whether Shift was needed: "?".
  const shift = e.shiftKey && (key.length > 1 || /^[A-Z\d]$/.test(key));
  // In a combination, "+" is what goes between keys.
  if (key === "+") key = "Plus";
  const mods: Mod[] = [...(mod ? ["mod" as const] : []), ...(mac && e.ctrlKey ? ["ctrl" as const] : []), ...(e.altKey ? ["alt" as const] : []), ...(shift ? ["shift" as const] : [])];
  return normalize([...mods, key].join("+"), mac);
}

const split = (combo: string) => {
  const parts = combo.split("+");
  return { key: parts.pop()!, mods: new Set(parts) };
};

const SYMBOL: Record<string, string> = { Plus: "+", Enter: "↵", Tab: "⇥", Escape: "Esc", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
const MAC: Record<Mod, string> = { ctrl: "⌃", alt: "⌥", shift: "⇧", mod: "⌘" };

/** How this system writes a combination: "⇧⌘P", or "Ctrl+Shift+P". */
export function show(combo: string, mac = isMac): string {
  const { key, mods } = split(normalize(combo, mac));
  const name = SYMBOL[key] ?? key;
  if (mac) return (["ctrl", "alt", "shift", "mod"] as const).filter((m) => mods.has(m)).map((m) => MAC[m]).join("") + name;
  return [mods.has("mod") && "Ctrl", mods.has("alt") && "Alt", mods.has("shift") && "Shift", key === "Tab" ? "Tab" : name].filter(Boolean).join("+");
}

/** For `aria-keyshortcuts`. */
export function ariaKeys(combo: string, mac = isMac): string {
  const { key, mods } = split(normalize(combo, mac));
  return [mods.has("mod") && (mac ? "Meta" : "Control"), mods.has("ctrl") && "Control", mods.has("alt") && "Alt", mods.has("shift") && "Shift", key].filter(Boolean).join("+");
}

/** For the native menu, or null if it can't have it: without ⌘ or Ctrl it would take what is typed. */
export function accelerator(combo: string, mac = isMac): string | null {
  const { key, mods } = split(normalize(combo, mac));
  if (!mods.has("mod") && !mods.has("ctrl") && !/^F\d+$/.test(key)) return null;
  // Others, such as "Ñ" or "+", have no name there: they still work, through the page.
  if (!/^([A-Z\d]|F\d+|Enter|Tab|[-=,.;'/\\`[\]])$/.test(key)) return null;
  return [mods.has("mod") && "CmdOrCtrl", mods.has("ctrl") && "Ctrl", mods.has("alt") && "Alt", mods.has("shift") && "Shift", key].filter(Boolean).join("+");
}

/** The ones that can't be changed, because something else in GitOpen listens to them. */
export const FIXED = ["mod+1", "mod+2", "mod+3", "mod+4", "mod+5", "mod+6", "mod+7", "mod+8", "mod+9", "F5", "F7", "shift+F7", "shift+F10"];

const MOVING = ["Escape", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"];
const ON_MAC = ["mod+A", "mod+C", "mod+H", "mod+M", "mod+Q", "mod+V", "mod+W", "mod+X", "mod+Z", "mod+Tab", "mod+`", "mod+?", "mod+alt+H", "mod+alt+D", "mod+shift+A", "mod+shift+M", "mod+shift+Q", "mod+shift+V", "mod+shift+Z", "mod+shift+3", "mod+shift+4", "mod+shift+5", "mod+shift+Tab", "mod+alt+shift+V", "mod+ctrl+F", "mod+ctrl+Q", "F11"];
const ELSEWHERE = ["mod+A", "mod+C", "mod+V", "mod+X", "mod+Y", "mod+Z", "mod+shift+U", "mod+shift+V", "mod+shift+Z", "mod+Tab", "mod+shift+Tab", "F10", "F11"];

/** Why a combination can't be chosen: it writes text, or it belongs to the system, to text fields or to GitOpen. */
export function refused(combo: string, mac = isMac): "noModifier" | "system" | "fixed" | null {
  const it = normalize(combo, mac);
  const { key, mods } = split(it);
  if (FIXED.map((f) => normalize(f, mac)).includes(it)) return "fixed";
  if (MOVING.includes(key) || (mac ? ON_MAC : ELSEWHERE).includes(it)) return "system";
  if (/^F\d+$/.test(key)) return mods.has("alt") ? "system" : null;
  // Ctrl with a letter moves the cursor in every text field of a Mac, and Ctrl+Alt is AltGr elsewhere.
  if (mac ? mods.has("ctrl") && !mods.has("mod") && key !== "Tab" : mods.has("alt")) return "system";
  return mods.has("mod") || mods.has("ctrl") ? null : "noModifier";
}

/** Pressed with ⌘, Ctrl or Alt: it is a shortcut, and not what the key does on its own. */
export const isCombo = (e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean }) => e.metaKey || e.ctrlKey || e.altKey;

/** Where a key writes instead of doing something. */
export const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && !!target.closest("input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea, select, [contenteditable]:not([contenteditable=false])");

/** Whether a text field has its own use for it. */
export const writes = (combo: string) => combo === "mod+Z" || !/^(mod|ctrl)\+|^(\w+\+)*F\d+$/.test(combo);
