mod git;
mod graph;
mod history;
mod ops;
mod submodules;
mod worktree;

use git::Result;
use ops::HunkAction;
use submodules::{Follow, following};
use worktree::DiffSource;

// Commands run off the main thread (`async`), so a large repo or a slow
// network never freezes the window.
//
// The ones that move HEAD go through `following`, so submodules move with it.

#[tauri::command(async)]
fn repo_info(path: String) -> Result<git::RepoInfo> {
    git::repo_info(&path)
}

#[tauri::command(async)]
fn commit_log(path: String, limit: Option<usize>) -> Result<git::CommitLog> {
    git::commit_log(&path, limit.unwrap_or(5000))
}

#[tauri::command(async)]
fn commit_detail(path: String, id: String) -> Result<git::CommitDetail> {
    git::commit_detail(&path, &id)
}

#[tauri::command(async)]
fn working_status(path: String) -> Result<worktree::WorkingStatus> {
    worktree::working_status(&path)
}

#[tauri::command(async)]
fn file_diff(path: String, source: DiffSource, file: String, commit: Option<String>) -> Result<worktree::FileDiff> {
    worktree::file_diff(&path, source, &file, commit.as_deref())
}

#[tauri::command(async)]
fn stash_list(path: String) -> Result<Vec<worktree::StashEntry>> {
    worktree::stash_list(&path)
}

#[tauri::command(async)]
fn head_message(path: String) -> Result<String> {
    worktree::head_message(&path)
}

#[tauri::command(async)]
fn stage(path: String, files: Vec<String>) -> Result<()> {
    ops::stage(&path, &files)
}

#[tauri::command(async)]
fn stage_all(path: String) -> Result<()> {
    ops::stage_all(&path)
}

#[tauri::command(async)]
fn unstage(path: String, files: Vec<String>) -> Result<()> {
    ops::unstage(&path, &files)
}

#[tauri::command(async)]
fn unstage_all(path: String) -> Result<()> {
    ops::unstage_all(&path)
}

#[tauri::command(async)]
fn discard(path: String, files: Vec<String>) -> Result<()> {
    ops::discard(&path, &files)
}

#[tauri::command(async)]
fn apply_hunk(path: String, file: String, hunk: usize, action: HunkAction) -> Result<()> {
    ops::apply_hunk(&path, &file, hunk, action)
}

#[tauri::command(async)]
fn commit(path: String, message: String, amend: bool) -> Result<String> {
    ops::commit(&path, &message, amend)
}

#[tauri::command(async)]
fn checkout(path: String, branch: String, remote: bool) -> Result<Follow> {
    following(&path, || ops::checkout(&path, &branch, remote))
}

#[tauri::command(async)]
fn checkout_commit(path: String, sha: String) -> Result<Follow> {
    following(&path, || ops::checkout_commit(&path, &sha))
}

#[tauri::command(async)]
fn create_branch(path: String, name: String, start: Option<String>, switch: bool) -> Result<Follow> {
    following(&path, || ops::create_branch(&path, &name, start.as_deref(), switch))
}

#[tauri::command(async)]
fn delete_branch(path: String, name: String, force: bool) -> Result<()> {
    ops::delete_branch(&path, &name, force)
}

#[tauri::command(async)]
fn delete_remote_branch(path: String, name: String) -> Result<()> {
    ops::delete_remote_branch(&path, &name)
}

#[tauri::command(async)]
fn rename_branch(path: String, old: String, new: String) -> Result<()> {
    ops::rename_branch(&path, &old, &new)
}

#[tauri::command(async)]
fn merge(path: String, target: String, no_ff: bool) -> Result<Follow> {
    following(&path, || ops::merge(&path, &target, no_ff))
}

#[tauri::command(async)]
fn rebase(path: String, onto: String) -> Result<Follow> {
    following(&path, || ops::rebase(&path, &onto))
}

#[tauri::command(async)]
fn cherry_pick(path: String, sha: String) -> Result<Follow> {
    following(&path, || ops::cherry_pick(&path, &sha))
}

#[tauri::command(async)]
fn revert(path: String, sha: String) -> Result<Follow> {
    following(&path, || ops::revert(&path, &sha))
}

#[tauri::command(async)]
fn reset(path: String, sha: String, mode: String) -> Result<Follow> {
    if mode != "hard" {
        // Soft and mixed keep the working directory, submodules included.
        return ops::reset(&path, &sha, &mode).map(|_| Follow::default());
    }
    following(&path, || ops::reset(&path, &sha, &mode))
}

#[tauri::command(async)]
fn sequence(path: String, action: String) -> Result<Follow> {
    following(&path, || ops::sequence(&path, &action))
}

#[tauri::command(async)]
fn resolve(path: String, file: String, side: String) -> Result<()> {
    ops::resolve(&path, &file, &side)
}

#[tauri::command(async)]
fn create_tag(path: String, name: String, sha: String, message: Option<String>) -> Result<()> {
    ops::create_tag(&path, &name, &sha, message.as_deref())
}

#[tauri::command(async)]
fn delete_tag(path: String, name: String) -> Result<()> {
    ops::delete_tag(&path, &name)
}

#[tauri::command(async)]
fn push_tag(path: String, remote: String, name: String) -> Result<String> {
    ops::push_tag(&path, &remote, &name)
}

#[tauri::command(async)]
fn fetch(path: String) -> Result<String> {
    ops::fetch(&path)
}

#[tauri::command(async)]
fn pull(path: String, mode: String) -> Result<Follow> {
    following(&path, || ops::pull(&path, &mode))
}

#[tauri::command(async)]
fn push(path: String, force: bool) -> Result<String> {
    ops::push(&path, force)
}

#[tauri::command(async)]
fn add_remote(path: String, name: String, url: String) -> Result<()> {
    ops::add_remote(&path, &name, &url)
}

#[tauri::command(async)]
fn remove_remote(path: String, name: String) -> Result<()> {
    ops::remove_remote(&path, &name)
}

#[tauri::command(async)]
fn stash_save(path: String, message: Option<String>, include_untracked: bool) -> Result<()> {
    ops::stash_save(&path, message.as_deref(), include_untracked)
}

#[tauri::command(async)]
fn stash_action(path: String, action: String, index: usize) -> Result<String> {
    ops::stash_action(&path, &action, index)
}

#[tauri::command(async)]
fn clone_repo(url: String, dest: String) -> Result<String> {
    ops::clone(&url, &dest)
}

#[tauri::command(async)]
fn init_repo(path: String) -> Result<()> {
    ops::init(&path)
}

#[tauri::command(async)]
fn file_history(path: String, file: String, limit: Option<usize>) -> Result<Vec<history::CommitBrief>> {
    history::file_history(&path, &file, limit.unwrap_or(500))
}

#[tauri::command(async)]
fn blame(path: String, file: String) -> Result<Vec<history::BlameHunk>> {
    history::blame(&path, &file)
}

#[tauri::command(async)]
fn rebase_commits(path: String, base: String) -> Result<Vec<history::CommitBrief>> {
    history::rebase_commits(&path, &base)
}

#[tauri::command(async)]
fn interactive_rebase(path: String, base: String, steps: Vec<ops::RebaseStep>) -> Result<Follow> {
    following(&path, || ops::interactive_rebase(&path, &base, &steps))
}

#[tauri::command(async)]
fn identity(path: String) -> Result<history::Identity> {
    history::identity(&path)
}

#[tauri::command(async)]
fn set_identity(path: String, name: String, email: String, global: bool) -> Result<()> {
    ops::set_identity(&path, &name, &email, global)
}

#[tauri::command(async)]
fn submodules(path: String) -> Result<Vec<submodules::SubmoduleInfo>> {
    submodules::list(&path)
}

#[tauri::command(async)]
fn submodule_add(path: String, url: String, dest: String, branch: Option<String>) -> Result<()> {
    submodules::add(&path, &url, &dest, branch.as_deref())
}

#[tauri::command(async)]
fn submodule_update(path: String, files: Vec<String>) -> Result<()> {
    submodules::update(&path, &files)
}

#[tauri::command(async)]
fn submodule_latest(path: String, file: String) -> Result<()> {
    submodules::latest(&path, &file)
}

#[tauri::command(async)]
fn submodule_remove(path: String, file: String, force: bool) -> Result<()> {
    submodules::remove(&path, &file, force)
}

/// A repository path given on the command line (`gitopen ~/code/project`), if any.
#[tauri::command]
fn initial_path() -> Option<String> {
    let arg = std::env::args().skip(1).find(|a| !a.starts_with('-'))?;
    let path = std::fs::canonicalize(arg).ok()?;
    Some(path.to_string_lossy().into_owned())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            repo_info,
            commit_log,
            commit_detail,
            working_status,
            file_diff,
            stash_list,
            head_message,
            stage,
            stage_all,
            unstage,
            unstage_all,
            discard,
            apply_hunk,
            commit,
            checkout,
            checkout_commit,
            create_branch,
            delete_branch,
            delete_remote_branch,
            rename_branch,
            merge,
            rebase,
            cherry_pick,
            revert,
            reset,
            sequence,
            resolve,
            create_tag,
            delete_tag,
            push_tag,
            fetch,
            pull,
            push,
            add_remote,
            remove_remote,
            stash_save,
            stash_action,
            clone_repo,
            init_repo,
            initial_path,
            file_history,
            blame,
            rebase_commits,
            interactive_rebase,
            identity,
            set_identity,
            submodules,
            submodule_add,
            submodule_update,
            submodule_latest,
            submodule_remove,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
