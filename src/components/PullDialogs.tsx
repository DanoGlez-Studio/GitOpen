import { useState } from "react";
import type { BranchInfo, MergeMethod, NewPull, PullDetail } from "../api";
import type { RemotePage, RequestPage } from "../forge";
import { Key, t, tx } from "../i18n";
import { pullRef } from "../pulls";
import { Icon } from "./icons";
import { Button, Checkbox, FieldRow, Modal, Segmented } from "./ui";

const short = (service: RemotePage["service"]) => (service === "gitlab" ? "MR" : "PR");

interface CreateProps {
  page: RequestPage;
  branch: BranchInfo;
  /** A first title, from its last commit. */
  title: string;
  /** The branches it could go into, if they are known. */
  targets: string[];
  /** Resolves to true once it is created. Until then the dialog, and what was written, stays. */
  onCreate: (pull: NewPull) => Promise<boolean>;
  onWeb: () => void;
  onClose: () => void;
}

/** It is also the confirmation: it says which branch goes where, and what is pushed. */
export function CreatePullDialog({ page, branch, title: first, targets, onCreate, onWeb, onClose }: CreateProps) {
  const [title, setTitle] = useState(first);
  const [body, setBody] = useState("");
  const [target, setTarget] = useState(page.target ?? "");
  const [draft, setDraft] = useState(false);
  const [creating, setCreating] = useState(false);
  const pr = short(page.service);
  const pushes = branch.isHead && (!branch.upstream || branch.ahead > 0);
  // Only the current branch can be pushed, and the server doesn't have this one.
  const missing = !branch.isHead && !branch.upstream;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating || missing || !title.trim() || !target.trim()) return;
    setCreating(true);
    if (await onCreate({ title: title.trim(), body, target: target.trim(), draft, from: page.from.repo, branch: page.branch })) onClose();
    else setCreating(false);
  };
  return (
    <Modal
      title={t("pulls.createTitle", { pr })}
      subtitle={tx("pulls.createFrom", { branch: <code>{page.branch}</code>, target: <code>{target || "…"}</code>, repo: page.to.repo })}
      width={540}
      onClose={() => !creating && onClose()}
    >
      <form onSubmit={submit}>
        <div className="modal-body">
          <FieldRow label={t("pulls.title")}><input data-autofocus="" value={title} onChange={(e) => setTitle(e.target.value)} /></FieldRow>
          <FieldRow label={t("pulls.body")}><textarea rows={7} value={body} onChange={(e) => setBody(e.target.value)} /></FieldRow>
          <FieldRow label={t("pulls.target")}>
            {targets.length > 0 ? (
              <span className="select wide">
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                  {!targets.includes(target) && <option value={target}>{target}</option>}
                  {targets.map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
                <Icon name="chevron-down" size={12} />
              </span>
            ) : (
              <input className="mono" spellCheck={false} value={target} onChange={(e) => setTarget(e.target.value)} />
            )}
          </FieldRow>
          <Checkbox checked={draft} onChange={setDraft}>{t("pulls.draft")}</Checkbox>
          {pushes && <span className="hint">{branch.upstream ? t("pulls.willPush", { n: branch.ahead, branch: branch.name }) : t("pulls.willPushNew", { branch: branch.name })}</span>}
          {missing && <div className="notice"><Icon name="triangle-alert" size={14} /><span>{t("pulls.notPushed", { branch: branch.name })}</span></div>}
          {!branch.isHead && branch.ahead > 0 && <div className="notice"><Icon name="triangle-alert" size={14} /><span>{t("pulls.wontPush", { n: branch.ahead, branch: branch.name })}</span></div>}
        </div>
        <div className="modal-actions">
          <Button variant="quiet" icon="external-link" disabled={creating || missing} onClick={onWeb}>{t("pulls.onTheWeb")}</Button>
          <span className="spacer" />
          <Button disabled={creating} onClick={onClose}>{t("app.cancel")}</Button>
          <Button type="submit" variant="primary" loading={creating} disabled={missing || !title.trim() || !target.trim()}>{t(pushes ? "pulls.pushAndCreate" : "pulls.create", { pr })}</Button>
        </div>
      </form>
    </Modal>
  );
}

const METHOD: Record<MergeMethod, { name: Key; hint: Key; action: Key }> = {
  merge: { name: "pulls.methodMerge", hint: "pulls.hintMerge", action: "pulls.doMerge" },
  squash: { name: "pulls.methodSquash", hint: "pulls.hintSquash", action: "pulls.doSquash" },
  rebase: { name: "pulls.methodRebase", hint: "pulls.hintRebase", action: "pulls.doRebase" },
  ff: { name: "pulls.methodFf", hint: "pulls.hintFf", action: "pulls.doFf" },
};

export function MergePullDialog({ home, pull, onMerge, onClose }: { home: RemotePage; pull: PullDetail; onMerge: (method: MergeMethod) => void; onClose: () => void }) {
  const [method, setMethod] = useState(pull.methods[0]);
  const { target } = pull;
  const warnings = [
    pull.checks === "failing" && t("pulls.warnFailing"),
    pull.checks === "pending" && t("pulls.warnPending"),
    pull.review === "changes" && t("pulls.warnChanges"),
    pull.blocked && t("pulls.warnBlocked", { target }),
  ].filter((w) => w !== false);
  return (
    <Modal title={t("pulls.mergeTitle", { ref: pullRef(home.service, pull.number) })} width={500} onClose={onClose}>
      <div className="modal-body">
        <div className="modal-message">{tx("pulls.mergeText", { title: pull.title, branch: <code>{pull.branch}</code>, target: <code>{target}</code>, repo: home.repo })}</div>
        <div className="field">
          <span className="field-label">{t("pulls.method")}</span>
          {pull.methods.length > 1 ? <Segmented label={t("pulls.method")} value={method} onChange={setMethod} options={pull.methods.map((m) => [m, t(METHOD[m].name)])} /> : <strong>{t(METHOD[method].name)}</strong>}
          <span className="hint">{t(METHOD[method].hint, { target })}</span>
        </div>
        {warnings.length > 0 && <div className="notice"><Icon name="triangle-alert" size={14} /><span>{warnings.map((w) => <div key={w}>{w}</div>)}</span></div>}
      </div>
      <div className="modal-actions">
        <Button data-autofocus="" onClick={onClose}>{t("app.cancel")}</Button>
        <Button variant="primary" icon="git-merge" onClick={() => onMerge(method)}>{t(METHOD[method].action)}</Button>
      </div>
    </Modal>
  );
}
