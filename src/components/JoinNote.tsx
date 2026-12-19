// What a merge, a rebase or moving a branch would do, under its entry in a menu or a
// dialog. It is read when it is shown, and an answer for something else is dropped.

import { ReactNode, useEffect, useState } from "react";
import { api, JoinPreview, MovePreview } from "../api";
import { refName } from "../compare";
import { t } from "../i18n";

/** Not for each entry the pointer goes over on its way. */
const WAIT_MS = 120;

function useAnswer<T>(key: string, ask: () => Promise<T>): T | null | "waiting" {
  const [answer, setAnswer] = useState<{ key: string; value: T | null } | null>(null);
  useEffect(() => {
    let wanted = true;
    const timer = setTimeout(() => ask().then((value) => wanted && setAnswer({ key, value }), () => wanted && setAnswer({ key, value: null })), WAIT_MS);
    return () => {
      wanted = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return answer?.key === key ? answer.value : "waiting";
}

/** Short sentences in a row. */
export function Parts({ children }: { children: ReactNode[] }) {
  return <span className="parts">{children.filter(Boolean).map((part, i) => <span key={i}>{part}</span>)}</span>;
}

const Bad = ({ children, title }: { children: ReactNode; title?: string }) => <span className="bad-text" title={title}>{children}</span>;

function JoinText({ p, rebase }: { p: JoinPreview; rebase: { branch: string; onto: string } | null }) {
  const files = p.files.length > 0 && <Bad title={p.files.join("\n")}>{t("drag.conflictsIn", { n: p.files.length })}</Bad>;
  const count = rebase ? t("drag.reapplies", { n: p.commits }) : t("drag.brings", { n: p.commits });
  switch (p.outcome) {
    case "nothing":
      return <>{t("drag.upToDate")}</>;
    case "forward":
      return rebase ? <>{t("drag.forward", rebase)}</> : <Parts>{[count, t("drag.noConflicts")]}</Parts>;
    case "clean":
      return <Parts>{[count, t("drag.noConflicts")]}</Parts>;
    case "conflicts":
      return (
        <Parts>
          {[count, files || <Bad>{t("drag.conflictsIn", { n: 0 })}</Bad>, p.stop && <Bad title={p.stop.commit.summary}>{t("drag.stopsAt", { step: p.stop.step, summary: p.stop.commit.summary })}</Bad>]}
        </Parts>
      );
    case "unrelated":
      return <Bad>{t("drag.unrelated")}</Bad>;
    default:
      return <Parts>{[count, t("drag.unknown")]}</Parts>;
  }
}

/** Merge `from` into `into`, both full refs or commits. */
export function MergeNote({ path, from, into }: { path: string; from: string; into: string }) {
  const p = useAnswer(`${from} ${into}`, () => api.mergePreview(path, from, into));
  if (p === "waiting") return <span className="muted">{t("drag.looking")}</span>;
  return p && <JoinText p={p} rebase={null} />;
}

/** Rebase the local branch `branch` onto `onto`, a full ref. */
export function RebaseNote({ path, branch, onto }: { path: string; branch: string; onto: string }) {
  const p = useAnswer(`${branch} ${onto}`, () => api.rebasePreview(path, `refs/heads/${branch}`, onto));
  if (p === "waiting") return <span className="muted">{t("drag.looking")}</span>;
  return p && <JoinText p={p} rebase={{ branch, onto: refName(onto) }} />;
}

export function MoveNote({ path, branch, to }: { path: string; branch: string; to: string }) {
  const p: MovePreview | null | "waiting" = useAnswer(`${branch} ${to}`, () => api.movePreview(path, branch, to));
  if (p === "waiting") return <span className="muted">{t("drag.looking")}</span>;
  return p && <Parts>{[p.gained > 0 && t("drag.gains", { n: p.gained }), p.leftOut > 0 && <Bad>{t("drag.leaves", { n: p.leftOut })}</Bad>]}</Parts>;
}
