import type { Same } from "..";
import type { history as spanish } from "../es/history";

export const history: Same<typeof spanish> = {
  // Graph
  loading: "正在历史中查找该提交…",
  loadFailed: "无法读取更多历史",
  retry: "重试",
  jumpFailed: "无法转到该提交",
  notShown: "该提交不在当前显示的分支中",

  // Filter by branch
  hide: "在提交图中隐藏",
  show: "在提交图中显示",
  onlyThis: "仅显示此分支",
  showAndGo: "全部显示并转到",
  showAll: "全部显示",
  onlyShown: { other: "仅显示分支 {names}" },
  hiddenNow: { other: "已隐藏的分支：{names}" },

  // Search
  searchAll: "搜索全部历史",
  loadedOnly: "仅在已加载的 {count} 个提交中搜索。要搜索全部提交，请使用筛选按钮。",
  message: "提交说明",
  author: "作者",
  authorHint: "姓名或邮箱",
  since: "起始日期",
  until: "截止日期",
  file: "文件或文件夹",
  fileHint: "src/app.ts 或 *.css",
  text: "添加或删除的文本",
  regex: "正则表达式",
  search: "搜索",
  cancel: "取消",
  clear: "清空",
  start: "搜索所有提交",
  startHint: "填写一个或多个条件，将显示同时符合所有条件的提交。",
  searching: "正在搜索…",
  found: { other: "{n} 个提交" },
  foundSoFar: { other: "目前找到 {n} 个提交…" },
  stopped: { other: "搜索已取消，找到 {n} 个提交" },
  nothing: "没有匹配的提交",
  nothingHint: "请减少条件，或使用更短的文本。",
  failed: "搜索失败",
  results: "搜索结果",
  openHint: "双击或按 Enter 在提交图中查看",
};
