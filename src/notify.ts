// A notification of the system when something the user started ends while they are elsewhere.

import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { readStored } from "./components/ui";

export const NOTIFICATIONS: [string, boolean] = ["gitopen.notifications", true];
const ASKED = "gitopen.notificationsAsked";

/** Nothing while the window is in front: what happened is already there. */
export async function notifyAway(title: string, body: string): Promise<void> {
  if (document.hasFocus() || !readStored(...NOTIFICATIONS)) return;
  try {
    if (!(await isPermissionGranted())) {
      // Once, and now that there is something to tell. After a no, it is up to the system's settings.
      if (readStored(ASKED, false)) return;
      localStorage.setItem(ASKED, "true");
      if ((await requestPermission()) !== "granted") return;
    }
    sendNotification({ title, body });
  } catch {
    /* the system doesn't have them: the result is in the window */
  }
}
