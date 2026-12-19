import type { Same } from "..";
import type { history as spanish } from "../es/history";

export const history: Same<typeof spanish> = {
  // Graph
  loading: "履歴からコミットを探しています…",
  loadFailed: "履歴の続きを読み込めませんでした",
  retry: "再試行",
  jumpFailed: "コミットに移動できませんでした",
  notShown: "そのコミットは、表示中のブランチにはありません",

  // Filter by branch
  hide: "グラフで非表示にする",
  show: "グラフに表示",
  onlyThis: "このブランチだけを表示",
  showAndGo: "すべて表示して移動",
  showAll: "すべて表示",
  onlyShown: { other: "表示中のブランチのみ: {names}" },
  hiddenNow: { other: "非表示のブランチ: {names}" },

  // Search
  searchAll: "履歴全体を検索",
  loadedOnly: "読み込み済みの {count} 件のコミットが対象です。すべてを検索するには、フィルターボタンを使ってください。",
  message: "メッセージ",
  author: "作成者",
  authorHint: "名前またはメールアドレス",
  since: "開始日",
  until: "終了日",
  file: "ファイルまたはフォルダー",
  fileHint: "src/app.ts または *.css",
  text: "追加または削除されたテキスト",
  regex: "正規表現",
  search: "検索",
  cancel: "キャンセル",
  clear: "クリア",
  start: "すべてのコミットを検索",
  startHint: "1 つ以上の項目を入力してください。すべてに一致するコミットが表示されます。",
  searching: "検索中…",
  found: { other: "{n} 件のコミット" },
  foundSoFar: { other: "現在 {n} 件のコミット…" },
  stopped: { other: "検索をキャンセルしました（{n} 件のコミット）" },
  nothing: "一致するコミットはありません",
  nothingHint: "項目を減らすか、テキストを短くしてみてください。",
  failed: "検索できませんでした",
  results: "検索結果",
  openHint: "ダブルクリックまたは Enter でグラフに表示",
};
