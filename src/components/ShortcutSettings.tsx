import { useEffect, useRef, useState } from "react";
import { isMac, normalize, pressed, refused, show } from "../commands/keys";
import { ActionId, ACTIONS, IDS } from "../commands/list";
import { actionsFor, assign, keysOf, setShortcuts, useShortcuts } from "../commands/shortcuts";
import { t } from "../i18n";
import { Button, IconButton, useLayer } from "./ui";

const nameOf = (id: ActionId) => t(ACTIONS[id].text);

/** Listens to the next combination, before anyone else. */
function Recorder({ onKeys, onCancel }: { onKeys: (combo: string | null) => void; onCancel: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const latest = useRef({ onKeys, onCancel });
  latest.current = { onKeys, onCancel };
  useLayer(ref, onCancel);
  useEffect(() => {
    ref.current!.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      const combo = pressed(e);
      if (combo) latest.current.onKeys(combo === "Backspace" ? null : combo);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return <button type="button" ref={ref} className="keys-button on" onBlur={() => latest.current.onCancel()}>{t("commands.press")}</button>;
}

interface Doubt {
  id: ActionId;
  combo: string;
  /** Who has it now, or why it can't be. */
  taken?: ActionId[];
  why?: "noModifier" | "system" | "fixed";
}

export function ShortcutSettings() {
  const custom = useShortcuts();
  const [recording, setRecording] = useState<ActionId | null>(null);
  const [doubt, setDoubt] = useState<Doubt | null>(null);
  const list = useRef<HTMLUListElement>(null);

  // The button comes back once it stops listening, and the focus with it.
  const focusOn = (id: ActionId) => list.current?.querySelector<HTMLElement>(`[data-action="${id}"] .keys-button`)?.focus();
  const last = useRef<ActionId | null>(null);
  useEffect(() => {
    if (recording === null && last.current && (document.activeElement === document.body || !document.activeElement)) {
      focusOn(last.current);
    }
    last.current = recording ?? last.current;
  }, [recording]);

  const onKeys = (id: ActionId, combo: string | null) => {
    setRecording(null);
    if (combo === null) return setShortcuts(assign(custom, id, null));
    // The one it comes with is always good for it, even if nobody else can have it.
    const why = keysOf(id, {}) === normalize(combo) ? null : refused(combo);
    if (why) return setDoubt({ id, combo, why });
    const taken = actionsFor(combo).filter((other) => other !== id);
    if (taken.length > 0) return setDoubt({ id, combo, taken });
    setShortcuts(assign(custom, id, combo));
  };

  const doubtText = ({ combo, taken, why }: Doubt) => {
    const keys = show(combo);
    if (taken) return t("commands.taken", { keys, action: nameOf(taken[0]) });
    return why === "noModifier" ? t("commands.refusedModifier", { keys, mod: isMac ? "⌘" : "Ctrl" }) : t(why === "fixed" ? "commands.refusedFixed" : "commands.refusedSystem", { keys });
  };

  return (
    <>
      <ul className="keys-list" ref={list}>
        {IDS.map((id) => {
          const combo = keysOf(id);
          const own = keysOf(id, {});
          const twins = combo ? actionsFor(combo).filter((other) => other !== id) : [];
          const mine = doubt?.id === id ? doubt : null;
          return (
            <li key={id} data-action={id}>
              <div className="keys-row">
                <span className="keys-name">{nameOf(id)}</span>
                {id in custom && (
                  <IconButton icon="undo-2" size={24} iconSize={13} label={own ? t("commands.reset", { keys: show(own) }) : t("commands.resetNone")} onClick={() => {
                    const others = own ? actionsFor(own).filter((other) => other !== id) : [];
                    if (own && others.length > 0) setDoubt({ id, combo: own, taken: others });
                    else setShortcuts(assign(custom, id, own));
                    focusOn(id);
                  }} />
                )}
                {recording === id ? (
                  <Recorder onKeys={(keys) => onKeys(id, keys)} onCancel={() => setRecording(null)} />
                ) : (
                  <button
                    type="button"
                    className="keys-button"
                    aria-label={`${t("commands.shortcut", { action: nameOf(id) })}: ${combo ? show(combo) : t("commands.none")}`}
                    onClick={() => {
                      setDoubt(null);
                      setRecording(id);
                    }}
                  >
                    {combo ? show(combo) : <span className="muted">{t("commands.none")}</span>}
                  </button>
                )}
              </div>
              {recording === id && <span className="hint" role="status">{t("commands.pressHint")}</span>}
              {mine && (
                <div className="keys-doubt" role="alert">
                  <span>{doubtText(mine)}</span>
                  {mine.taken && (
                    <>
                      <Button small variant="primary" onClick={() => {
                        setShortcuts(assign(custom, id, mine.combo, mine.taken));
                        setDoubt(null);
                        focusOn(id);
                      }}>{t("commands.takeIt")}</Button>
                      <Button small onClick={() => {
                        setDoubt(null);
                        focusOn(id);
                      }}>{t("commands.leaveIt")}</Button>
                    </>
                  )}
                </div>
              )}
              {!mine && twins.length > 0 && <div className="keys-doubt" role="alert">{t("commands.repeated", { keys: show(combo!), action: nameOf(twins[0]) })}</div>}
            </li>
          );
        })}
      </ul>
      {Object.keys(custom).length > 0 && <Button small onClick={() => setShortcuts({})}>{t("commands.resetAll")}</Button>}
    </>
  );
}
