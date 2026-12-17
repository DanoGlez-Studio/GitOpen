import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { EditorState, Extension, Range } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, keymap, lineNumbers, ViewPlugin, WidgetType } from "@codemirror/view";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ConflictFile, ConflictSide, RepoState } from "../api";
import { conflictChoices, sideNames } from "../conflict";
import { accept, asText, Choice, choose, finalText, marksLeft, nextUnsettled, ownLine, Region, regionsField, startingText, unsettled, Versions } from "../conflict/regions";
import { CommandError } from "../errors";
import { isComposing } from "../commands/keys";
import { t } from "../i18n";
import { Icon } from "./icons";
import { below, Button, EmptyState, IconButton, SkeletonLines, useUI } from "./ui";

interface Props {
  repo: string;
  file: string;
  state: RepoState;
  onClose: () => void;
  /** The file can't be edited here: only whole versions can be chosen. */
  onWholeFile: () => void;
  /** Settle the whole file at once: with one side, or ("stage") as it is on disk. */
  onFileAction: (action: "stage" | ConflictSide) => void;
  onSaved: () => void;
}

/** What was resolved and not saved, so that looking at something else doesn't lose it. */
const drafts = new Map<string, { disk: string; mode: "merge" | "manual"; state: EditorState }>();

class EmptyConflict extends WidgetType {
  constructor(readonly index: number) {
    super();
  }
  eq(other: EmptyConflict) {
    return other.index === this.index;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = "cf-empty";
    el.textContent = t("conflict.empty", { i: this.index + 1 });
    return el;
  }
}

function decorate(view: EditorView): DecorationSet {
  const marks: Range<Decoration>[] = [];
  view.state.field(regionsField).forEach((r, i) => {
    if (r.from === r.to) {
      if (r.settled === null) marks.push(Decoration.widget({ widget: new EmptyConflict(i), side: -1 }).range(r.from));
      return;
    }
    for (let pos = r.from; pos < r.to; ) {
      const line = view.state.doc.lineAt(pos);
      marks.push(Decoration.line({ class: `cf-line cf-${r.settled ?? "open"}` }).range(line.from));
      pos = line.to + 1;
    }
  });
  return Decoration.set(marks, true);
}

const regionMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorate(view);
    }
    update(u: { view: EditorView }) {
      this.decorations = decorate(u.view);
    }
  },
  { decorations: (p) => p.decorations },
);

export default function ConflictEditor({ repo, file, state, onClose, onWholeFile, onFileAction, onSaved }: Props) {
  const ui = useUI();
  const key = `${repo}\n${file}`;
  const [loaded, setLoaded] = useState<ConflictFile | null>(null);
  /** "merge" starts from git's versions; "manual", from what the user already had. */
  const [mode, setMode] = useState<"ask" | "merge" | "manual">("merge");
  const [regions, setRegions] = useState<Region[]>([]);
  const [marks, setMarks] = useState(0);
  const [current, setCurrent] = useState(0);
  const [showBase, setShowBase] = useState(false);
  const [saving, setSaving] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const start = useMemo(() => (loaded ? startingText(loaded.segments) : null), [loaded]);
  const versions: Versions[] = start?.versions ?? [];

  const read = useCallback(
    (fresh: boolean) => {
      if (fresh) drafts.delete(key);
      setLoaded(null);
      api.conflictLoad(repo, file).then(
        (c) => {
          const draft = drafts.get(key);
          if (draft && draft.disk !== c.disk) drafts.delete(key);
          setMode(draft?.disk === c.disk ? draft.mode : c.edited ? "ask" : "merge");
          setCurrent(0);
          setLoaded(c);
        },
        () => onWholeFile(),
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  useEffect(() => read(false), [read]);

  useEffect(() => {
    if (!loaded || !start || mode === "ask" || !host.current) return;
    const manual = mode === "manual";
    const watch = EditorView.updateListener.of((u) => {
      const now = u.state.field(regionsField);
      setRegions(now);
      if (manual && u.docChanged) setMarks(marksLeft(u.state.doc.toString()));
      if (u.selectionSet || u.docChanged) {
        const at = u.state.selection.main.head;
        const i = now.findIndex((r) => at >= r.from && at <= r.to);
        if (i >= 0) setCurrent(i);
      }
      if (u.docChanged || u.transactions.some((tr) => tr.effects.length)) drafts.set(key, { disk: loaded.disk, mode, state: u.state });
    });
    const extensions: Extension[] = [
      lineNumbers(),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      regionsField.init(() => (manual ? [] : start.regions)),
      ownLine,
      regionMarks,
      EditorView.lineWrapping,
      EditorState.tabSize.of(4),
      EditorView.contentAttributes.of({ "aria-label": t("conflict.result"), spellcheck: "false" }),
      watch,
    ];
    const text = manual ? (loaded.diskText ?? "") : start.text;
    // A draft keeps its history too; the listener has to be this one.
    const draft = drafts.get(key);
    const editor = new EditorView({
      parent: host.current,
      state: draft ? EditorState.create({ doc: draft.state.doc, extensions: [...extensions.slice(0, 3), regionsField.init(() => draft.state.field(regionsField)), ...extensions.slice(4)] }) : EditorState.create({ doc: text, extensions }),
    });
    view.current = editor;
    const now = editor.state.field(regionsField);
    setRegions(now);
    setMarks(manual ? marksLeft(editor.state.doc.toString()) : 0);
    const first = nextUnsettled(now, -1, 1);
    if (first !== null) reveal(first);
    return () => {
      editor.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, mode]);

  const reveal = (i: number) => {
    const editor = view.current;
    const region = editor?.state.field(regionsField)[i];
    if (!editor || !region) return;
    setCurrent(i);
    editor.dispatch({ selection: { anchor: region.from }, effects: EditorView.scrollIntoView(region.from, { y: "center" }) });
  };

  const pick = (choice: Choice) => {
    const editor = view.current!;
    editor.dispatch(choose(editor.state, current, versions[current], choice));
    const next = nextUnsettled(editor.state.field(regionsField), current, 1);
    if (next !== null) reveal(next);
  };

  const go = (step: 1 | -1) => {
    const next = nextUnsettled(regions, current, step);
    if (next !== null) reveal(next);
  };

  const left = mode === "manual" ? marks : unsettled(regions);
  const canSave = !!loaded && mode !== "ask" && left === 0 && !saving;

  const save = async () => {
    if (!loaded || !view.current) return;
    setSaving(true);
    const end = mode === "manual" ? (loaded.diskText ?? "").endsWith("\n") : loaded.finalNewline;
    try {
      await api.conflictSave(repo, file, finalText(view.current.state.doc.toString(), end), loaded.disk);
      drafts.delete(key);
      ui.toast(t("conflict.saved", { name: file.split("/").pop()! }), "success");
      onSaved();
    } catch (e) {
      const changed = e instanceof CommandError && e.code === "conflictChangedOnDisk";
      ui.toast(t("conflict.notSaved"), "error", {
        detail: changed ? undefined : String(e),
        text: changed ? String(e) : undefined,
        actions: changed ? [{ label: t("conflict.readAgain"), onClick: () => read(true) }] : undefined,
      });
    } finally {
      setSaving(false);
    }
  };

  const close = useCallback(() => {
    if (drafts.has(key)) ui.toast(t("conflict.draftKept"));
    onClose();
  }, [key, onClose, ui]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isComposing(e)) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  const slash = file.lastIndexOf("/");
  const names = sideNames(state);
  const sides = [
    { side: "ours" as const, name: names.ours, both: "oursTheirs" as const },
    { side: "theirs" as const, name: names.theirs, both: "theirsOurs" as const },
  ];
  const shown = versions[current];

  return (
    <div className="diff-view">
      <div className="diff-head with-actions">
        <IconButton icon="arrow-left" label={t("conflict.back")} onClick={close} />
        <span className="diff-source src-conflict">{t("conflict.title")}</span>
        <span className="diff-path selectable" title={file}>
          <span className="muted">{slash > 0 ? file.slice(0, slash + 1) : ""}</span>
          <strong>{file.slice(slash + 1)}</strong>
        </span>
        <span className="spacer" />
        {mode === "merge" && regions.length > 0 && (
          <span className="diff-tools">
            <span className="cf-count" role="status">{t("conflict.progress", { done: regions.length - left, n: regions.length })}</span>
            <IconButton icon="chevron-up" label={t("conflict.previous")} disabled={left === 0} onClick={() => go(-1)} />
            <IconButton icon="chevron-down" label={t("conflict.next")} disabled={left === 0} onClick={() => go(1)} />
            <IconButton icon="columns" label={t("conflict.showBase")} aria-pressed={showBase} onClick={() => setShowBase(!showBase)} />
          </span>
        )}
        {mode === "manual" && marks > 0 && <span className="cf-count" role="status">{t("conflict.marksLeft", { n: marks })}</span>}
        <IconButton
          icon="more-horizontal"
          label={t("conflict.wholeFile")}
          onClick={(e) =>
            ui.menu(below(e.currentTarget, "right"), [
              { heading: t("conflict.wholeFile") },
              ...conflictChoices(state, null).map((c) => ({ label: c.label, onClick: () => onFileAction(c.side) })),
              { label: t("diff.markResolved"), hint: t("diff.markResolvedHint"), onClick: () => onFileAction("stage") },
            ])
          }
        />
        <Button small variant="primary" disabled={!canSave} loading={saving} onClick={save} title={left > 0 ? t("conflict.pending") : undefined}>{t("conflict.save")}</Button>
      </div>

      {!loaded ? (
        <SkeletonLines widths={["45%", "70%", "60%", "85%", "40%", "65%"]} />
      ) : mode === "ask" ? (
        <EmptyState
          title={t("conflict.editedTitle")}
          action={
            <span className="cf-ask">
              {loaded.diskText !== null && <Button variant="primary" onClick={() => setMode("manual")}>{t("conflict.goOn")}</Button>}
              <Button onClick={() => setMode("merge")}>{t("conflict.startOver")}</Button>
            </span>
          }
        >
          {loaded.diskText !== null ? t("conflict.editedText") : t("conflict.editedGone")}
        </EmptyState>
      ) : (
        <div className="cf">
          {mode === "merge" && shown && (
            <div className="cf-sides">
              {sides.map(({ side, name, both }, i) => (
                <section key={side} className={`cf-side ${side}`} style={{ order: i * 2 }} aria-label={name}>
                  <header>
                    <span className={side === "ours" ? "legend" : "legend theirs"}>{name}</span>
                    <span className="spacer" />
                    {i === 0 && <span className="muted small">{t("conflict.number", { i: current + 1, count: regions.length })}</span>}
                  </header>
                  <pre className="selectable">{asText(shown[side]) || <em>{t("conflict.nothingHere")}</em>}</pre>
                  <footer>
                    <Button small className={side} onClick={() => pick(side)}>{t("conflict.useThis")}</Button>
                    <Button small onClick={() => pick(both)}>{t("conflict.useBoth")}</Button>
                  </footer>
                </section>
              ))}
              {showBase && (
                <section className="cf-side" style={{ order: 1 }} aria-label={t("conflict.base")}>
                  <header><span>{t("conflict.base")}</span></header>
                  <pre className="selectable">{asText(shown.base) || <em>{t("conflict.nothingHere")}</em>}</pre>
                </section>
              )}
            </div>
          )}
          {mode === "merge" && regions.length === 0 && <div className="diff-note info"><Icon name="info" size={14} /><span>{t("conflict.noConflicts")}</span></div>}
          <div className="cf-result-head">
            <strong>{t("conflict.result")}</strong>
            <span className="muted small">{t("conflict.resultHint")}</span>
            <span className="spacer" />
            {regions[current] && regions[current].settled === null && (
              <button className="link" onClick={() => { const v = view.current!; v.dispatch(accept(v.state, current)); go(1); }}>{t("conflict.leaveEmpty")}</button>
            )}
          </div>
          <div className="cf-editor" ref={host} />
        </div>
      )}
    </div>
  );
}
