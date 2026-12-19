// Shared building blocks: buttons, fields, dialogs, menus, toasts and empty states.
// Dialogs, menus and toasts are reached through useUI().

import { ButtonHTMLAttributes, createContext, CSSProperties, ReactNode, RefObject, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Key, t } from "../i18n";
import { isCombo, isComposing, watchWriting, isMac, isTyping } from "../commands/keys";
import { pushLayer } from "../layers";
import { Icon, IconName } from "./icons";

// --- Types -------------------------------------------------------------------

export type ToastKind = "info" | "success" | "warn" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
  primary?: boolean;
}

export interface ToastOptions {
  /** A second line under the title. */
  text?: string;
  /** Git's own message, shown as code. */
  detail?: string;
  actions?: ToastAction[];
  /** Stays until dismissed, as errors and warnings do. */
  stays?: boolean;
}

export interface Field {
  name: string;
  label: string;
  value?: string;
  placeholder?: string;
  /** Renders a checkbox; its value comes back as "true" or "". */
  checkbox?: boolean;
  multiline?: boolean;
  /** Names, paths and URLs: monospaced. */
  mono?: boolean;
  /** What is wrong with a value, or null. An invalid field can't be submitted. */
  validate?: (value: string) => string | null;
  /** Renders a list to choose from: each value and its text. */
  options?: [value: string, text: string][];
  /** Under the field, about the value it has now. */
  describe?: (value: string) => ReactNode;
}

export interface PromptOptions {
  title: string;
  message?: ReactNode;
  fields: Field[];
  confirm?: string;
  danger?: boolean;
}

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirm?: string;
  danger?: boolean;
}

export interface MenuItem {
  label: string;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  hint?: string;
  icon?: IconName;
  /** Set on every item of a group to pick from: the chosen one gets a check mark. */
  checked?: boolean;
  /** Under its label: what it will do, or why it can't. It can keep loading while the menu is open. */
  detail?: ReactNode;
}

/** `"-"` draws a separator and `heading` a small title. */
export type MenuEntry = MenuItem | { heading: string } | "-";

/** Where a menu opens: at the pointer, or next to a button (see `below`). */
export interface MenuPoint {
  clientX: number;
  clientY: number;
  /** The menu's right edge goes at `clientX`, instead of its left one. */
  alignRight?: boolean;
  preventDefault?: () => void;
  currentTarget?: EventTarget | null;
}

interface UI {
  toast: (title: string, kind?: ToastKind, options?: ToastOptions) => void;
  prompt: (opts: PromptOptions) => Promise<Record<string, string> | null>;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  menu: (at: MenuPoint, items: MenuEntry[]) => void;
}

const UIContext = createContext<UI | null>(null);

export function useUI(): UI {
  const ui = useContext(UIContext);
  if (!ui) throw new Error("useUI needs <UIProvider>");
  return ui;
}

/** The point to open a menu right under a button. */
export function below(el: Element, align: "left" | "right" = "left"): MenuPoint {
  const r = el.getBoundingClientRect();
  return { clientX: align === "right" ? r.right : r.left, clientY: r.bottom + 4, alignRight: align === "right", currentTarget: el };
}

/** The key that adds a second thing to what is chosen. On a Mac, Ctrl + click is the right button. */
export const modKey = isMac ? "⌘" : "Ctrl";
export const isModClick = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);

/** Errors come as a plain explanation, a blank line and git's own message; or just git's message. */
export function splitError(message: string): { note: string | null; detail: string | null } {
  const i = message.indexOf("\n\n");
  if (i > 0) return { note: message.slice(0, i), detail: message.slice(i + 2) };
  return /\n|fatal:|error:|^\S*!|class=/.test(message) ? { note: null, detail: message } : { note: message, detail: null };
}

// --- Leaving -----------------------------------------------------------------

const GHOST_MS = 120;
let ghosts = 0;

/**
 * Play an exit animation without holding anything up: when the element leaves
 * the page, a copy that can't be clicked fades out in its place.
 * `within`: only if this ancestor stays, so closing a whole panel doesn't send off each row.
 * `skip`: not while this is true.
 */
export function useExit(ref: RefObject<HTMLElement | null>, within?: string, skip?: RefObject<boolean>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    return () => {
      if (ghosts > 12 || skip?.current) return;
      const r = el.getBoundingClientRect();
      const host = within ? el.closest(within) : document.body;
      const ghost = el.cloneNode(true) as HTMLElement;
      const fields = el.querySelectorAll<HTMLInputElement>("input, textarea, select");
      ghosts++;
      queueMicrotask(() => {
        if (el.isConnected || !host?.isConnected || !r.width) {
          ghosts--;
          return;
        }
        ghost.querySelectorAll<HTMLInputElement>("input, textarea, select").forEach((f, i) => {
          f.value = fields[i].value;
          f.checked = fields[i].checked;
          f.removeAttribute("autofocus");
        });
        ghost.classList.add("ghost");
        ghost.inert = true;
        ghost.setAttribute("aria-hidden", "true");
        ghost.removeAttribute("role");
        Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
        document.body.append(ghost);
        setTimeout(() => {
          ghost.remove();
          ghosts--;
        }, GHOST_MS);
      });
    };
  }, [ref, within, skip]);
}

/**
 * A dialog or a menu on top of the rest: while it is the one at the top, it takes
 * Escape before anyone else. With `trap`, the focus can't leave it either.
 */
export function useLayer(ref: RefObject<HTMLElement | null>, onEscape: () => void, trap = false) {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useLayoutEffect(() => {
    const { isTop, pop } = pushLayer();
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === "Escape" && !isComposing(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        latest.current();
      } else if (trap && e.key === "Tab" && ref.current) {
        const all = focusable(ref.current);
        const now = document.activeElement as HTMLElement;
        const edge = e.shiftKey ? all[0] : all[all.length - 1];
        // Also from the page, where the focus goes when its button is turned off.
        if (now === edge || !ref.current.contains(now) || (e.shiftKey && !all.includes(now))) {
          e.preventDefault();
          (e.shiftKey ? all[all.length - 1] : all[0])?.focus();
        }
      }
    };
    const onFocus = (e: FocusEvent) => {
      const to = e.target as Element;
      // The notices are over everything, and can be answered.
      if (!trap || !isTop() || !ref.current || ref.current.contains(to) || to.closest?.(".toasts")) return;
      focusable(ref.current)[0]?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      pop();
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
    };
  }, [ref, trap]);
}

// --- Provider ----------------------------------------------------------------

interface Toast extends ToastOptions {
  id: number;
  title: string;
  kind: ToastKind;
}

type Dialog =
  | { kind: "prompt"; opts: PromptOptions; resolve: (v: Record<string, string> | null) => void }
  | { kind: "confirm"; opts: ConfirmOptions; resolve: (v: boolean) => void };

let nextId = 1;

export function UIProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<(Dialog & { id: number }) | null>(null);
  const [menu, setMenu] = useState<{ id: number; at: MenuPoint; items: MenuEntry[]; owner: Element | null } | null>(null);

  const toast = useCallback((title: string, kind: ToastKind = "info", options: ToastOptions = {}) => {
    const id = nextId++;
    setToasts((t) => [...t.slice(-3), { ...options, id, title, kind }]);
  }, []);
  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const prompt = useCallback(
    (opts: PromptOptions) => new Promise<Record<string, string> | null>((resolve) => setDialog({ id: nextId++, kind: "prompt", opts, resolve })),
    [],
  );
  const confirm = useCallback(
    (opts: ConfirmOptions) => new Promise<boolean>((resolve) => setDialog({ id: nextId++, kind: "confirm", opts, resolve })),
    [],
  );
  const openMenu = useCallback<UI["menu"]>((at, items) => {
    at.preventDefault?.();
    const { clientX, clientY, alignRight } = at;
    setMenu({ id: nextId++, at: { clientX, clientY, alignRight }, items, owner: at.currentTarget instanceof Element ? at.currentTarget : null });
  }, []);

  useMenuKey();
  useWriting();

  const ui = useRef<UI>({ toast, prompt, confirm, menu: openMenu }).current;

  return (
    <UIContext.Provider value={ui}>
      {children}
      {menu && <ContextMenu key={menu.id} {...menu} onClose={() => setMenu(null)} />}
      {dialog?.kind === "prompt" && (
        <PromptDialog
          key={dialog.id}
          opts={dialog.opts}
          onDone={(v) => {
            dialog.resolve(v);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "confirm" && (
        <PromptDialog
          key={dialog.id}
          opts={{ ...dialog.opts, fields: [] }}
          onDone={(v) => {
            dialog.resolve(v !== null);
            setDialog(null);
          }}
        />
      )}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <ToastCard key={t.id} toast={t} onClose={dismiss} />
        ))}
      </div>
    </UIContext.Provider>
  );
}

// --- Toasts ------------------------------------------------------------------

const TOAST_ICON: Record<ToastKind, IconName> = { info: "info", success: "check", warn: "triangle-alert", error: "alert" };

function ToastCard({ toast, onClose }: { toast: Toast; onClose: (id: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useExit(ref);
  // Errors and warnings stay until dismissed: they are often worth reading in full.
  const stays = toast.stays || toast.kind === "error" || toast.kind === "warn";
  const close = () => onClose(toast.id);
  return (
    <div ref={ref} className={`toast ${toast.kind}`} role={stays ? "alert" : "status"}>
      <span className="toast-icon"><Icon name={TOAST_ICON[toast.kind]} size={12} /></span>
      <div className="toast-text">
        <strong>{toast.title}</strong>
        {toast.text && <span>{toast.text}</span>}
        {toast.detail && <pre className="error-block">{toast.detail}</pre>}
        {(toast.actions?.length || toast.detail) && (
          <div className="toast-actions">
            {toast.actions?.map((a) => (
              <Button
                key={a.label}
                small
                variant={a.primary ? "primary" : undefined}
                onClick={() => {
                  close();
                  a.onClick();
                }}
              >
                {a.label}
              </Button>
            ))}
            {toast.detail && <Button small onClick={() => navigator.clipboard.writeText(toast.detail!)}>{t("app.copyError")}</Button>}
          </div>
        )}
      </div>
      <IconButton icon="x" label={t("app.dismiss")} size={22} iconSize={13} onClick={close} />
      {/* The line is also the timer: hovering the toast pauses both. */}
      {!stays && <span className="toast-life" onAnimationEnd={close} />}
    </div>
  );
}

// --- Buttons -----------------------------------------------------------------

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "danger" | "quiet";
  small?: boolean;
  icon?: IconName;
  /** Shows a spinner and disables the button. */
  loading?: boolean;
}

export function Button({ variant, small, icon, loading, className, children, disabled, type = "button", ...rest }: ButtonProps) {
  const cls = ["btn", variant, small && "small", className].filter(Boolean).join(" ");
  return (
    <button type={type} className={cls} disabled={disabled || loading} {...rest}>
      {loading ? <Spinner /> : icon && <Icon name={icon} size={14} />}
      {children}
    </button>
  );
}

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> {
  icon: IconName;
  /** Read out by screen readers, and the tooltip unless `title` says more. */
  label: string;
  size?: number;
  iconSize?: number;
  tone?: "ok" | "danger";
}

export function IconButton({ icon, label, size = 28, iconSize = 16, tone, title, className, style, ...rest }: IconButtonProps) {
  return (
    <button
      type="button"
      className={["icon-btn", tone, className].filter(Boolean).join(" ")}
      aria-label={label}
      title={title ?? label}
      style={{ width: size, height: size, ...style }}
      {...rest}
    >
      <Icon name={icon} size={iconSize} />
    </button>
  );
}

/** Copies `text`, and shows a check mark for a moment. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <IconButton
      icon={copied ? "check" : "copy"}
      label={copied ? t("app.copied") : label}
      size={24}
      iconSize={13}
      className={copied ? "copied" : undefined}
      onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(true))}
    />
  );
}

// --- Form controls -----------------------------------------------------------

/** A label on top of a control, with an optional hint or error under it. */
export function FieldRow({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <label className={`field${error ? " invalid" : ""}`}>
      <span className="field-label">{label}</span>
      {children}
      {error ? <span className="hint bad" role="alert">{error}</span> : hint && <span className="hint">{hint}</span>}
    </label>
  );
}

export function Checkbox({ checked, onChange, disabled, children }: { checked: boolean; onChange: (on: boolean) => void; disabled?: boolean; children: ReactNode }) {
  return (
    <label className={`check${disabled ? " disabled" : ""}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}

/** Pick one of a few options; the highlight slides to the chosen one. */
export function Segmented<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  const group = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<CSSProperties | null>(null);
  // The options are as wide as their texts, which change with the language.
  const texts = options.map(([, text]) => text).join("\n");
  useLayoutEffect(() => {
    const el = group.current?.querySelector<HTMLElement>("[aria-checked=true]");
    setThumb(el ? { width: el.offsetWidth, transform: `translateX(${el.offsetLeft}px)` } : null);
  }, [value, texts]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const i = options.findIndex(([v]) => v === value);
    const next = (i + step + options.length) % options.length;
    onChange(options[next][0]);
    (group.current?.querySelectorAll("button")[next] as HTMLElement | undefined)?.focus();
  };

  return (
    <div className="segmented" role="radiogroup" aria-label={label} ref={group} onKeyDown={onKeyDown}>
      {thumb && <span className="segmented-thumb" style={thumb} />}
      {options.map(([v, text]) => (
        <button key={String(v)} type="button" role="radio" aria-checked={v === value} tabIndex={v === value ? 0 : -1} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

// --- Dialogs -----------------------------------------------------------------

const FOCUSABLE = "button, input, select, textarea, a[href], [tabindex]";
const focusable = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.matches(":disabled, [tabindex='-1']") && el.getClientRects().length > 0);

/** What every dialog does with the focus: it goes in, it can't get out, and it goes back when it closes. */
export function useDialogFocus(root: RefObject<HTMLElement | null>, onClose: () => void) {
  // First, so that on closing it has already let go when the focus goes back.
  useLayer(root, onClose, true);
  useLayoutEffect(() => {
    const el = root.current!;
    const before = document.activeElement as HTMLElement | null;
    if (!el.contains(before)) {
      const first = el.querySelector<HTMLElement>("[data-autofocus]") ?? focusable(el).find((x) => !x.closest(".modal-head")) ?? focusable(el)[0];
      first?.focus();
    }
    return () => before?.focus?.({ preventScroll: true });
  }, [root]);
}

interface ModalProps {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  width?: number;
  /** For actions that lose something: a warning sign, and no close button to mistake for "no". */
  danger?: boolean;
}

/**
 * A dialog: traps the focus while open and gives it back on closing.
 * Its content goes in a `.modal-body` and its buttons in a `.modal-actions`, where the one to
 * close or cancel is: there is no other in its head.
 * Focus starts on `[data-autofocus]`, or on the first control.
 */
export function Modal({ title, subtitle, children, onClose, width = 460, danger }: ModalProps) {
  const overlay = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useExit(overlay);
  useDialogFocus(overlay, onClose);

  return (
    <div className="overlay" ref={overlay} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${danger ? " danger" : ""}`} style={{ width }} role={danger ? "alertdialog" : "dialog"} aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="modal-head">
          {danger && <span className="modal-sign"><Icon name="triangle-alert" /></span>}
          <div className="modal-titles">
            <h3 id={titleId}>{title}</h3>
            {subtitle && <div className="hint">{subtitle}</div>}
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}

function PromptDialog({ opts, onDone }: { opts: PromptOptions; onDone: (v: Record<string, string> | null) => void }) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(opts.fields.map((f) => [f.name, f.value ?? ""])),
  );
  const firstText = opts.fields.find((f) => !f.checkbox)?.name;
  const errorOf = (f: Field) => (values[f.name].trim() && f.validate?.(values[f.name].trim())) || null;
  const invalid = opts.fields.some(errorOf);
  const set = (name: string, value: string) => setValues({ ...values, [name]: value });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!invalid) onDone(values);
  };
  return (
    <Modal title={opts.title} danger={opts.danger} width={opts.danger ? 440 : 460} onClose={() => onDone(null)}>
      <form onSubmit={submit}>
        <div className="modal-body">
          {opts.message && <div className="modal-message">{opts.message}</div>}
          {opts.fields.map((f) => {
            if (f.options) {
              return (
                <FieldRow key={f.name} label={f.label} hint={f.describe?.(values[f.name])}>
                  <span className="select wide">
                    <select data-autofocus={f.name === firstText ? "" : undefined} value={values[f.name]} onChange={(e) => set(f.name, e.target.value)}>
                      {f.options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                    </select>
                    <Icon name="chevron-down" size={12} />
                  </span>
                </FieldRow>
              );
            }
            if (f.checkbox) {
              return (
                <Checkbox key={f.name} checked={values[f.name] === "true"} onChange={(on) => set(f.name, on ? "true" : "")}>
                  {f.label}
                </Checkbox>
              );
            }
            const shared = {
              value: values[f.name],
              placeholder: f.placeholder,
              className: f.mono ? "mono" : undefined,
              "data-autofocus": f.name === firstText ? "" : undefined,
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(f.name, e.target.value),
            };
            return (
              <FieldRow key={f.name} label={f.label} error={errorOf(f)} hint={f.describe?.(values[f.name])}>
                {f.multiline ? <textarea rows={3} {...shared} /> : <input spellCheck={false} aria-invalid={!!errorOf(f)} {...shared} />}
              </FieldRow>
            );
          })}
        </div>
        <div className="modal-actions">
          {/* A dangerous button never starts with the focus. */}
          <Button onClick={() => onDone(null)} data-autofocus={opts.danger && !firstText ? "" : undefined}>{t("app.cancel")}</Button>
          <Button type="submit" variant={opts.danger ? "danger" : "primary"} disabled={invalid} data-autofocus={!opts.danger && !firstText ? "" : undefined}>
            {opts.confirm ?? t("app.ok")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// --- Context menu ------------------------------------------------------------

const EDGE = 6;

function ContextMenu({ at, items, owner, onClose }: { at: MenuPoint; items: MenuEntry[]; owner: Element | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>({ left: at.clientX, top: at.clientY });
  const close = useRef(onClose);
  close.current = onClose;
  useExit(ref);
  useLayer(ref, onClose);

  // Open away from the edges of the window, growing from the corner next to the pointer.
  useLayoutEffect(() => {
    const el = ref.current!;
    const { offsetWidth: w, offsetHeight: h } = el;
    const { clientX: x, clientY: y } = at;
    const left = at.alignRight || x + w > window.innerWidth - EDGE;
    const up = y + h > window.innerHeight - EDGE;
    const fit = (v: number, size: number, max: number) => Math.max(EDGE, Math.min(v, max - size - EDGE));
    const px = fit(left ? x - w : x, w, window.innerWidth);
    const py = fit(up ? y - h : y, h, window.innerHeight);
    setPlace({ left: px, top: py, transformOrigin: `${x - px}px ${y - py}px` });
  }, [at]);

  // The arrows work right away; what opened the menu looks pressed and gets the focus back.
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current!.focus({ preventScroll: true });
    owner?.setAttribute("data-menu-open", "");
    return () => {
      owner?.removeAttribute("data-menu-open");
      if (!ref.current || ref.current.contains(document.activeElement) || document.activeElement === document.body) before?.focus?.({ preventScroll: true });
    };
  }, [owner]);

  useEffect(() => {
    const leave = (e: Event) => {
      if (e.type === "mousedown" && ref.current?.contains(e.target as Node)) return;
      close.current();
    };
    const events = ["mousedown", "blur", "resize"];
    events.forEach((n) => window.addEventListener(n, leave));
    return () => events.forEach((n) => window.removeEventListener(n, leave));
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const all = [...ref.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = { ArrowDown: (i + 1) % all.length, ArrowUp: i <= 0 ? all.length - 1 : i - 1, Home: 0, End: all.length - 1 }[e.key];
    if (next !== undefined) all[next]?.focus();
    // A letter goes to the next entry that starts with it.
    else if (e.key.length === 1 && e.key !== " " && !isCombo(e)) {
      const starts = (b: HTMLElement) => b.querySelector(".menu-label")!.textContent!.toLowerCase().startsWith(e.key.toLowerCase());
      [...all.slice(i + 1), ...all.slice(0, i + 1)].find(starts)?.focus();
    } else if (e.key !== "Tab") return;
    e.preventDefault();
  };

  const hasIcons = items.some((it) => it !== "-" && "icon" in it);
  return (
    <div className="menu" ref={ref} style={place} role="menu" aria-label={owner?.getAttribute("aria-label") || t("commands.menu")} tabIndex={-1} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it, i) => {
        if (it === "-") return <div key={i} className="menu-sep" role="separator" />;
        if ("heading" in it) return <div key={i} className="menu-heading" role="presentation">{it.heading}</div>;
        const pickable = it.checked !== undefined;
        return (
          <button
            key={i}
            type="button"
            role={pickable ? "menuitemradio" : "menuitem"}
            aria-checked={pickable ? it.checked : undefined}
            className={`menu-item${it.danger ? " danger" : ""}${it.detail ? " two" : ""}`}
            disabled={it.disabled}
            onMouseMove={(e) => e.currentTarget !== document.activeElement && e.currentTarget.focus({ preventScroll: true })}
            onClick={() => {
              onClose();
              it.onClick?.();
            }}
          >
            {pickable && <span className="menu-check">{it.checked && <Icon name="check" size={14} />}</span>}
            {it.icon ? <Icon name={it.icon} size={15} /> : hasIcons && <span className="menu-no-icon" />}
            {it.detail ? (
              <span className="menu-text">
                <span className="menu-label">{it.label}</span>
                <span className="menu-detail">{it.detail}</span>
              </span>
            ) : (
              <span className="menu-label">{it.label}</span>
            )}
            {it.hint && <span className="menu-hint">{it.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}

// --- States ------------------------------------------------------------------

/** The middle of an area with nothing to show: what happens and what to do next. */
export function EmptyState({ art, title, children, action }: { art?: ReactNode; title?: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="state">
      {art}
      {title && <h3>{title}</h3>}
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ title, message, onRetry }: { title: string; message: string; onRetry?: () => void }) {
  const { note, detail } = splitError(message);
  return (
    <div className="state" role="alert">
      <span className="state-sign"><Icon name="triangle-alert" size={24} /></span>
      <h3>{title}</h3>
      {note && <p>{note}</p>}
      {detail && <pre className="error-block">{detail}</pre>}
      {onRetry && <Button variant="primary" icon="rotate-cw" onClick={onRetry}>{t("app.retry")}</Button>}
    </div>
  );
}

/** The shape of content on its way. Shows up only if the wait is noticeable. */
export function Skeleton({ width, height = 12, round, style }: { width: number | string; height?: number; round?: boolean; style?: CSSProperties }) {
  return <span className="skeleton" style={{ width, height, borderRadius: round ? "50%" : undefined, ...style }} />;
}

/** A few skeleton lines, for text. */
export function SkeletonLines({ widths }: { widths: (number | string)[] }) {
  return (
    <div className="skeleton-lines" role="status" aria-label={t("app.loading")}>
      {widths.map((w, i) => <Skeleton key={i} width={w} />)}
    </div>
  );
}

// --- Moving with the keyboard -------------------------------------------------

/**
 * Arrow keys, Home and End to go around the elements of a list, in `onKeyDown` of what holds
 * them. `across`: left and right instead of up and down. True if it was one of those keys.
 */
export function moveFocus(e: React.KeyboardEvent<HTMLElement>, selector: string, across = false): boolean {
  if (e.defaultPrevented || isCombo(e) || isTyping(e.target)) return false;
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)].filter((el) => !el.matches(":disabled"));
  const i = all.findIndex((el) => el.contains(e.target as Node));
  const [back, on] = across ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
  const to = { [on]: i + 1, [back]: i - 1, Home: 0, End: all.length - 1 }[e.key];
  const next = to === undefined || i < 0 ? undefined : all[to];
  // At the end of a list inside another one, the outer one goes on.
  if (!next || next === all[i]) return false;
  e.preventDefault();
  next.focus();
  return true;
}

/** The Enter that picks a word, in Chinese or Japanese, must not send the form it is written in. */
function useWriting() {
  useEffect(() => watchWriting(window), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && isComposing(e) && e.target instanceof HTMLInputElement) e.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

/**
 * Shift+F10 or the menu key open the menu of what has the focus, also on a Mac and in
 * the lists where the focus is on the whole list.
 */
function useMenuKey() {
  useEffect(() => {
    let opened = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
      const focused = document.activeElement;
      if (!focused || focused === document.body || isTyping(focused) || focused.closest(".menu")) return;
      const el = document.getElementById(focused.getAttribute("aria-activedescendant") ?? "") ?? focused;
      const r = el.getBoundingClientRect();
      e.preventDefault();
      opened = Date.now();
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + Math.min(24, r.width / 2), clientY: r.top + Math.min(r.height, 34) - 4 }));
    };
    // The system sends its own right after, which would open another one.
    const onMenu = (e: Event) => {
      if (!e.isTrusted || Date.now() - opened > 500) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("contextmenu", onMenu, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("contextmenu", onMenu, true);
    };
  }, []);
}

// --- Small pieces ------------------------------------------------------------

export function Pill({ tone, children }: { tone?: "warn" | "bad" | "accent"; children: ReactNode }) {
  return <span className={`pill${tone ? ` ${tone}` : ""}`}>{children}</span>;
}

const STATUS: Record<string, [letter: string, name: Key]> = {
  added: ["A", "app.statusAdded"],
  deleted: ["D", "app.statusDeleted"],
  modified: ["M", "app.statusModified"],
  renamed: ["R", "app.statusRenamed"],
  copied: ["C", "app.statusCopied"],
  typechange: ["T", "app.statusTypechange"],
  untracked: ["U", "app.statusUntracked"],
  conflicted: ["!", "app.statusConflicted"],
};

/** A file's status: a letter besides the color. */
export function StatusDot({ status }: { status: string }) {
  const [letter, key] = STATUS[status] ?? ["?", null];
  const name = key ? t(key) : status;
  return <span className={`status st-${status}`} title={name}>{letter}</span>;
}

/** File name first, then its folder in a quieter tone. */
export function FilePath({ path }: { path: string }) {
  const slash = path.lastIndexOf("/");
  return (
    <>
      <span className="file-name">{path.slice(slash + 1)}</span>
      <span className="file-dir">{slash > 0 ? path.slice(0, slash) : ""}</span>
    </>
  );
}

// All of them can carry white text.
const AVATAR_COLORS = ["#2563eb", "#c2540a", "#13874e", "#c2416b", "#7c3aed", "#0e7c90", "#a16207", "#5b6472"];

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function Avatar({ name, email, size = 20 }: { name: string; email: string; size?: number }) {
  const initials =
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase())
      .join("") || "?";
  return (
    <span
      className="avatar"
      title={`${name || "—"} <${email || "—"}>`}
      style={{ width: size, height: size, fontSize: size * 0.43, background: AVATAR_COLORS[hash(email || name) % AVATAR_COLORS.length] }}
    >
      {initials}
    </span>
  );
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

/** A draggable divider that resizes the panel next to it. */
export function Resizer({ value, onChange, min, max, invert = false }: { value: number; onChange: (v: number) => void; min: number; max: number; invert?: boolean }) {
  const start = (e: React.MouseEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const v0 = value;
    const move = (ev: MouseEvent) => {
      const d = ev.clientX - x0;
      onChange(Math.max(min, Math.min(max, v0 + (invert ? -d : d))));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("resizing");
    };
    document.body.classList.add("resizing");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  return <div className="resizer" onMouseDown={start} role="separator" aria-orientation="vertical" />;
}

/** Whether a media query matches, kept up to date. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (changed) => {
      const media = matchMedia(query);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => matchMedia(query).matches,
  );
}

export function readStored<T>(key: string, initial: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? initial : (JSON.parse(raw) as T);
  } catch {
    return initial;
  }
}

/** A value kept in localStorage. It can switch to another key. */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [held, setHeld] = useState(() => ({ key, value: readStored(key, initial) }));
  let value = held.value;
  if (held.key !== key) {
    value = readStored(key, initial);
    setHeld({ key, value });
  }
  const set = useCallback(
    (next: T) => {
      setHeld({ key, value: next });
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent("gitopen-stored", { detail: key }));
    },
    [key],
  );
  // Other components using the same key follow the change.
  useEffect(() => {
    const onChange = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== key) return;
      setHeld((h) => ({ key, value: readStored(key, h.value) }));
    };
    window.addEventListener("gitopen-stored", onChange);
    return () => window.removeEventListener("gitopen-stored", onChange);
  }, [key]);
  return [value, set];
}
