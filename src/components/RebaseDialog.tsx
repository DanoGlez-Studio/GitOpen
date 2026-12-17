import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, CommitBrief, RebaseAction, SubmoduleFollow } from "../api";
import { Key, t, tx } from "../i18n";
import { Icon } from "./icons";
import { Button, IconButton, Modal, SkeletonLines } from "./ui";

interface Row {
  commit: CommitBrief;
  action: RebaseAction;
  message: string;
}

const ACTIONS: { value: RebaseAction; label: Key; title: Key }[] = [
  { value: "pick", label: "panels.rebasePick", title: "panels.rebasePickTitle" },
  { value: "reword", label: "panels.rebaseReword", title: "panels.rebaseRewordTitle" },
  { value: "squash", label: "panels.rebaseSquash", title: "panels.rebaseSquashTitle" },
  { value: "fixup", label: "panels.rebaseFixup", title: "panels.rebaseFixupTitle" },
  { value: "drop", label: "panels.rebaseDrop", title: "panels.rebaseDropTitle" },
];

const SLIDE_MS = 180;

interface Props {
  repo: string;
  base: string;
  baseLabel: string;
  onClose: () => void;
  onDone: (ok: boolean, message: string, submodules?: SubmoduleFollow) => void;
}

/** Interactive rebase: reorder, reword, squash or drop the commits after `base`. Oldest on top. */
export function RebaseDialog({ repo, base, baseLabel, onClose, onDone }: Props) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [original, setOriginal] = useState<string[]>([]);

  useEffect(() => {
    api.rebaseCommits(repo, base).then(
      (cs) => {
        setRows(cs.map((commit) => ({ commit, action: "pick", message: commit.summary })));
        setOriginal(cs.map((c) => c.id));
      },
      (e) => setError(String(e)),
    );
  }, [repo, base]);

  const update = (i: number, patch: Partial<Row>) => setRows((r) => r && r.map((row, j) => (j === i ? { ...row, ...patch } : row)));
  const move = (i: number, d: -1 | 1) => {
    if (!rows || i + d < 0 || i + d >= rows.length) return;
    const next = [...rows];
    [next[i], next[i + d]] = [next[i + d], next[i]];
    pressed.current = document.activeElement as HTMLElement;
    setRows(next);
    setLifted(rows[i].commit.id);
  };

  // The rows are already in their new order: each one that moved slides there from where it was.
  const list = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());
  const pressed = useRef<HTMLElement | null>(null);
  const [lifted, setLifted] = useState<string | null>(null);
  const order = rows?.map((r) => r.commit.id).join();
  useLayoutEffect(() => {
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const el of list.current?.querySelectorAll<HTMLElement>("[data-id]") ?? []) {
      const id = el.dataset.id!;
      const before = tops.current.get(id);
      tops.current.set(id, el.offsetTop);
      if (still || before === undefined || before === el.offsetTop) continue;
      el.animate([{ transform: `translateY(${before - el.offsetTop}px)` }, { transform: "none" }], { duration: SLIDE_MS, easing: "cubic-bezier(.2, .8, .2, 1)" });
    }
    // Moving the row in the page drops the focus from its button; at either end, only the other one is left.
    const button = pressed.current?.matches(":disabled") ? pressed.current.parentElement?.querySelector<HTMLElement>("button:not(:disabled)") : pressed.current;
    button?.focus({ preventScroll: true });
    pressed.current = null;
    const timer = setTimeout(() => setLifted(null), SLIDE_MS);
    return () => clearTimeout(timer);
  }, [order]);

  const changed = rows?.some((r, i) => r.action !== "pick" || r.commit.id !== original[i]) ?? false;

  const firstKept = rows?.find((r) => r.action !== "drop");
  const invalid =
    !rows ||
    rows.every((r) => r.action === "drop") ||
    (firstKept && (firstKept.action === "squash" || firstKept.action === "fixup")) ||
    rows.some((r) => r.action === "reword" && !r.message.trim());

  const start = async () => {
    if (!rows || invalid) return;
    setRunning(true);
    try {
      const submodules = await api.interactiveRebase(
        repo,
        base,
        rows.map((r) => ({ sha: r.commit.id, action: r.action, message: r.action === "reword" ? r.message : null })),
      );
      onDone(true, t("panels.rebaseDone"), submodules);
    } catch (e) {
      onDone(false, String(e));
    }
  };

  return (
    <Modal
      title={t("panels.rebaseTitle")}
      subtitle={tx("panels.rebaseSubtitle", { base: <span className="mono">{baseLabel}</span> })}
      onClose={() => !running && onClose()}
      width={640}
    >
      <div className="modal-body">
        {error && <pre className="error-block">{error}</pre>}
        {!rows && !error && <SkeletonLines widths={["100%", "100%", "100%"]} />}
        {rows && (
          <div className="rebase-list" ref={list}>
            {rows.map((r, i) => (
              <div key={r.commit.id} data-id={r.commit.id} className={`rebase-row act-${r.action}${r.commit.id === lifted ? " lifted" : ""}`}>
                <div className="rebase-move">
                  <IconButton icon="chevron-up" label={t("panels.moveUp")} size={22} iconSize={12} style={{ height: 18 }} disabled={i === 0 || running} onClick={() => move(i, -1)} />
                  <IconButton icon="chevron-down" label={t("panels.moveDown")} size={22} iconSize={12} style={{ height: 18 }} disabled={i === rows.length - 1 || running} onClick={() => move(i, 1)} />
                </div>
                <span className="mono muted">{r.commit.shortId}</span>
                {r.action === "reword" ? (
                  <input value={r.message} onChange={(e) => update(i, { message: e.target.value })} aria-label={t("panels.rebaseMessage")} autoFocus disabled={running} />
                ) : (
                  <span className="rebase-summary" title={r.commit.summary}>{r.commit.summary}</span>
                )}
                <span className="select">
                  <select
                    value={r.action}
                    onChange={(e) => update(i, { action: e.target.value as RebaseAction })}
                    disabled={running}
                    aria-label={t("panels.rebaseAction", { sha: r.commit.shortId })}
                    title={t(ACTIONS.find((a) => a.value === r.action)!.title)}
                  >
                    {ACTIONS.map((a) => (
                      <option key={a.value} value={a.value} disabled={i === 0 && (a.value === "squash" || a.value === "fixup")}>
                        {t(a.label)}
                      </option>
                    ))}
                  </select>
                  <Icon name="chevron-down" size={12} />
                </span>
              </div>
            ))}
          </div>
        )}
        {rows && firstKept && (firstKept.action === "squash" || firstKept.action === "fixup") && (
          <div className="notice bad" role="alert">
            <Icon name="triangle-alert" size={14} />
            <span>{t("panels.rebaseInvalid")}</span>
          </div>
        )}
        <div className="notice">
          <Icon name="triangle-alert" size={14} />
          <span>{t("panels.rebaseWarning")}</span>
        </div>
      </div>
      <div className="modal-actions">
        <Button onClick={onClose} disabled={running}>{t("panels.cancel")}</Button>
        <Button variant="primary" onClick={start} disabled={!!invalid || !changed} loading={running}>
          {running ? t("panels.rebaseRunning") : t("panels.rebaseStart")}
        </Button>
      </div>
    </Modal>
  );
}
