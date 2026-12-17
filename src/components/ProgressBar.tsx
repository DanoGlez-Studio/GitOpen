import { CSSProperties } from "react";
import { Progress } from "../api";
import { progressText } from "../operations";

/** Without a percentage it only says that something is going on. */
export function ProgressBar({ progress, label }: { progress: Progress | null; label: string }) {
  const percent = progress?.percent ?? null;
  return (
    <div
      className={percent === null ? "progress" : "progress known"}
      style={percent === null ? undefined : ({ "--done": percent / 100 } as CSSProperties)}
      role="progressbar"
      aria-label={label}
      aria-valuenow={percent ?? undefined}
      aria-valuetext={progressText(progress) ?? undefined}
    />
  );
}
