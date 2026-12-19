// Dragging branches and commits, with pointer events: HTML5 drag and drop clashes
// with Tauri's own on Windows. What can be dragged has `data-ref` (a full ref name)
// or `data-commit`; what scrolls by itself near its edges, `data-autoscroll`.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isComposing } from "../commands/keys";
import { sameThing, Thing } from "../drag";
import { pushLayer } from "../layers";
import { Icon } from "./icons";
import type { MenuPoint } from "./ui";

/** Less than this is a click, or a hand that shook. */
const THRESHOLD = 5;
/** How close to the top or bottom of a list it starts scrolling, how fast, and after how long there. */
const EDGE = 40;
const SPEED = 900;
const DELAY = 200;

/** What the label next to the pointer says. */
export interface Look {
  label: string;
  icon: "git-branch" | "git-commit";
  /** What dropping it here would do, or why not. */
  text: string | null;
  ok: boolean;
}

interface Does {
  /** Null if it can't be dragged now. */
  describe: (what: Thing, on: Thing | null) => Look | null;
  onDrop: (at: MenuPoint, what: Thing, on: Thing) => void;
}

/** The element of a thing, and the thing. */
export function thingAt(el: Element | null): [HTMLElement, Thing] | null {
  const ref = el?.closest<HTMLElement>("[data-ref]");
  if (ref?.dataset.ref) return [ref, { kind: "branch", ref: ref.dataset.ref }];
  const row = el?.closest<HTMLElement>("[data-commit]");
  return row?.dataset.commit ? [row, { kind: "commit", id: row.dataset.commit }] : null;
}

class Board {
  look: (Look & { x: number; y: number }) | null = null;
  private listeners = new Set<() => void>();
  set(look: Board["look"]) {
    this.look = look;
    this.listeners.forEach((l) => l());
  }
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };
}

function Ghost({ board }: { board: Board }) {
  const look = useSyncExternalStore(board.subscribe, () => board.look);
  if (!look) return null;
  return (
    <div className={`drag-ghost${look.ok ? " ok" : ""}`} style={{ transform: `translate(${look.x + 14}px, ${look.y + 14}px)` }} aria-hidden="true">
      <span className="drag-label">
        <Icon name={look.icon} size={12} />
        <span>{look.label}</span>
      </span>
      {look.text && <span className="drag-text">{look.text}</span>}
    </div>
  );
}

/** Eat the click that comes with letting go, so a drag doesn't also select. */
function eatClick() {
  const eat = (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
  };
  window.addEventListener("click", eat, true);
  setTimeout(() => window.removeEventListener("click", eat, true), 0);
}

/** `onPointerDown` goes on the element that holds what can be dragged. */
export function useDrag(does: Does) {
  const latest = useRef(does);
  latest.current = does;
  const [dragged, setDragged] = useState<Thing | null>(null);
  const [board] = useState(() => new Board());
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const onPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !e.isPrimary || e.pointerType === "touch" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || stop.current) return;
    const found = thingAt(e.target as Element);
    if (!found) return;
    const [, what] = found;
    const host = e.currentTarget;
    const id = e.pointerId;
    const start = { x: e.clientX, y: e.clientY };
    let { x, y } = start;
    let started = false;
    let on: Thing | null = null;
    let over: HTMLElement | null = null;
    let layer: ReturnType<typeof pushLayer> | null = null;
    let frame = 0;
    let edge: { el: HTMLElement; since: number; last: number; carry: number } | null = null;

    const hit = () => {
      const under = document.elementFromPoint(x, y);
      const found = under && host.contains(under) ? thingAt(under) : null;
      const target = found && !sameThing(found[1], what) ? found : null;
      if (target?.[0] !== over) {
        over?.removeAttribute("data-over");
        over = target?.[0] ?? null;
      }
      on = target?.[1] ?? null;
      const look = latest.current.describe(what, on);
      if (!look) return end(false);
      if (over) over.dataset.over = look.ok ? "yes" : "no";
      board.set({ ...look, x, y });
    };

    // Near the top or the bottom of a list, it scrolls, and the history loads more as it goes.
    const tick = (now: number) => {
      const lists = [...host.querySelectorAll<HTMLElement>("[data-autoscroll]")];
      const list = lists.find((el) => {
        const r = el.getBoundingClientRect();
        return x >= r.left && x <= r.right;
      });
      const r = list?.getBoundingClientRect();
      const depth = r ? Math.max(r.top + EDGE - y, y - (r.bottom - EDGE)) : 0;
      if (!list || !r || depth <= 0) edge = null;
      else if (!edge || edge.el !== list) edge = { el: list, since: now, last: now, carry: 0 };
      else {
        if (now - edge.since > DELAY) {
          const step = (y < r.top + EDGE ? -1 : 1) * SPEED * Math.min(1, depth / EDGE) * ((now - edge.last) / 1000) + edge.carry;
          const whole = Math.trunc(step);
          edge.carry = step - whole;
          list.scrollTop += whole;
        }
        edge.last = now;
      }
      hit();
      frame = requestAnimationFrame(tick);
    };

    const begin = () => {
      started = true;
      layer = pushLayer();
      document.body.classList.add("dragging");
      try {
        host.setPointerCapture(id);
      } catch {
        /* it is gone already */
      }
      getSelection()?.removeAllRanges();
      setDragged(what);
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("contextmenu", noMenu, true);
      host.addEventListener("lostpointercapture", cancel);
      frame = requestAnimationFrame(tick);
    };

    const cleanup = () => {
      stop.current = null;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("contextmenu", noMenu, true);
      host.removeEventListener("lostpointercapture", cancel);
      cancelAnimationFrame(frame);
      over?.removeAttribute("data-over");
      if (!started) return;
      layer?.pop();
      document.body.classList.remove("dragging");
      board.set(null);
      setDragged(null);
      try {
        host.releasePointerCapture(id);
      } catch {
        /* not held */
      }
    };

    /** With `drop`, open what it offers there. */
    function end(drop: boolean) {
      const target = on;
      const look = target && latest.current.describe(what, target);
      const was = started;
      cleanup();
      if (!was) return;
      if (drop) {
        eatClick();
        if (target && look?.ok) latest.current.onDrop({ clientX: x, clientY: y }, what, target);
        return;
      }
      // The button may still be down: its click mustn't select what is under it.
      const onLetGo = () => {
        window.removeEventListener("pointerup", onLetGo, true);
        eatClick();
      };
      window.addEventListener("pointerup", onLetGo, true);
      setTimeout(() => window.removeEventListener("pointerup", onLetGo, true), 10_000);
    }

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== id) return;
      ({ clientX: x, clientY: y } = ev);
      if (!started) {
        if (Math.hypot(x - start.x, y - start.y) < THRESHOLD) return;
        // Not if it can't be dragged now; then it stays what it was, a click.
        if (!latest.current.describe(what, null)) return cleanup();
        begin();
      }
      // It was let go where the page couldn't hear it.
      if (ev.buttons === 0) return end(false);
      hit();
    }
    function onUp(ev: PointerEvent) {
      if (ev.pointerId !== id) return;
      ({ clientX: x, clientY: y } = ev);
      if (started) hit();
      end(true);
    }
    function cancel() {
      end(false);
    }
    function onKey(ev: KeyboardEvent) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (ev.key === "Escape" && !isComposing(ev)) end(false);
    }
    function noMenu(ev: Event) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", cancel);
    stop.current = cleanup;
  };

  return { dragged, onPointerDown, ghost: <Ghost board={board} /> };
}
