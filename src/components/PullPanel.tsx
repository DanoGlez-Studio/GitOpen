import { useEffect, useState } from "react";
import { api, CheckState, fullDate, PullDetail, relativeTime, Verdict } from "../api";
import type { RemotePage } from "../forge";
import { Key, t } from "../i18n";
import { webLink } from "../markdown";
import { pullRef } from "../pulls";
import { PanelSkeleton } from "./CommitPanel";
import { Icon, IconName } from "./icons";
import { Markdown, WebLink } from "./Markdown";
import { Button, ErrorState, Pill } from "./ui";

const REVIEW: Record<Verdict, { text: Key; tone?: "ok" | "bad" }> = {
  approved: { text: "pulls.reviewApproved", tone: "ok" },
  changes: { text: "pulls.reviewChanges", tone: "bad" },
  commented: { text: "pulls.reviewCommented" },
  requested: { text: "pulls.reviewRequested" },
};

const CHECK: Record<CheckState, { icon: IconName; text: Key }> = {
  failing: { icon: "x", text: "pulls.checkFailing" },
  pending: { icon: "more-horizontal", text: "pulls.checkPending" },
  passing: { icon: "check", text: "pulls.checkPassing" },
  skipped: { icon: "minus", text: "pulls.checkSkipped" },
};
const WORST = Object.keys(CHECK);
const ALL_CHECKS: Record<CheckState, Key> = { failing: "pulls.checksFailing", pending: "pulls.checksPending", passing: "pulls.checksPassing", skipped: "pulls.checkSkipped" };

/** How many times to ask again for what isn't known yet. */
const RECHECKS = 3;

interface Props {
  home: RemotePage;
  /** Use it as the `key` too: each one starts from nothing. */
  number: number;
  /** Read it again when this changes. */
  version: number;
  busy: boolean;
  /** Its branch is the current one. */
  current: boolean;
  onCheckout: (p: PullDetail) => void;
  onMerge: (p: PullDetail) => void;
  onOpen: (url: string) => void;
}

export function PullPanel({ home, number, version, busy, current, onCheckout, onMerge, onOpen }: Props) {
  const [p, setDetail] = useState<PullDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const { service, host, repo } = home;

  useEffect(() => {
    let live = true;
    api.pullRequest({ service, host, repo }, number).then(
      (d) => live && (setDetail(d), setError(null)),
      (e) => live && setError(String(e)),
    );
    return () => {
      live = false;
    };
  }, [service, host, repo, number, version, tries]);

  // The service works the conflicts out when somebody asks, and takes a few seconds.
  const waiting = p?.state === "open" && p.conflicts === null && !error;
  useEffect(() => {
    if (!waiting || tries >= RECHECKS) return;
    const timer = setTimeout(() => setTries(tries + 1), 4000);
    return () => clearTimeout(timer);
  }, [waiting, tries]);

  // What was read before is still worth seeing, for example without network.
  if (!p && error) return <aside className="panel"><ErrorState title={t("pulls.readError")} message={error} onRetry={() => (setError(null), setTries(tries + 1))} /></aside>;
  if (!p) return <aside className="panel"><PanelSkeleton /></aside>;

  const open = p.state === "open";
  const url = webLink(p.url);
  const state: Key = p.state === "merged" ? "pulls.stateMerged" : p.state === "closed" ? "pulls.stateClosed" : p.draft ? "pulls.stateDraft" : "pulls.stateOpen";
  const checks = [...p.checkList].sort((a, b) => WORST.indexOf(a.state) - WORST.indexOf(b.state));
  return (
    <aside className="panel">
      <div className="panel-in">
        <div className="panel-head">
          <div className="panel-titles">
            <div className="pull-state"><span className="mono muted">{pullRef(service, p.number)}</span><Pill tone={p.state === "open" && !p.draft ? "accent" : undefined}>{t(state)}</Pill></div>
            <div className="panel-title selectable">{p.title}</div>
            <div className="panel-buttons">
              {open && <Button small variant={current ? undefined : "primary"} icon="git-branch" disabled={busy || current} title={t(current ? "pulls.checkedOut" : "pulls.checkoutTitle")} onClick={() => onCheckout(p)}>{t("pulls.checkout")}</Button>}
              {open && p.canMerge && p.methods.length > 0 && p.headSha && (
                <Button small icon="git-merge" disabled={busy || p.draft || p.conflicts === true} title={p.draft ? t("pulls.mergeDraft") : p.conflicts ? t("pulls.mergeConflicts") : undefined} onClick={() => onMerge(p)}>{t("pulls.merge")}</Button>
              )}
              {url && <Button small icon="external-link" onClick={() => onOpen(url)}>{t("repo.openOn", { host })}</Button>}
            </div>
          </div>
        </div>
        <dl className="meta pull-meta">
          <dt>{t("pulls.author")}</dt>
          <dd className="selectable">{p.author || "–"}</dd>
          <dt>{t("pulls.branches")}</dt>
          <dd className="selectable"><code>{p.fork && p.headRepo ? `${p.headRepo.split("/")[0]}:${p.branch}` : p.branch}</code> → <code>{p.target}</code></dd>
          <dt>{t("pulls.updated")}</dt>
          <dd title={fullDate(Date.parse(p.updatedAt) / 1000)}>{relativeTime(Date.parse(p.updatedAt) / 1000)}</dd>
          {open && (
            <>
              <dt>{t("pulls.conflicts")}</dt>
              <dd className={p.conflicts ? "bad-text" : undefined}>{p.conflicts === null ? t("pulls.conflictsChecking") : p.conflicts ? t("pulls.conflictsSome", { target: p.target }) : t("pulls.conflictsNone")}</dd>
            </>
          )}
        </dl>
        {p.reviews.length > 0 && (
          <section className="pull-part">
            <h4>{t("pulls.reviews")}</h4>
            <ul className="pull-list">
              {p.reviews.map((r) => (
                <li key={r.author}><span className="side-name">{r.author}</span><span className={`small ${REVIEW[r.state].tone ? `${REVIEW[r.state].tone}-text` : "muted"}`}>{t(REVIEW[r.state].text)}</span></li>
              ))}
            </ul>
          </section>
        )}
        {(checks.length > 0 || p.checks) && (
          <section className="pull-part">
            <h4>{t("pulls.checks")} {p.checks && <span className={`small ${p.checks === "failing" ? "bad-text" : "muted"}`}>{t(ALL_CHECKS[p.checks])}</span>}</h4>
            <ul className="pull-list">
              {checks.map((c, i) => {
                const link = webLink(c.url);
                return (
                  <li key={i}>
                    <span className={`check-sign check-${c.state}`} role="img" aria-label={t(CHECK[c.state].text)} title={t(CHECK[c.state].text)}><Icon name={CHECK[c.state].icon} size={13} /></span>
                    <span className="side-name" title={c.name}>{link ? <WebLink url={link}>{c.name}</WebLink> : c.name}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        <section className="pull-part">
          <h4>{t("pulls.description")}</h4>
          {p.body.trim() ? <Markdown text={p.body} more={url} /> : <p className="muted">{t("pulls.noDescription")}</p>}
        </section>
      </div>
    </aside>
  );
}
