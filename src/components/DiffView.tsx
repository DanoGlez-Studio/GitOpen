import { useEffect, useRef, useState } from "react";
import { api, ConflictSide, DiffSource, FileDiff, FileSides, FileVersions, HunkAction, ImageSides, LinePick, RepoState } from "../api";
import { conflictChoices, goneText, sideNames } from "../conflict";
import { isComposing } from "../commands/keys";
import { number, t } from "../i18n";
import { mayBeImage } from "../image";
import { NONE, Picked, toPicks } from "../diff/picks";
import { SubmoduleDiffView } from "./SubmoduleDiffView";
import { Icon } from "./icons";
import { DiffBody, DiffNav } from "./DiffBody";
import { ImageDiff } from "./ImageDiff";
import { LfsNote, lfsMissing } from "./Lfs";
import { below, Button, EmptyState, ErrorState, IconButton, Segmented, SkeletonLines, useStored, useUI } from "./ui";

export interface DiffTarget extends FileVersions {
  /** What to call the commit, instead of its SHA. */
  label?: string;
}

/** Between commits: there is nothing to stage or discard. */
export const inHistory = (source: DiffSource) => source === "commit" || source === "compare";

interface Props {
  repo: string;
  target: DiffTarget;
  /** The operation in progress: it decides what the sides of a conflict are called. */
  state: RepoState;
  /** Changes whenever the repository may have changed, to reload the diff. */
  version: number;
  onClose: () => void;
  /** `lines` is how many single lines are chosen, or null for a whole hunk. */
  onApply: (picks: LinePick[], action: HunkAction, lines: number | null) => void;
  /** For a conflict: take a whole side, or "stage" it as it is. */
  onFileAction?: (action: "stage" | ConflictSide) => void;
  /** Open the file's history or blame. */
  onFileView?: (tab: "history" | "blame") => void;
  onReveal?: () => void;
  /** Open the submodule in its own tab; left out when the target isn't one that can be opened. */
  onOpenSubmodule?: () => void;
}

export function DiffView({ repo, target, state, version, onClose, onApply, onFileAction, onFileView, onReveal, onOpenSubmodule }: Props) {
  const ui = useUI();
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [sides, setSides] = useState<{ of: FileDiff; value: FileSides } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [split, setSplit] = useStored<boolean>("gitopen.diffSplit", false);
  const [wrap, setWrap] = useStored<boolean>("gitopen.diffWrap", true);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const { source, file, commit, base } = target;
  const key = [source, file, commit, base].join("\n");
  const [image, setImage] = useState<{ of: string; sides: ImageSides | null; error: string | null } | null>(null);
  const [svgText, setSvgText] = useStored<boolean>("gitopen.svgText", false);
  const nav = useRef<DiffNav>(null);
  // Lines are chosen on these very hunks: if they change, the choice is gone.
  const hunksNow = `${target.source}\n${target.file}\n${diff?.hunks.map((h) => h.fingerprint).join() ?? ""}`;
  const [choice, setChoice] = useState<{ of: string; lines: Picked }>({ of: "", lines: NONE });
  const picked = choice.of === hunksNow ? choice.lines : NONE;
  const setPicked = (lines: Picked) => setChoice({ of: hunksNow, lines });

  useEffect(() => {
    let live = true;
    const versions = { source, file, commit, base };
    api.fileDiff(repo, versions, { ignoreWhitespace }).then(
      (d) => {
        if (!live) return;
        setDiff(d);
        setError(null);
        // The whole file is for the colours and the lines around; without it the diff is still good.
        if (d.hunks.length && !d.conflict) api.fileSides(repo, versions).then((value) => live && setSides({ of: d, value }), () => {});
        if (mayBeImage(d)) {
          api.fileImage(repo, versions).then(
            (sides) => live && setImage({ of: key, sides: sides.old?.mime || sides.new?.mime ? sides : null, error: null }),
            (e) => live && setImage({ of: key, sides: null, error: String(e) }),
          );
        }
      },
      (e) => {
        if (!live) return;
        setDiff(null);
        setError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [repo, source, file, commit, base, key, version, ignoreWhitespace]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A dialog or a menu on top takes its own Escape.
      if (isComposing(e)) return;
      if (e.key === "Escape" && picked.size) setChoice({ of: "", lines: NONE });
      else if (e.key === "Escape") onClose();
      if (e.key === "F7") {
        e.preventDefault();
        nav.current?.go(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, picked]);

  const slash = target.file.lastIndexOf("/");
  const editable = !inHistory(target.source) && !diff?.conflict;
  const submodule = diff?.submodule ?? null;
  // An SVG is both an image and text; the rest of images have no lines to show.
  const pictured = image?.of === key && !!diff && mayBeImage(diff) && (image.sides || image.error) ? image : null;
  const alsoText = !!diff && diff.hunks.length > 0 && [pictured?.sides?.old, pictured?.sides?.new].some((side) => side?.mime === "image/svg+xml");
  const shown = pictured && !(alsoText && svgText) ? pictured : null;
  const waiting = !!diff && mayBeImage(diff) && image?.of !== key;
  const text = !!diff && diff.hunks.length > 0 && !shown && !waiting;
  const names = sideNames(state);

  const message = (title: string, text: string) => <EmptyState title={title}>{text}</EmptyState>;

  return (
    <div className="diff-view">
      <div className="diff-head with-actions">
        <IconButton icon="arrow-left" label={t("diff.backToHistory")} onClick={onClose} />
        {diff?.conflict ? (
          <span className="diff-source src-conflict">{t("diff.conflicted")}</span>
        ) : (
          <span className={`diff-source src-${target.source}`}>
            {target.label ?? (target.source === "compare" ? `${base?.slice(0, 7)} → ${commit?.slice(0, 7)}` : target.source === "commit" ? target.commit?.slice(0, 7) : target.source === "staged" ? t("diff.staged") : t("diff.unstaged"))}
          </span>
        )}
        <span className="diff-path selectable" title={target.file}>
          <span className="muted">{slash > 0 ? target.file.slice(0, slash + 1) : ""}</span>
          <strong>{target.file.slice(slash + 1)}</strong>
          {diff?.oldPath && <span className="muted"> {t("diff.renamedFrom", { path: diff.oldPath })}</span>}
        </span>
        {diff && !submodule && !diff.conflict && !shown && !(diff.lfs && diff.hunks.length === 0) && (
          <>
            <span className="add">+{number(diff.additions)}</span>
            <span className="del">−{number(diff.deletions)}</span>
          </>
        )}
        <span className="spacer" />
        {alsoText && (
          <Segmented
            label={t("inspect.svgMode")}
            value={svgText ? "text" : "image"}
            options={[["image", t("inspect.asImage")], ["text", t("inspect.asText")]]}
            onChange={(v) => setSvgText(v === "text")}
          />
        )}
        {text && (
          <span className="diff-tools">
            <IconButton icon="chevron-up" label={t("diff.previousChange")} onClick={() => nav.current?.go(-1)} />
            <IconButton icon="chevron-down" label={t("diff.nextChange")} onClick={() => nav.current?.go(1)} />
            {!diff.conflict && <IconButton icon="columns" label={split ? t("diff.oneColumn") : t("diff.sideBySide")} aria-pressed={split} onClick={() => setSplit(!split)} />}
            <IconButton
              icon="sliders"
              label={t("diff.options")}
              onClick={(e) =>
                ui.menu(below(e.currentTarget, "right"), [
                  { label: t("diff.wrapLines"), checked: wrap || split, disabled: split, onClick: () => setWrap(!wrap) },
                  { label: t("diff.ignoreWhitespace"), checked: ignoreWhitespace, disabled: diff.conflict, onClick: () => setIgnoreWhitespace(!ignoreWhitespace) },
                ])
              }
            />
          </span>
        )}
        {onFileView && (
          <span className="diff-links">
            <button className="link quiet" onClick={() => onFileView("history")}>{t("diff.history")}</button>
            {!submodule && <button className="link quiet" onClick={() => onFileView("blame")}>{t("diff.blame")}</button>}
            {onReveal && <button className="link quiet" onClick={onReveal}>{t("diff.reveal")}</button>}
          </span>
        )}
        {diff?.conflict && onFileAction && (
          <Button small onClick={() => onFileAction("stage")} title={t("diff.markResolvedHint")}>{t("diff.markResolved")}</Button>
        )}
      </div>

      {diff?.lfs && <LfsNote versions={diff.lfs} names={diff.conflict ? { old: names.ours, new: names.theirs } : { old: t("inspect.before"), new: t("inspect.after") }} />}
      {diff?.filtered && text && editable && (
        <div className="diff-note">
          <Icon name="info" size={14} />
          <span>{t("diff.filtered")}</span>
        </div>
      )}
      {ignoreWhitespace && !diff?.filtered && text && editable && (
        <div className="diff-note">
          <Icon name="info" size={14} />
          <span>{t("diff.whitespaceHidden")}</span>
          <button className="link" onClick={() => setIgnoreWhitespace(false)}>{t("diff.showWhitespace")}</button>
        </div>
      )}
      <div className={text ? "diff-top" : "diff-body"}>
        {error && <ErrorState title={t("diff.loadError")} message={error} />}
        {((!diff && !error) || waiting) && <SkeletonLines widths={["45%", "70%", "60%", "85%", "40%", "65%"]} />}
        {diff?.conflict && onFileAction && (
          <div className="conflict-bar">
            <Icon name="triangle-alert" />
            {diff.gone ? (
              <p>{goneText(state, diff.gone)}</p>
            ) : (
              <>
                <p>{t("diff.conflictHint")}</p>
                {diff.hunks.length > 0 && (
                  <>
                    <span className="legend">{names.ours}</span>
                    <span className="legend theirs">{names.theirs}</span>
                  </>
                )}
              </>
            )}
            {conflictChoices(state, diff.gone).map((c) => (
              <Button key={c.side} small onClick={() => onFileAction(c.side)} title={c.title}>{c.label}</Button>
            ))}
          </div>
        )}
        {shown?.error && <ErrorState title={t("inspect.imageError")} message={shown.error} />}
        {shown?.sides && <ImageDiff key={key} images={shown.sides} />}
        {diff?.binary && !shown && !waiting && message(t("diff.binary"), t("diff.binaryHint"))}
        {diff?.tooLarge && !shown && !waiting && message(t("diff.tooLarge"), t("diff.tooLargeHint", { n: diff.additions + diff.deletions }))}
        {diff?.lfs && !diff.conflict && !diff.binary && !diff.tooLarge && diff.hunks.length === 0 && !shown && !waiting && (lfsMissing(diff.lfs) ? message(t("lfs.notDownloaded"), t("lfs.notDownloadedHint")) : message(t("lfs.noPreview"), t("lfs.noPreviewHint")))}
        {submodule && <SubmoduleDiffView diff={submodule} onOpen={onOpenSubmodule} />}
        {diff && !shown && !waiting && !submodule && !diff.gone && !diff.lfs && !diff.binary && !diff.tooLarge && diff.hunks.length === 0 && (ignoreWhitespace ? (
          <EmptyState title={t("diff.onlyWhitespace")} action={<Button onClick={() => setIgnoreWhitespace(false)}>{t("diff.showWhitespace")}</Button>} />
        ) : (
          message(t("diff.noContentChange"), t("diff.noContentChangeHint"))
        ))}
      </div>
      {text && (
        <DiffBody
          diff={diff}
          sides={sides?.of === diff ? sides.value : null}
          split={split}
          wrap={wrap}
          nav={nav}
          picked={picked}
          onPick={editable && !ignoreWhitespace && !diff.filtered ? setPicked : undefined}
          actions={(i) => {
            if (!editable || ignoreWhitespace || diff.filtered) return null;
            // With lines chosen, the buttons of their hunks act on all of them.
            const some = [...picked].some((k) => k.startsWith(`${i}:`));
            const n = picked.size;
            const apply = (action: HunkAction) => () => onApply(some ? toPicks(picked, diff.hunks) : [{ hunk: i, fingerprint: diff.hunks[i].fingerprint }], action, some ? n : null);
            return target.source === "unstaged" ? (
              <>
                <Button small onClick={apply("discard")} title={t("diff.discardHint")}>{some ? t("diff.discardLines", { n }) : t("diff.discardHunk")}</Button>
                <Button small variant={some ? "primary" : undefined} onClick={apply("stage")}>{some ? t("diff.stageLines", { n }) : t("diff.stageHunk")}</Button>
              </>
            ) : (
              <Button small variant={some ? "primary" : undefined} onClick={apply("unstage")}>{some ? t("diff.unstageLines", { n }) : t("diff.unstageHunk")}</Button>
            );
          }}
        />
      )}
    </div>
  );
}
