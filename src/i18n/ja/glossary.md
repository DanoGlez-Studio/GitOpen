# Glossary: Japanese

Git has no official Japanese translation (there is no `po/ja.po`). These words were checked against the Japanese edition
of Pro Git, GitHub's documentation in Japanese and the Git extension of VS Code, and where they don't agree, the one that
fits best in an interface was chosen. Add here any word that had to be decided.

| English | Here | |
|---|---|---|
| HEAD, SHA, Git LFS, gh, glab | the same | |
| Soft, Mixed, Hard (reset) | the same | They are options of the command |
| blame, fast-forward, reflog, bisect, autostash | the same | 早送り is hardly used |
| abort | 中止 | キャンセル is cancel: stop waiting for what is running |
| Activity (the reflog) | アクティビティ | |
| amend | 修正 (amend) | Only 修正 where it is clear |
| author / committer | 作成者 / コミッター | |
| branch | ブランチ | |
| checkout | チェックアウト | Between branches, also 切り替え (switch) |
| checks | チェック | |
| cherry-pick | チェリーピック | |
| clone | クローン | |
| commit | コミット | |
| common original (merge base) | 共通の祖先 | |
| conflict | 競合 | As in GitHub and VS Code; Pro Git says コンフリクト |
| delete, remove, drop (a stash, a commit) | 削除 | Not 破棄 |
| detached HEAD | detached HEAD | Explained once as HEAD がブランチから切り離されている |
| diff | 差分 | |
| discard | 破棄 | |
| draft | ドラフト | |
| fetch | フェッチ | |
| fixup (interactive rebase) | スカッシュ (fixup) | |
| force push | 強制プッシュ | |
| hook | フック | |
| hunk | ハンク | |
| index | インデックス | |
| interactive rebase | 対話的リベース | As in Pro Git |
| merge | マージ | |
| merge request | マージリクエスト | |
| open / merged / closed (pull request) | オープン / マージ済み / クローズ | |
| pattern, pointer (Git LFS) | パターン, ポインター | |
| pop | ポップ | In a menu, 適用して削除 (pop) |
| prune (worktrees) | 整理 | |
| pull | プル | |
| pull request | プルリクエスト | Without a space |
| push | プッシュ | |
| rebase | リベース | |
| remote | リモート | |
| reset | リセット | |
| revert | リバート | Not 元に戻す, which is undo |
| squash | スカッシュ | |
| stage / staged / unstaged | ステージ / ステージ済み / 未ステージ | In sentences, ステージしていない変更 |
| stash | スタッシュ | |
| submodule | サブモジュール | |
| tag | タグ | |
| track (a file, with Git LFS) | 追跡 | |
| uncommitted changes | 未コミットの変更 | Also the name of the view |
| undo | 元に戻す | In macOS's menu bar, the one for text is 取り消す, as in the system |
| unstage | ステージ解除 | |
| untracked | 未追跡 | |
| upstream | アップストリーム | |
| version (of a file) | バージョン | |
| working tree | 作業ツリー | |
| worktree | ワークツリー | VS Code mixes it with 作業ツリー; here they are never the same |

## Style

- Sentences in です・ます. Buttons, menus and tooltips as a noun or a verb in its dictionary form, the shorter one:
  「プッシュ」, 「破棄」, 「タブで開く」. What is in progress, 〜中….
- Full-width punctuation (、。？「」) and full-width parentheses with Japanese inside（このように）. Half-width ones, with a
  space before, when they only hold Latin letters, a number or a shortcut: (Esc), (pop). The colon is half-width, with a
  space after it.
- A space between Japanese and Latin letters, numbers or a variable: 「{name} を削除」. None next to 「」（）、。 or before %.
- A variable that may be filled with Japanese or with Latin letters goes after a colon or between 「」.
- Long vowels at the end are written: フォルダー, サーバー, ユーザー, フィルター.
- Plurals only have `other`: say it also for one. Counters: 件 for commits, conflicts and results, 個 for files, branches,
  submodules and worktrees, 行 for lines.
