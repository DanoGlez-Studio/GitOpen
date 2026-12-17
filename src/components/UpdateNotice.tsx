import { useEffect, useRef } from "react";
import { t } from "../i18n";
import { downloadUpdate, openDownloads, openReleaseNotes, restartIntoUpdate, useUpdate, watchForUpdates } from "../updates";
import { below, Button, readStored, useUI } from "./ui";

/** Whether to look for updates without being asked. */
export const AUTO_UPDATE: [key: string, initial: boolean] = ["gitopen.autoUpdate", true];

/** The steps of an update, with a way out if one fails. */
function useUpdateSteps() {
  const ui = useUI();
  const failed = (title: string) => (e: unknown) =>
    ui.toast(title, "error", {
      text: t("app.updateFailedText"),
      detail: String(e),
      actions: [{ label: t("app.goToDownload"), onClick: openDownloads }],
    });
  return {
    download: () => downloadUpdate().catch(failed(t("app.updateNotDownloaded"))),
    restart: () => restartIntoUpdate().catch(failed(t("app.updateNotInstalled"))),
  };
}

/** Looks for updates and says so once per version. The button in the title bar stays. */
export function useUpdateNotice() {
  const ui = useUI();
  const update = useUpdate();
  const { download } = useUpdateSteps();
  const told = useRef("");

  useEffect(() => watchForUpdates(() => readStored<boolean>(...AUTO_UPDATE)), []);

  useEffect(() => {
    if (update.step !== "available" || told.current === update.version) return;
    told.current = update.version;
    ui.toast(t("app.updateAvailable", { version: update.version }), "info", {
      text: t("app.updateText"),
      stays: true,
      actions: [
        { label: t("app.update"), primary: true, onClick: download },
        { label: t("app.whatsNew"), onClick: () => openReleaseNotes(update.version) },
        { label: t("app.later"), onClick: () => {} },
      ],
    });
  });
}

/** The update's next step. Nothing is shown while there is no update. */
export function UpdateButton() {
  const ui = useUI();
  const update = useUpdate();
  const { download, restart } = useUpdateSteps();

  if (update.step === "none") return null;
  if (update.step === "downloading")
    return <Button small className="update-btn" loading>{update.percent === null ? t("app.downloading") : t("app.downloadingPercent", { percent: update.percent })}</Button>;
  if (update.step === "installing") return <Button small className="update-btn" loading>{t("app.restarting")}</Button>;
  if (update.step === "ready")
    return <Button small className="update-btn" variant="primary" icon="rotate-cw" onClick={restart} title={t("app.restartTitle", { version: update.version })}>{t("app.restart")}</Button>;
  return (
    <Button
      small
      className="update-btn"
      icon="download"
      onClick={(e) =>
        ui.menu(below(e.currentTarget, "right"), [
          { label: t("app.downloadUpdate"), icon: "download", onClick: download },
          { label: t("app.whatsNew"), icon: "external-link", onClick: () => openReleaseNotes(update.version) },
        ])
      }
    >
      {t("app.updateTo", { version: update.version })}
    </Button>
  );
}
