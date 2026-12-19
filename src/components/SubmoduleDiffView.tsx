import { CommitBrief, relativeTime, SubmoduleDiff, UNKNOWN } from "../api";
import { t, tx } from "../i18n";
import { Button, Pill } from "./ui";

function Commits({ title, list }: { title: string; list: CommitBrief[] }) {
  if (list.length === 0) return null;
  return (
    <section>
      <h4 className="sub-diff-title">{title}</h4>
      <ul className="sub-commits">
        {list.map((c) => (
          <li key={c.id} title={c.summary}>
            <code className="mono selectable">{c.shortId}</code>
            <span className="sub-commit-summary selectable">{c.summary}</span>
            <span className="muted small">{c.author || UNKNOWN} · {relativeTime(c.time)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function summary({ from, to, added, removed, known }: SubmoduleDiff): { text: string; warn?: boolean } | null {
  if (!from || !to || from === to) return null;
  if (!known) return { text: t("diff.submoduleUnknown") };
  if (removed.length === 0) return { text: t("diff.submoduleForward", { n: added.length }) };
  // Going back is usually a slip: the folder was left at an older version.
  if (added.length === 0) return { text: t("diff.submoduleBack", { n: removed.length }), warn: true };
  return { text: t(removed.length === 1 ? "diff.submoduleDivergedOne" : "diff.submoduleDiverged", { n: added.length, out: removed.length }), warn: true };
}

/** What changed in a submodule: the commit it points to, rather than lines of text. */
export function SubmoduleDiffView({ diff, onOpen }: { diff: SubmoduleDiff; onOpen?: () => void }) {
  const from = diff.from?.slice(0, 7);
  const to = diff.to?.slice(0, 7);
  const direction = summary(diff);
  return (
    <div className="sub-diff">
      <div className="sub-diff-head">
        <Pill tone="accent">{diff.foreign ? t("diff.otherRepository") : t("diff.submodule")}</Pill>
        <span className="mono selectable">
          {diff.foreign ? to ? t("diff.submoduleAt", { commit: to }) : t("diff.submoduleAtNone")
            : !from ? t("diff.submoduleAdded", { commit: to ?? "" })
            : !to ? t("diff.submoduleRemoved", { commit: from })
            : from === to ? t("diff.submoduleSame", { commit: from })
            : <>{from} → {to}</>}
        </span>
        <span className="spacer" />
        {onOpen && <Button small onClick={onOpen}>{t("diff.openInTab")}</Button>}
      </div>
      {direction && <p className={direction.warn ? "warn-text" : undefined}>{direction.text}</p>}
      {diff.foreign && (
        <p className="muted">
          {tx("diff.submoduleForeign", { file: <code>.gitmodules</code> })}
        </p>
      )}
      {diff.dirty && <p className="warn-text">{t("diff.submoduleDirty")}</p>}
      <Commits title={t("diff.commitsIn")} list={diff.added} />
      <Commits title={t("diff.commitsOut")} list={diff.removed} />
    </div>
  );
}
