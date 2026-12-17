import type { Same } from "..";
import type { sync as spanish } from "../es/sync";

export const sync: Same<typeof spanish> = {
  percent: "{phase}: {percent}%",
  count: "{phase}: {n}",
  enumerating: "Finding objects",
  counting: "Counting objects",
  compressing: "Compressing objects",
  receiving: "Receiving objects",
  resolving: "Resolving deltas",
  unpacking: "Unpacking objects",
  writing: "Sending objects",
  checking: "Checking objects",
  updating: "Writing files",
  filtering: "Filtering content",
  lfsDownloading: "Downloading from Git LFS",
  lfsUploading: "Uploading to Git LFS",

  cancel: "Cancel",
  cancelling: "Cancelling…",
  cancelled: "Operation cancelled",
  fetchCancelled: "Fetch cancelled",
  pullCancelled: "Pull cancelled",
  pullCancelledText: "Your branch is as it was.",
  pushCancelled: "Push cancelled",
  checkingPush: "Checking if the remote received it…",
  pushArrived: "The remote had already received it: {target} has your commits.",
  pushNotArrived: "For now, {target} doesn't have your commits.",
  pushUnknown: "The remote may have received it already, and there was no way to check. Fetch to find out.",
  mayHaveArrived: "The remote may have received it already",
  cloneCancelled: "Clone cancelled. What had been downloaded is deleted.",
  cloneFailed: "Couldn't clone",

  notifications: "Notifications",
  notifyWhenDone: "Notify when an operation ends while GitOpen is in the background",
};
