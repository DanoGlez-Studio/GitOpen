# Glossary: Simplified Chinese

Follows Git's own translation (`po/zh_CN.po`, whose header has a glossary). The exceptions say why. Add here any word that had to be decided.

| English | Here | |
|---|---|---|
| HEAD, SHA, Blame, Git LFS, pull request, merge request, PR, MR, gh, glab, autostash | the same | Not in Git's glossary, or names. With a capital only at the start of a title |
| Soft, Mixed, Hard (reset) | the same | They are options of the command: Hard 重置 |
| abort | 中止 | Cancel, which is for what is running, is 取消 |
| activity | 活动 | |
| amend | 修订 | |
| annotated tag | 附注标签 | |
| bisect | 二分查找 | |
| branch | 分支 | |
| change, changes | 变更 | As Git. Not 更改 or 修改 for the noun |
| checkout / check out | 检出 | VS Code says 签出. “Switch to a branch” is 切换到 |
| checks (of a pull request) | 检查 | |
| request (either a PR or an MR) | 合并请求 | |
| cherry-pick | 拣选 | |
| clone | 克隆 | |
| commit | 提交 | Noun and verb. Counted with 个 |
| commit message | 提交说明 | Its first line: 摘要. The rest: 描述 |
| conflict / conflicted | 冲突 / 有冲突 | |
| detached HEAD | 分离头指针 | In a sentence: 处于分离头指针状态 |
| diff | 差异 | |
| discard | 丢弃 | As `git add -p`. VS Code says 放弃 |
| diverge | 分叉 | |
| draft | 草稿 | |
| drop (a stash, a commit in a rebase) | 删除 | Not 丢弃, which is discard |
| fast-forward | 快进 | |
| fetch | 获取 | To get a file from the network is 下载 |
| fixup | 修正 | |
| folder | 文件夹 | |
| graph | 提交图 | |
| history | 历史 | |
| hook | 钩子 | |
| hunk | 块 | As `git add -p`: 暂存此块 |
| index | 索引 | The area where changes are staged: 暂存区 |
| merge | 合并 | |
| pattern | 模式 | |
| pointer (of Git LFS) | 指针 | |
| pop | 弹出 | Where it has to be explained: 应用并删除 |
| prune | 清理 | Of worktrees that are gone. Git says 清除, which sounds like deleting what is there |
| pull | 拉取 | |
| push | 推送 | |
| rebase | 变基 | |
| reflog | 引用日志 | |
| remote | 远程仓库 | 远程 only in 远程分支 |
| remove (from a list) | 移除 | To delete from the disk or the server: 删除 |
| repository | 仓库 | VS Code says 存储库 |
| reset | 重置 | |
| restore (a file) | 恢复 | |
| revert | 还原 | Only for `git revert` |
| review | 评审 | |
| reword | 改写说明 | |
| squash | 挤压 | |
| stage / staged / unstaged | 暂存 / 已暂存 / 未暂存 | The area: 暂存区 |
| stash | 储藏 | Noun and verb. Never 暂存, which is stage |
| submodule | 子模块 | Git says 子模组, but VS Code, the book of Git and the documentation of GitHub say 子模块, the usual word |
| tab | 标签页 | Never 标签, which is tag |
| tag | 标签 | |
| track | 跟踪 | |
| undo | 撤销 | |
| unstage | 取消暂存 | |
| untracked | 未跟踪 | |
| upstream | 上游分支 | |
| working tree | 工作区 | |
| worktree | 工作树 | Git says 工作区 for both, and VS Code 工作树. Here the list of worktrees needs a word of its own |

## Style

- Address the user without a pronoun, or as 你. Short sentences, as in a menu.
- Full-width punctuation (，。：？（）“”) in Chinese texts, also around a shortcut: 返回历史（Esc）. Half-width in code, paths, addresses and shortcuts. What goes on ends in a single …, as in the rest of the interface.
- A space between Chinese and Latin letters or numbers, and around a variable such as `{name}`, but not next to full-width punctuation.
- “Couldn't…” is 无法…, or …失败 in the short title of a notice. What is running is 正在…, and what has just finished, 已….
- What would be lost is said with 丢失, and what can't be taken back, with 无法撤销. Don't soften them.
- Plurals only have `other`: say it also for one.
