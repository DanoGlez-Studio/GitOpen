// Git LFS: what the repository keeps outside its history, read again with each change.

import { useEffect, useState } from "react";
import { api, LargeFile, LfsStatus, LfsTracking, WorkingStatus } from "./api";

/** How Git LFS is used here. Null until it is known. `version` changes when the repository may have. */
export function useLfs(path: string, status: WorkingStatus | null, version: number): LfsStatus | null {
  const [lfs, setLfs] = useState<LfsStatus | null>(null);
  useEffect(() => {
    if (!status) return;
    let live = true;
    const changed = [...status.staged, ...status.unstaged, ...status.conflicted].filter((e) => !e.submodule).map((e) => e.path);
    // If it fails, what was known stays: the rest of the view says what is wrong.
    api.lfsStatus(path, [...new Set(changed)]).then((now) => live && setLfs(now), () => {});
    return () => {
      live = false;
    };
    // `status` comes with `version`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, version, !status]);
  return lfs;
}

/** The pattern for the files like this one, "*.psd", or null if its name has no extension to go by. */
export function patternFor(file: string): string | null {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const extension = name.match(/[^.]\.([\p{L}\p{N}_-]+)$/u)?.[1];
  return extension ? `*.${extension}` : null;
}

/** How to send these files to LFS: by their kind, or by name those without one. */
export function trackingFor(files: LargeFile[]): LfsTracking {
  const out: LfsTracking = { patterns: [], names: [], stored: files.filter((f) => f.stored).map((f) => f.path) };
  for (const f of files.filter((f) => !f.tracked)) {
    const pattern = patternFor(f.path);
    if (!pattern) out.names.push(f.path);
    else if (!out.patterns.includes(pattern)) out.patterns.push(pattern);
  }
  return out;
}

/** GitHub and others refuse files above this. */
export const REFUSED = 100 * 1024 * 1024;

/** Why a pattern can't be used, as far as it can be told here. */
export const isPattern = (text: string) => !/^[-!#]|["\n\r]/.test(text);
