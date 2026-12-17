import { open } from "@tauri-apps/plugin-dialog";

let picking = false;

/** Ask for a folder. Null if cancelled, or if another folder picker is already open. */
export async function pickDirectory(title: string): Promise<string | null> {
  if (picking) return null;
  picking = true;
  try {
    const dir = await open({ directory: true, multiple: false, title });
    return typeof dir === "string" ? dir : null;
  } finally {
    picking = false;
  }
}
