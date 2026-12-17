import { ReactNode } from "react";
import type { PullRequest } from "../api";
import { isTrusted, RemotePage } from "../forge";
import { HOSTS } from "../hosts";
import { Key, t } from "../i18n";
import { filterPulls, PullFilter, pullMark, PullMark, pullRef } from "../pulls";
import type { Pulls } from "../usePulls";
import { Icon, IconName } from "./icons";
import { WebLink } from "./Markdown";
import { Section } from "./Sidebar";
import { Button, CopyButton, Segmented, splitError, useStored } from "./ui";

const MARK: Record<PullMark, { icon: IconName; text: Key }> = {
  open: { icon: "git-pull-request", text: "pulls.markOpen" },
  draft: { icon: "git-pull-request-draft", text: "pulls.markDraft" },
  approved: { icon: "check", text: "pulls.markApproved" },
  failing: { icon: "x", text: "pulls.markFailing" },
};

const TOOL = {
  github: { name: "GitHub", tool: "gh", install: "https://cli.github.com", login: "gh auth login", home: "github.com" },
  gitlab: { name: "GitLab", tool: "glab", install: "https://gitlab.com/gitlab-org/cli#installation", login: "glab auth login", home: "gitlab.com" },
} as const;

export const pullTitle = (p: PullRequest, home: RemotePage) => t(MARK[pullMark(p)].text, { ref: pullRef(home.service, p.number), title: p.title });

/** The state of a pull request as a small sign, next to its branch or its title. */
export function PullSign({ pull, size }: { pull: PullRequest; size: number }) {
  const mark = pullMark(pull);
  return <span className={`pull-sign pull-${mark}`}><Icon name={MARK[mark].icon} size={size} /></span>;
}

interface Props {
  home: RemotePage | null;
  hasRemotes: boolean;
  pulls: Pulls & { refresh: (force?: boolean) => void };
  /** The sidebar's own filter. */
  match: (text: string) => boolean;
  current: number | null;
  onPick: (p: PullRequest) => void;
}

export function PullSection({ home, hasRemotes, pulls, match, current, onPick }: Props) {
  const [filter, setFilter] = useStored<PullFilter>("gitopen.pullFilter", "all");
  const [hosts, setHosts] = useStored(...HOSTS);
  const { list, error } = pulls;
  const shown = filterPulls(list?.pulls ?? [], filter).filter((p) => match(`${p.title} ${p.branch} ${p.author} #${p.number}`));
  const title = t(home?.service === "gitlab" ? "pulls.gitlab" : "pulls.github");
  const section = (children: ReactNode) => <Section id="pulls" title={title} count={shown.length}>{children}</Section>;
  if (!home) return section(<div className="side-empty">{t(hasRemotes ? "pulls.unsupported" : "panels.noRemotes")}</div>);
  if (home.service !== "github" && home.service !== "gitlab") return section(<div className="side-empty">{t("pulls.unsupported")}</div>);

  const { name, tool, install, login, home: usual } = TOOL[home.service];
  if (!isTrusted(home, hosts)) {
    return section(
      <div className="side-note">
        <p>{t("pulls.askHost", { host: home.host, tool })}</p>
        <Button small onClick={() => setHosts({ ...hosts, [home.host.replace(/:\d+$/, "")]: home.service })}>{t("pulls.useHost", { service: name })}</Button>
        <p>{t("pulls.askOther")}</p>
      </div>,
    );
  }

  const { note, detail } = error ? splitError(String(error)) : { note: null, detail: null };
  const reason = note ?? t("pulls.failed");
  const retry = <Button small icon="rotate-cw" loading={pulls.loading} onClick={() => pulls.refresh(true)}>{t("app.retry")}</Button>;
  if (!list) {
    if (!error) return section(<div className="side-empty">{t("pulls.loading")}</div>);
    const command = home.host === usual ? login : `${login} --hostname ${home.host}`;
    return section(
      <div className="side-note" role="status">
        <p>{reason}</p>
        {!note && detail && <p className="side-detail selectable">{detail}</p>}
        {error.code === "forgeNotInstalled" && <p><WebLink url={install}>{t("pulls.howToInstall", { tool })}</WebLink></p>}
        {error.code === "forgeSignedOut" && (
          <>
            <p>{t("pulls.signIn")}</p>
            <div className="side-command"><code className="selectable">{command}</code><CopyButton text={command} label={t("pulls.copyCommand")} /></div>
          </>
        )}
        {retry}
      </div>,
    );
  }

  return section(
    <>
      {error && <div className="side-note" role="status"><p className="warn-text">{t("pulls.stale", { reason })}</p>{retry}</div>}
      <div className="pull-filter">
        <Segmented<PullFilter> label={t("pulls.filter")} value={filter} onChange={setFilter} options={[["all", t("pulls.filterAll")], ["mine", t("pulls.filterMine")], ["review", t("pulls.filterReview")]]} />
      </div>
      {shown.map((p) => (
        <button
          key={p.number}
          className="side-item"
          aria-current={p.number === current || undefined}
          onClick={() => onPick(p)}
          title={`${pullTitle(p, home)}\n${t("pulls.itemBranches", { branch: p.branch, target: p.target, author: p.author })}`}
        >
          <PullSign pull={p} size={14} />
          <span className="side-name">{p.title}</span>
          <span className="side-ref">{pullRef(home.service, p.number)}</span>
        </button>
      ))}
      {shown.length === 0 && <div className="side-empty">{t(!match("") ? "panels.noMatches" : filter === "mine" ? "pulls.noneMine" : filter === "review" ? "pulls.noneReview" : "pulls.none")}</div>}
      {list.truncated && filter === "all" && <div className="side-empty">{t("pulls.truncated")}</div>}
    </>,
  );
}
