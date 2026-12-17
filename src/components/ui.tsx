// Shared building blocks: toasts, dialogs and context menus, reached through useUI().

import { createContext, ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

// --- Types -------------------------------------------------------------------

export type ToastKind = "info" | "success" | "warn" | "error";

export interface Field {
  name: string;
  label: string;
  value?: string;
  placeholder?: string;
  /** Renders a checkbox; its value comes back as "true" or "". */
  checkbox?: boolean;
  multiline?: boolean;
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
}

/** `"-"` draws a separator. */
export type MenuEntry = MenuItem | "-";

interface UI {
  toast: (message: string, kind?: ToastKind) => void;
  prompt: (opts: PromptOptions) => Promise<Record<string, string> | null>;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  menu: (e: { clientX: number; clientY: number; preventDefault?: () => void }, items: MenuEntry[]) => void;
}

const UIContext = createContext<UI | null>(null);

export function useUI(): UI {
  const ui = useContext(UIContext);
  if (!ui) throw new Error("useUI needs <UIProvider>");
  return ui;
}

// --- Provider ----------------------------------------------------------------

interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
}

type Dialog =
  | { kind: "prompt"; opts: PromptOptions; resolve: (v: Record<string, string> | null) => void }
  | { kind: "confirm"; opts: ConfirmOptions; resolve: (v: boolean) => void };

let nextId = 1;

export function UIProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);

  const toast = useCallback((message: string, kind: ToastKind = "info") => {
    const id = nextId++;
    setToasts((t) => [...t.slice(-3), { id, message, kind }]);
    // Errors and warnings stay until dismissed: they are often worth reading in full.
    if (kind !== "error" && kind !== "warn") setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  const prompt = useCallback(
    (opts: PromptOptions) => new Promise<Record<string, string> | null>((resolve) => setDialog({ kind: "prompt", opts, resolve })),
    [],
  );
  const confirm = useCallback(
    (opts: ConfirmOptions) => new Promise<boolean>((resolve) => setDialog({ kind: "confirm", opts, resolve })),
    [],
  );
  const openMenu = useCallback<UI["menu"]>((e, items) => {
    e.preventDefault?.();
    setMenu({ x: e.clientX, y: e.clientY, items });
  }, []);

  const ui = useRef<UI>({ toast, prompt, confirm, menu: openMenu }).current;

  return (
    <UIContext.Provider value={ui}>
      {children}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {dialog?.kind === "prompt" && (
        <PromptDialog
          opts={dialog.opts}
          onDone={(v) => {
            dialog.resolve(v);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "confirm" && (
        <PromptDialog
          opts={{ ...dialog.opts, fields: [] }}
          onDone={(v) => {
            dialog.resolve(v !== null);
            setDialog(null);
          }}
        />
      )}
      <div className="toasts" role="status">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            <span className="toast-text">{t.message}</span>
            <button className="toast-close" aria-label="Cerrar aviso" onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}>
              ×
            </button>
          </div>
        ))}
      </div>
    </UIContext.Provider>
  );
}

// --- Modal -------------------------------------------------------------------

export function Modal({ title, children, onClose, width = 420 }: { title: string; children: ReactNode; onClose: () => void; width?: number }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width }} role="dialog" aria-label={title}>
        <h3 className="modal-title">{title}</h3>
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
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onDone(values);
  };
  return (
    <Modal title={opts.title} onClose={() => onDone(null)}>
      <form onSubmit={submit} className="modal-form">
        {opts.message && <div className="modal-message">{opts.message}</div>}
        {opts.fields.map((f) =>
          f.checkbox ? (
            <label key={f.name} className="check">
              <input
                type="checkbox"
                checked={values[f.name] === "true"}
                onChange={(e) => setValues({ ...values, [f.name]: e.target.checked ? "true" : "" })}
              />
              {f.label}
            </label>
          ) : (
            <label key={f.name} className="field">
              <span>{f.label}</span>
              {f.multiline ? (
                <textarea
                  rows={3}
                  value={values[f.name]}
                  placeholder={f.placeholder}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                />
              ) : (
                <input
                  autoFocus={f.name === firstText}
                  spellCheck={false}
                  value={values[f.name]}
                  placeholder={f.placeholder}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                />
              )}
            </label>
          ),
        )}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => onDone(null)}>
            Cancelar
          </button>
          <button type="submit" className={`btn ${opts.danger ? "danger" : "primary"}`} autoFocus={!firstText}>
            {opts.confirm ?? "Aceptar"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// --- Context menu ------------------------------------------------------------

function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuEntry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });

  // Keep the menu inside the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      x: Math.min(x, window.innerWidth - r.width - 6),
      y: Math.min(y, window.innerHeight - r.height - 6),
    });
  }, [x, y]);

  useEffect(() => {
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e.type === "mousedown" && ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [onClose]);

  return (
    <div className="menu" ref={ref} style={{ left: pos.x, top: pos.y }} role="menu" onContextMenu={(e) => e.preventDefault()}>
      {items.map((it, i) =>
        it === "-" ? (
          <div key={i} className="menu-sep" />
        ) : (
          <button
            key={i}
            role="menuitem"
            className={`menu-item${it.danger ? " danger" : ""}`}
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onClick?.();
            }}
          >
            <span>{it.label}</span>
            {it.hint && <span className="menu-hint">{it.hint}</span>}
          </button>
        ),
      )}
    </div>
  );
}

// --- Small pieces ------------------------------------------------------------

const AVATAR_COLORS = ["#4f9dff", "#f5a524", "#3fcf8e", "#f06595", "#a78bfa", "#22c5d6", "#ff7b54", "#94a3b8"];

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
      title={`${name} <${email}>`}
      style={{ width: size, height: size, fontSize: size * 0.42, background: AVATAR_COLORS[hash(email || name) % AVATAR_COLORS.length] }}
    >
      {initials}
    </span>
  );
}

export function Spinner() {
  return <span className="spinner" aria-label="Cargando" />;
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

/** A value kept in localStorage. */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (next: T) => {
      setV(next);
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent("gitopen-stored", { detail: key }));
    },
    [key],
  );
  // Other components using the same key follow the change.
  useEffect(() => {
    const onChange = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== key) return;
      try {
        const raw = localStorage.getItem(key);
        if (raw !== null) setV(JSON.parse(raw) as T);
      } catch {
        /* keep the current value */
      }
    };
    window.addEventListener("gitopen-stored", onChange);
    return () => window.removeEventListener("gitopen-stored", onChange);
  }, [key]);
  return [v, set];
}
