import { useEffect, useRef } from "react";
import { downloadUpdate, openDownloads, openReleaseNotes, restartIntoUpdate, useUpdate, watchForUpdates } from "../updates";
import { below, Button, readStored, useUI } from "./ui";

/** Whether to look for updates without being asked. */
export const AUTO_UPDATE: [key: string, initial: boolean] = ["gitopen.autoUpdate", true];

/** The steps of an update, with a way out if one fails. */
function useUpdateSteps() {
  const ui = useUI();
  const failed = (title: string) => (e: unknown) =>
    ui.toast(title, "error", {
      text: "Puedes volver a intentarlo o descargar el instalador de la web.",
      detail: String(e),
      actions: [{ label: "Ir a la descarga", onClick: openDownloads }],
    });
  return {
    download: () => downloadUpdate().catch(failed("No se ha podido descargar la actualización")),
    restart: () => restartIntoUpdate().catch(failed("No se ha podido instalar la actualización")),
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
    ui.toast(`GitOpen ${update.version} está disponible`, "info", {
      text: "Se descarga en segundo plano. Para instalarla tendrás que reiniciar GitOpen.",
      stays: true,
      actions: [
        { label: "Actualizar", primary: true, onClick: download },
        { label: "Ver novedades", onClick: () => openReleaseNotes(update.version) },
        { label: "Más tarde", onClick: () => {} },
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
    return <Button small className="update-btn" loading>{update.percent === null ? "Descargando…" : `Descargando ${update.percent} %`}</Button>;
  if (update.step === "installing") return <Button small className="update-btn" loading>Reiniciando…</Button>;
  if (update.step === "ready")
    return <Button small className="update-btn" variant="primary" icon="rotate-cw" onClick={restart} title={`Instalar GitOpen ${update.version} y volver a abrirlo`}>Reiniciar para actualizar</Button>;
  return (
    <Button
      small
      className="update-btn"
      icon="download"
      onClick={(e) =>
        ui.menu(below(e.currentTarget, "right"), [
          { label: "Descargar la actualización", icon: "download", onClick: download },
          { label: "Ver novedades", icon: "external-link", onClick: () => openReleaseNotes(update.version) },
        ])
      }
    >
      Actualizar a {update.version}
    </Button>
  );
}
