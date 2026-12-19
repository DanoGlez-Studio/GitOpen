import type { Same } from "..";
import type { sync as spanish } from "../es/sync";

export const sync: Same<typeof spanish> = {
  percent: "{phase}：{percent}%",
  count: "{phase}：{n}",
  enumerating: "正在枚举对象",
  counting: "正在计数对象",
  compressing: "正在压缩对象",
  receiving: "正在接收对象",
  resolving: "正在处理增量",
  unpacking: "正在展开对象",
  writing: "正在发送对象",
  checking: "正在检查对象",
  updating: "正在写入文件",
  filtering: "正在过滤内容",
  lfsDownloading: "正在从 Git LFS 下载",
  lfsUploading: "正在上传到 Git LFS",

  cancel: "取消",
  cancelling: "正在取消…",
  cancelled: "操作已取消",
  fetchCancelled: "获取已取消",
  pullCancelled: "拉取已取消",
  pullCancelledText: "你的分支保持原样。",
  pushCancelled: "推送已取消",
  checkingPush: "正在检查远程仓库是否已收到…",
  pushArrived: "远程仓库此前已收到：{target} 已包含你的提交。",
  pushNotArrived: "目前 {target} 没有你的提交。",
  pushUnknown: "远程仓库可能已经收到，但无法确认。请执行获取来查看。",
  mayHaveArrived: "远程仓库可能已经收到",
  cloneCancelled: "克隆已取消，已下载的内容已删除。",
  cloneFailed: "克隆失败",

  notifications: "通知",
  notifyWhenDone: "GitOpen 处于后台时，在操作结束后通知",
};
