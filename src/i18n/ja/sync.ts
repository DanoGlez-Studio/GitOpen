import type { Same } from "..";
import type { sync as spanish } from "../es/sync";

export const sync: Same<typeof spanish> = {
  percent: "{phase}: {percent}%",
  count: "{phase}: {n}",
  enumerating: "オブジェクトを検索中",
  counting: "オブジェクトを集計中",
  compressing: "オブジェクトを圧縮中",
  receiving: "オブジェクトを受信中",
  resolving: "デルタを解決中",
  unpacking: "オブジェクトを展開中",
  writing: "オブジェクトを送信中",
  checking: "オブジェクトを検査中",
  updating: "ファイルを書き込み中",
  filtering: "内容をフィルター処理中",
  lfsDownloading: "Git LFS からダウンロード中",
  lfsUploading: "Git LFS にアップロード中",

  cancel: "キャンセル",
  cancelling: "キャンセル中…",
  cancelled: "操作をキャンセルしました",
  fetchCancelled: "フェッチをキャンセルしました",
  pullCancelled: "プルをキャンセルしました",
  pullCancelledText: "ブランチは元のままです。",
  pushCancelled: "プッシュをキャンセルしました",
  checkingPush: "リモートに届いたか確認中…",
  pushArrived: "すでにリモートに届いていました。{target} に自分のコミットが入っています。",
  pushNotArrived: "今のところ、{target} に自分のコミットは届いていません。",
  pushUnknown: "すでにリモートに届いている可能性がありますが、確認できませんでした。フェッチして確認してください。",
  mayHaveArrived: "すでにリモートに届いている可能性があります",
  cloneCancelled: "クローンをキャンセルしました。ダウンロード済みのデータは削除しました。",
  cloneFailed: "クローンできませんでした",

  notifications: "通知",
  notifyWhenDone: "GitOpen がバックグラウンドにある間に操作が終わったら通知する",
};
