# Glossary: Brazilian Portuguese

Follows Git's own translation ([`po/pt_BR.po`](https://github.com/git/git/blob/master/po/pt_BR.po), whose header has a
glossary). The European one (`po/pt_PT.po`) translates nearly everything (ramo, junção, memorizar): don't follow it.
VS Code and GitLab agree on most of these words. Add here any word that had to be decided.

| English | Here | |
|---|---|---|
| HEAD, SHA, gh, glab | the same | o HEAD |
| blame, diff, hook, patch, upstream | the same, masculine | |
| Git LFS, pull request, merge request, PR, MR | the same, masculine | o pull request, o PR |
| Soft, Mixed, Hard (reset) | the same | They are options of the command: «reset hard» |
| abort | abortar | Never «cancelar», which is for what is stopped halfway |
| amend | corrigir o último commit (amend) | In the activity: «Correção» |
| branch | branch, masculine: o branch, os branches | As in Git, VS Code and GitLab, although many people say «a branch» |
| change (n.) | alteração | «Arquivos alterados» |
| check (of a pull request) | verificação | |
| checkout | checkout (fazer checkout) | Going to a branch is also «mudar para» |
| cherry-pick, fetch, merge, pull, push, rebase, squash, stash | the same, masculine, with fazer | fazer push de…, fazer merge de… em…, fazer rebase de… sobre… |
| clone | clonar, clonagem | |
| commit | commit (fazer commit) | Masculine |
| committer | Commit por | A label, with the name after it |
| conflict | conflito | em conflito |
| delete | excluir | For branches, tags, files and stashes (drop) |
| detached HEAD | HEAD desanexado | |
| discard | descartar | Only for changes that are lost |
| download | baixar | |
| drop (a commit, in a rebase) | remover | |
| fast-forward | fast-forward | Somente fast-forward |
| fixup | squash sem mensagem | |
| force push | forçar push | |
| hunk | pedaço | As in `git add -p` and VS Code |
| index | índice | |
| lock / unlock | bloquear / desbloquear | |
| merged (state of a pull request) | mesclado | Only there. «Commits sem merge» for the unmerged ones |
| overwrite | sobrescrever | |
| pop | aplicar e excluir (pop) | The button is «Pop» |
| prune | limpar | |
| ref, reflog | the same, feminine and masculine | |
| remote | remoto | |
| remove | remover | Takes off a list or a place; «excluir» is for what is deleted |
| reset | reset (fazer reset) | Masculine: reset de… para… |
| revert | reverter; the operation, o revert | |
| skip | pular | |
| stage / staged / unstaged | preparar / preparado / não preparado | Never «adicionar ao stage». The heading of the list is «A preparar», or it doesn't fit next to its buttons |
| submodule | submódulo | |
| tab | aba | |
| tag | tag, feminine: a tag | |
| track (Git LFS) / untracked | rastrear / não rastreado | |
| uncommitted changes | alterações sem commit | |
| unstage | remover do stage | Always with «do stage», so that it doesn't look like deleting |
| upload | enviar | Also what a push has done with the commits: «{n} commits enviados» |
| working tree | árvore de trabalho | |
| worktree | worktree, feminine: a worktree | |

## Style

- Address the user as «você», and buttons in the infinitive: «Descartar», «Fazer push».
- Sentence case, as in English, except in the macOS menus, where the system uses capitals: «Ocultar Outros».
- Quotes are “these”.
- The plural form `one` is for **0 and 1**: always say the number in it («{n} arquivo», never «o arquivo»).
- No contraction before a variable that may start with an article («de {name}», never «do {name}»).
- People from Portugal see this translation too: prefer the words that both use.
