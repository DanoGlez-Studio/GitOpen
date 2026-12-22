import { useEffect, useState } from "react";
import { api, PullMode } from "../api";
import { checkForUpdate, currentVersion, downloadQuietly, openReleaseNotes, useUpdate } from "../updates";
import { LangChoice, setLanguage, t, useLanguageChoice } from "../i18n";
import { languages } from "../i18n/languages";
import { remotePage, Service } from "../forge";
import { HOSTS } from "../hosts";
import { NOTIFICATIONS } from "../notify";
import { ShortcutSettings } from "./ShortcutSettings";
import { Icon } from "./icons";
import { Button, Checkbox, FieldRow, Modal, Segmented, SkeletonLines, splitError, useStored, useUI } from "./ui";
import { MANY_FILES } from "../fileTree";
import { FOLDER_START } from "./FileRows";
import { AUTO_UPDATE } from "./UpdateNotice";

export type Theme = "system" | "dark" | "light";

function IdentityForm({ repoPath }: { repoPath: string }) {
  const ui = useUI();
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [local, setLocal] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.identity(repoPath).then(
      (id) => {
        setName(id.name ?? "");
        setEmail(id.email ?? "");
        setLocal(id.local);
        setMissing(!id.name || !id.email);
        setLoaded(true);
      },
      (e) => {
        ui.toast(String(e), "error");
        setLoaded(true);
      },
    );
  }, [repoPath, ui]);

  if (!loaded) return <SkeletonLines widths={["100%", "45%"]} />;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.setIdentity(repoPath, name, email, !local);
      setMissing(false);
      ui.toast(t("app.identitySaved"), "success");
    } catch (err) {
      ui.toast(String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save}>
      {missing && (
        <div className="notice">
          <Icon name="triangle-alert" size={14} />
          <span>{t("app.identityMissing")}</span>
        </div>
      )}
      <div className="field-row">
        <FieldRow label={t("app.name")}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ada Lovelace" />
        </FieldRow>
        <FieldRow label={t("app.email")}>
          <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ada@example.com" spellCheck={false} />
        </FieldRow>
      </div>
      <Segmented
        label={t("app.identityWhere")}
        value={local ? "local" : "global"}
        options={[["global", t("app.global")], ["local", t("app.thisRepoOnly")]]}
        onChange={(v) => setLocal(v === "local")}
      />
      <Button type="submit" disabled={!name.trim() || !email.trim()} loading={saving}>{t("app.saveIdentity")}</Button>
    </form>
  );
}

const SERVICES: [Service, string][] = [["github", "GitHub"], ["gitlab", "GitLab"], ["bitbucket", "Bitbucket"], ["codeberg", "Codeberg / Gitea"]];

/** What each server of this repository's remotes runs, for those that can't be told from their name. */
function Services({ repoPath }: { repoPath: string }) {
  const [hosts, setHosts] = useStored(...HOSTS);
  const [urls, setUrls] = useState<string[]>([]);
  useEffect(() => {
    api.repoInfo(repoPath).then((i) => setUrls(i.remoteUrls), () => {});
  }, [repoPath]);
  const pages = new Map(urls.flatMap((u) => remotePage(u, hosts) ?? []).map((p) => [p.host.replace(/:\d+$/, ""), p.service]));
  const own = [...pages].filter(([host]) => !["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"].includes(host));
  if (own.length === 0) return null;
  return (
    <section className="settings-section">
      <h4>{t("app.services")}</h4>
      {own.map(([host, service]) => (
        <div key={host} className="version-row">
          <span className="mono">{host}</span>
          <Segmented label={host} value={service} options={SERVICES} onChange={(s) => setHosts({ ...hosts, [host]: s })} />
        </div>
      ))}
      <span className="hint">{t("app.servicesHint")}</span>
    </section>
  );
}

function Updates() {
  const ui = useUI();
  const update = useUpdate();
  const [auto, setAuto] = useStored<boolean>(...AUTO_UPDATE);
  const [version, setVersion] = useState("");
  const [looking, setLooking] = useState(false);

  useEffect(() => void currentVersion().then(setVersion), []);

  const look = async () => {
    setLooking(true);
    try {
      if (!(await checkForUpdate())) ui.toast(t("app.upToDate"), "success");
      // As when the app finds it by itself.
      else if (auto) downloadQuietly();
    } catch (e) {
      ui.toast(t("app.checkFailed"), "error", { text: t("app.checkConnection"), detail: splitError(String(e)).detail ?? String(e) });
    } finally {
      setLooking(false);
    }
  };

  return (
    <>
      <div className="version-row">
        <span>GitOpen <span className="mono">{version}</span></span>
        {update.step === "none" ? <Button small icon="refresh-cw" loading={looking} onClick={look}>{t("app.checkForUpdates")}</Button> : <Button small icon="external-link" onClick={() => openReleaseNotes(update.version)}>{t("app.whatsNewIn", { version: update.version })}</Button>}
      </div>
      {update.step !== "none" && <span className="hint">{t("app.updateInTitleBar")}</span>}
      <Checkbox checked={auto} onChange={setAuto}>{t("app.autoUpdate")}</Checkbox>
    </>
  );
}

export function SettingsDialog({ repoPath, theme, onTheme, onClose }: { repoPath: string | null; theme: Theme; onTheme: (t: Theme) => void; onClose: () => void }) {
  const [pullMode, setPullMode] = useStored<PullMode>("gitopen.pullMode", "ff");
  const [autoFetch, setAutoFetch] = useStored<number>("gitopen.autoFetchMinutes", 10);
  const [notify, setNotify] = useStored<boolean>(...NOTIFICATIONS);
  const [folders, setFolders] = useStored(...FOLDER_START);
  const chosen = useLanguageChoice();

  return (
    <Modal title={t("app.settings")} onClose={onClose} width={520}>
      <div className="modal-body settings">
        <section className="settings-section">
          <h4>{t("app.appearance")}</h4>
          <Segmented label={t("app.appearance")} value={theme} onChange={onTheme} options={[["system", t("app.system")], ["light", t("app.light")], ["dark", t("app.dark")]]} />
        </section>
        <section className="settings-section">
          <h4>{t("app.language")}</h4>
          <span className="select wide">
            <select aria-label={t("app.language")} value={chosen} onChange={(e) => setLanguage(e.target.value as LangChoice)}>
              <option value="system">{t("app.system")}</option>
              {languages.filter((l) => l.ready || l.code === chosen).map((l) => <option key={l.code} value={l.code} lang={l.code}>{l.name}</option>)}
            </select>
            <Icon name="chevron-down" size={12} />
          </span>
        </section>
        <section className="settings-section">
          <h4>{t("app.folders")}</h4>
          <Segmented label={t("app.folders")} value={folders} onChange={setFolders} options={[["auto", t("app.foldersAuto")], ["open", t("app.foldersOpen")], ["closed", t("app.foldersClosed")]]} />
          <span className="hint">{t("app.foldersHint", { n: MANY_FILES })}</span>
        </section>
        <section className="settings-section">
          <h4>{t("app.defaultPull")}</h4>
          <Segmented label={t("app.defaultPull")} value={pullMode} onChange={setPullMode} options={[["ff", t("app.ffOnly")], ["merge", t("panels.pullMerge")], ["rebase", t("panels.pullRebase")]]} />
        </section>
        <section className="settings-section">
          <h4>{t("app.autoFetch")}</h4>
          <Segmented label={t("app.autoFetch")} value={autoFetch} onChange={setAutoFetch} options={[[0, t("app.never")], ...[5, 10, 30].map((n): [number, string] => [n, t("app.minutes", { n })])]} />
          <span className="hint">{t("app.autoFetchHint")}</span>
        </section>
        <section className="settings-section">
          <h4>{t("sync.notifications")}</h4>
          <Checkbox checked={notify} onChange={setNotify}>{t("sync.notifyWhenDone")}</Checkbox>
        </section>
        <section className="settings-section">
          <h4>{t("app.identity")}</h4>
          {repoPath ? <IdentityForm repoPath={repoPath} /> : <span className="hint">{t("app.identityNoRepo")}</span>}
        </section>
        {repoPath && <Services repoPath={repoPath} />}
        <section className="settings-section">
          <h4>{t("commands.shortcuts")}</h4>
          <ShortcutSettings />
        </section>
        <section className="settings-section">
          <h4>{t("app.updates")}</h4>
          <Updates />
        </section>
      </div>
      <div className="modal-actions">
        <Button onClick={onClose}>{t("app.close")}</Button>
      </div>
    </Modal>
  );
}
