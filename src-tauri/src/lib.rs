mod env;
mod git;
mod graph;
mod history;
mod ops;
mod patch;
mod submodules;
mod worktree;

use git::Result;
use ops::{HunkAction, LinePick};
use submodules::{Follow, following};
use worktree::{DiffOpts, DiffSource};

// Commands run off the main thread (`async`), so a large repo or a slow
// network never freezes the window.
//
// The ones that can take long also leave the async runtime's few threads free,
// through `blocking`: plugins need those threads, for example to open a folder
// picker while a large repository loads.
//
// The ones that move HEAD go through `following`, so submodules move with it.

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn repo_info(path: String) -> Result<git::RepoInfo> {
    blocking(move || git::repo_info(&path)).await
}

#[tauri::command]
async fn commit_log(path: String, limit: Option<usize>) -> Result<git::CommitLog> {
    blocking(move || git::commit_log(&path, limit.unwrap_or(5000))).await
}

#[tauri::command]
async fn commit_detail(path: String, id: String) -> Result<git::CommitDetail> {
    blocking(move || git::commit_detail(&path, &id)).await
}

#[tauri::command]
async fn working_status(path: String) -> Result<worktree::WorkingStatus> {
    blocking(move || worktree::working_status(&path)).await
}

#[tauri::command]
async fn file_diff(
    path: String,
    source: DiffSource,
    file: String,
    commit: Option<String>,
    opts: Option<DiffOpts>,
) -> Result<worktree::FileDiff> {
    blocking(move || worktree::file_diff(&path, source, &file, commit.as_deref(), opts.unwrap_or_default())).await
}

#[tauri::command]
async fn file_sides(path: String, source: DiffSource, file: String, commit: Option<String>) -> Result<worktree::FileSides> {
    blocking(move || worktree::file_sides(&path, source, &file, commit.as_deref())).await
}

#[tauri::command]
async fn stash_list(path: String) -> Result<Vec<worktree::StashEntry>> {
    blocking(move || worktree::stash_list(&path)).await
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

#[tauri::command]
async fn apply_lines(path: String, file: String, picks: Vec<LinePick>, action: HunkAction, opts: Option<DiffOpts>) -> Result<()> {
    blocking(move || ops::apply_lines(&path, &file, &picks, action, opts.unwrap_or_default())).await
}

#[tauri::command]
async fn commit(path: String, message: String, amend: bool) -> Result<String> {
    blocking(move || ops::commit(&path, &message, amend)).await
}

#[tauri::command]
async fn checkout(path: String, branch: String, remote: bool) -> Result<Follow> {
    blocking(move || following(&path, || ops::checkout(&path, &branch, remote))).await
}

#[tauri::command]
async fn checkout_commit(path: String, sha: String) -> Result<Follow> {
    blocking(move || following(&path, || ops::checkout_commit(&path, &sha))).await
}

#[tauri::command]
async fn create_branch(path: String, name: String, start: Option<String>, switch: bool) -> Result<Follow> {
    blocking(move || following(&path, || ops::create_branch(&path, &name, start.as_deref(), switch))).await
}

#[tauri::command(async)]
fn delete_branch(path: String, name: String, force: bool) -> Result<()> {
    ops::delete_branch(&path, &name, force)
}

#[tauri::command]
async fn delete_remote_branch(path: String, name: String) -> Result<()> {
    blocking(move || ops::delete_remote_branch(&path, &name)).await
}

#[tauri::command(async)]
fn rename_branch(path: String, old: String, new: String) -> Result<()> {
    ops::rename_branch(&path, &old, &new)
}

#[tauri::command]
async fn merge(path: String, target: String, no_ff: bool) -> Result<Follow> {
    blocking(move || following(&path, || ops::merge(&path, &target, no_ff))).await
}

#[tauri::command]
async fn rebase(path: String, onto: String) -> Result<Follow> {
    blocking(move || following(&path, || ops::rebase(&path, &onto))).await
}

#[tauri::command]
async fn cherry_pick(path: String, sha: String) -> Result<Follow> {
    blocking(move || following(&path, || ops::cherry_pick(&path, &sha))).await
}

#[tauri::command]
async fn revert(path: String, sha: String) -> Result<Follow> {
    blocking(move || following(&path, || ops::revert(&path, &sha))).await
}

#[tauri::command]
async fn reset(path: String, sha: String, mode: String) -> Result<Follow> {
    blocking(move || {
        if mode != "hard" {
            // Soft and mixed keep the working directory, submodules included.
            return ops::reset(&path, &sha, &mode).map(|_| Follow::default());
        }
        following(&path, || ops::reset(&path, &sha, &mode))
    })
    .await
}

#[tauri::command]
async fn sequence(path: String, action: String) -> Result<Follow> {
    blocking(move || following(&path, || ops::sequence(&path, &action))).await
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

#[tauri::command]
async fn push_tag(path: String, remote: String, name: String) -> Result<String> {
    blocking(move || ops::push_tag(&path, &remote, &name)).await
}

#[tauri::command]
async fn fetch(path: String) -> Result<String> {
    blocking(move || ops::fetch(&path)).await
}

#[tauri::command]
async fn pull(path: String, mode: String) -> Result<Follow> {
    blocking(move || following(&path, || ops::pull(&path, &mode))).await
}

#[tauri::command]
async fn push(path: String, force: bool) -> Result<String> {
    blocking(move || ops::push(&path, force)).await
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

#[tauri::command]
async fn clone_repo(url: String, dest: String) -> Result<String> {
    blocking(move || ops::clone(&url, &dest)).await
}

#[tauri::command(async)]
fn init_repo(path: String) -> Result<()> {
    ops::init(&path)
}

#[tauri::command]
async fn file_history(path: String, file: String, limit: Option<usize>) -> Result<Vec<history::CommitBrief>> {
    blocking(move || history::file_history(&path, &file, limit.unwrap_or(500))).await
}

#[tauri::command]
async fn blame(path: String, file: String) -> Result<Vec<history::BlameHunk>> {
    blocking(move || history::blame(&path, &file)).await
}

#[tauri::command(async)]
fn rebase_commits(path: String, base: String) -> Result<Vec<history::CommitBrief>> {
    history::rebase_commits(&path, &base)
}

#[tauri::command]
async fn interactive_rebase(path: String, base: String, steps: Vec<ops::RebaseStep>) -> Result<Follow> {
    blocking(move || following(&path, || ops::interactive_rebase(&path, &base, &steps))).await
}

#[tauri::command(async)]
fn identity(path: String) -> Result<history::Identity> {
    history::identity(&path)
}

#[tauri::command(async)]
fn set_identity(path: String, name: String, email: String, global: bool) -> Result<()> {
    ops::set_identity(&path, &name, &email, global)
}

#[tauri::command]
async fn submodules(path: String) -> Result<Vec<submodules::SubmoduleInfo>> {
    blocking(move || submodules::list(&path)).await
}

#[tauri::command]
async fn submodule_add(path: String, url: String, dest: String, branch: Option<String>) -> Result<()> {
    blocking(move || submodules::add(&path, &url, &dest, branch.as_deref())).await
}

#[tauri::command]
async fn submodule_update(path: String, files: Vec<String>) -> Result<()> {
    blocking(move || submodules::update(&path, &files)).await
}

#[tauri::command]
async fn submodule_latest(path: String, file: String) -> Result<()> {
    blocking(move || submodules::latest(&path, &file)).await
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

/// Every command, on any runtime: the app's, and the one without windows of `examples/bridge.rs`.
#[doc(hidden)]
pub fn with_commands<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.invoke_handler(tauri::generate_handler![
        repo_info,
        commit_log,
        commit_detail,
        working_status,
        file_diff,
        file_sides,
        stash_list,
        head_message,
        stage,
        stage_all,
        unstage,
        unstage_all,
        discard,
        apply_lines,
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
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env::warm_up();
    with_commands(tauri::Builder::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    /// More slow commands than the runtime has threads must not hold up the rest.
    #[test]
    fn slow_commands_leave_the_runtime_free() {
        let slow = std::thread::available_parallelism().map_or(8, |n| n.get()) * 2;
        let started = Instant::now();
        let reads: Vec<_> = (0..slow)
            .map(|_| {
                tauri::async_runtime::spawn(blocking(|| {
                    std::thread::sleep(Duration::from_secs(2));
                    Ok(())
                }))
            })
            .collect();
        std::thread::sleep(Duration::from_millis(100));
        tauri::async_runtime::block_on(tauri::async_runtime::spawn(async {})).unwrap();
        assert!(started.elapsed() < Duration::from_secs(1), "took {:?}", started.elapsed());
        for r in reads {
            tauri::async_runtime::block_on(r).unwrap().unwrap();
        }
    }
}
