mod commits;
mod compare;
mod conflicts;
mod env;
mod error;
mod forge;
mod git;
mod graph;
mod history;
mod ignore;
mod images;
mod lfs;
mod locks;
mod log;
mod ops;
mod patch;
mod preview;
mod progress;
mod search;
mod stash;
mod submodules;
mod trees;
mod undo;
mod worktree;

use error::{Error, Result};
use forge::{Cli, Forge};
use ops::{HunkAction, LinePick};
use progress::Progress;
use submodules::{Follow, following};
use tauri::ipc::Channel;
use undo::{Action, recorded};
use worktree::{DiffOpts, DiffSource};

// Commands run off the main thread (`async`), so a large repo or a slow
// network never freezes the window.
//
// The ones that can take long also leave the async runtime's few threads free,
// through `blocking`: plugins need those threads, for example to open a folder
// picker while a large repository loads.
//
// The ones that move HEAD go through `following`, so submodules move with it.
//
// The ones that can be undone go through `recorded`, inside `following`. A pull does
// both by itself, once it has downloaded the changes.
//
// The ones that wait for the network go through `tracked`, around all of that: they
// report their progress, and `cancel` stops them.

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| Error::from(e.to_string()))?
}

/// `blocking` for what only reads: it doesn't download what a partial clone is missing.
async fn reading<T: Send + 'static>(path: String, work: impl FnOnce(&str) -> Result<T> + Send + 'static) -> Result<T> {
    blocking(move || work(&path).map_err(|e| commits::explained(&path, e))).await
}

async fn tracked<T: Send + 'static>(id: String, channel: Channel<Progress>, work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    let send = move |progress| drop(channel.send(progress));
    blocking(move || progress::tracked(&id, send, work)).await
}

/// Stop the operation that the interface started as `id`. False if it is too late.
#[tauri::command(async)]
fn cancel(id: String) -> bool {
    progress::cancel(&id)
}

#[tauri::command]
async fn repo_info(path: String) -> Result<git::RepoInfo> {
    reading(path, move |path| git::repo_info(path)).await
}

#[tauri::command]
async fn commit_log(path: String, filter: Option<log::RefFilter>, refs: Option<String>, from: Option<usize>, count: Option<usize>) -> Result<log::CommitLog> {
    reading(path, move |path| log::commit_log(path, &filter.unwrap_or_default(), refs.as_deref(), from.unwrap_or(0), count.unwrap_or(5000))).await
}

/// Where these commits are in the history, loaded or not.
#[tauri::command]
async fn commit_places(path: String, filter: Option<log::RefFilter>, refs: String, targets: Vec<String>) -> Result<Vec<Option<log::Place>>> {
    reading(path, move |path| log::commit_places(path, &filter.unwrap_or_default(), &refs, &targets)).await
}

/// While it is the same, the history and the branches don't need to be read again.
#[tauri::command]
async fn refs_state(path: String) -> Result<String> {
    reading(path, move |path| log::refs_state(path)).await
}

#[tauri::command]
async fn commit_detail(path: String, id: String) -> Result<git::CommitDetail> {
    reading(path, move |path| git::commit_detail(path, &id)).await
}

#[tauri::command]
async fn working_status(path: String) -> Result<worktree::WorkingStatus> {
    reading(path, move |path| worktree::working_status(path)).await
}

#[tauri::command]
async fn file_diff(
    path: String,
    source: DiffSource,
    file: String,
    commit: Option<String>,
    base: Option<String>,
    opts: Option<DiffOpts>,
) -> Result<worktree::FileDiff> {
    reading(path, move |path| worktree::file_diff(path, source, &file, commit.as_deref(), base.as_deref(), opts.unwrap_or_default())).await
}

#[tauri::command]
async fn file_sides(
    path: String,
    source: DiffSource,
    file: String,
    commit: Option<String>,
    base: Option<String>,
) -> Result<worktree::FileSides> {
    reading(path, move |path| worktree::file_sides(path, source, &file, commit.as_deref(), base.as_deref())).await
}

/// The two versions of a file whose diff is better seen than read.
#[tauri::command]
async fn file_image(
    path: String,
    source: DiffSource,
    file: String,
    commit: Option<String>,
    base: Option<String>,
) -> Result<images::ImageSides> {
    reading(path, move |path| images::sides(path, source, &file, commit.as_deref(), base.as_deref())).await
}

/// The commits and files that differ between two branches, tags or commits.
#[tauri::command]
async fn compare(path: String, from: String, to: String, mode: compare::Mode) -> Result<compare::Comparison> {
    reading(path, move |path| compare::compare(path, &from, &to, mode)).await
}

#[tauri::command]
async fn older_first(path: String, a: String, b: String) -> Result<[String; 2]> {
    reading(path, move |path| compare::older_first(path, &a, &b)).await
}

#[tauri::command]
async fn stash_list(path: String) -> Result<Vec<worktree::StashEntry>> {
    blocking(move || worktree::stash_list(&path)).await
}

#[tauri::command]
async fn stash_detail(path: String, id: String) -> Result<stash::StashDetail> {
    reading(path, move |path| stash::detail(path, &id)).await
}

#[tauri::command(async)]
fn head_message(path: String) -> Result<String> {
    worktree::head_message(&path).map_err(|e| commits::explained(&path, e))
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
fn ignore_path(path: String, file: String, what: ignore::What) -> Result<String> {
    ignore::ignore(&path, &file, what)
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
    recorded(&path, Action::Discard { files: files.clone() }, || ops::discard(&path, &files))
}

#[tauri::command]
async fn apply_lines(path: String, file: String, picks: Vec<LinePick>, action: HunkAction, opts: Option<DiffOpts>) -> Result<()> {
    blocking(move || {
        let apply = || ops::apply_lines(&path, &file, &picks, action, opts.unwrap_or_default());
        match action {
            HunkAction::Discard => recorded(&path, Action::DiscardLines { file: file.clone() }, apply),
            _ => apply(),
        }
    })
    .await
}

#[tauri::command]
async fn commit(path: String, message: String, amend: bool) -> Result<String> {
    blocking(move || recorded(&path, if amend { Action::Amend } else { Action::Commit }, || ops::commit(&path, &message, amend))).await
}

#[tauri::command]
async fn checkout(path: String, branch: String, remote: bool) -> Result<Follow> {
    blocking(move || following(&path, || recorded(&path, Action::Checkout { to: branch.clone() }, || ops::checkout(&path, &branch, remote)))).await
}

#[tauri::command]
async fn checkout_commit(path: String, sha: String) -> Result<Follow> {
    blocking(move || following(&path, || recorded(&path, Action::Checkout { to: sha.clone() }, || ops::checkout_commit(&path, &sha)))).await
}

#[tauri::command]
async fn create_branch(path: String, name: String, start: Option<String>, switch: bool) -> Result<Follow> {
    blocking(move || following(&path, || recorded(&path, Action::CreateBranch { name: name.clone(), switched: switch }, || ops::create_branch(&path, &name, start.as_deref(), switch)))).await
}

#[tauri::command(async)]
fn delete_branch(path: String, name: String, force: bool) -> Result<()> {
    recorded(&path, Action::DeleteBranch { name: name.clone() }, || ops::delete_branch(&path, &name, force))
}

#[tauri::command]
async fn delete_remote_branch(path: String, name: String, id: String, channel: Channel<Progress>) -> Result<()> {
    tracked(id, channel, move || ops::delete_remote_branch(&path, &name)).await
}

#[tauri::command(async)]
fn rename_branch(path: String, old: String, new: String) -> Result<()> {
    recorded(&path, Action::RenameBranch { old: old.clone(), new: new.clone() }, || ops::rename_branch(&path, &old, &new))
}

/// Point a branch at another commit, if it is still at `from`.
#[tauri::command]
async fn move_branch(path: String, name: String, from: String, to: String) -> Result<Follow> {
    blocking(move || following(&path, || recorded(&path, Action::MoveBranch { name: name.clone(), to: to.clone() }, || ops::move_branch(&path, &name, &from, &to)))).await
}

/// What merging `from` into `into` would do, as they are now.
#[tauri::command]
async fn merge_preview(path: String, from: String, into: String) -> Result<preview::Preview> {
    reading(path, move |path| preview::merge(path, &from, &into)).await
}

#[tauri::command]
async fn rebase_preview(path: String, branch: String, onto: String) -> Result<preview::Preview> {
    reading(path, move |path| preview::rebase(path, &branch, &onto)).await
}

#[tauri::command]
async fn move_preview(path: String, name: String, to: String) -> Result<preview::Move> {
    reading(path, move |path| preview::movement(path, &name, &to)).await
}

#[tauri::command]
async fn merge(path: String, target: String, no_ff: bool) -> Result<Follow> {
    let merge = move || {
        let target = ops::short_name(&path, &target);
        following(&path, || recorded(&path, Action::Merge { target: target.clone() }, || ops::merge(&path, &target, no_ff)))
    };
    blocking(merge).await
}

#[tauri::command]
async fn rebase(path: String, onto: String) -> Result<Follow> {
    let onto = ops::short_name(&path, &onto);
    blocking(move || following(&path, || recorded(&path, Action::Rebase { onto: onto.clone() }, || ops::rebase(&path, &onto)))).await
}

#[tauri::command]
async fn cherry_pick(path: String, sha: String) -> Result<Follow> {
    blocking(move || following(&path, || recorded(&path, Action::CherryPick { sha: sha.clone() }, || ops::cherry_pick(&path, &sha)))).await
}

#[tauri::command]
async fn revert(path: String, sha: String) -> Result<Follow> {
    blocking(move || following(&path, || recorded(&path, Action::Revert { sha: sha.clone() }, || ops::revert(&path, &sha)))).await
}

#[tauri::command]
async fn reset(path: String, sha: String, mode: String) -> Result<Follow> {
    blocking(move || {
        let reset = || recorded(&path, Action::Reset { mode: mode.clone(), sha: sha.clone() }, || ops::reset(&path, &sha, &mode));
        if mode != "hard" && mode != "keep" {
            // Soft and mixed keep the working directory, submodules included.
            return reset().map(|_| Follow::default());
        }
        following(&path, reset)
    })
    .await
}

/// Whether aborting the operation in progress would lose conflicts already resolved.
#[tauri::command(async)]
async fn has_resolved(path: String) -> Result<bool> {
    blocking(move || conflicts::has_resolved(&path)).await
}

#[tauri::command]
async fn sequence(path: String, action: String) -> Result<Follow> {
    blocking(move || following(&path, || ops::sequence(&path, &action))).await
}

#[tauri::command(async)]
fn resolve(path: String, file: String, side: String) -> Result<()> {
    ops::resolve(&path, &file, &side)
}

/// The versions of a conflicted file, joined where they don't clash.
#[tauri::command]
async fn conflict_load(path: String, file: String) -> Result<conflicts::ConflictFile> {
    blocking(move || conflicts::load(&path, &file)).await
}

/// Write the resolved file and mark it as resolved, if it is still as it was read.
#[tauri::command]
async fn conflict_save(path: String, file: String, text: String, disk: String) -> Result<()> {
    blocking(move || conflicts::save(&path, &file, &text, &disk)).await
}

#[tauri::command(async)]
fn create_tag(path: String, name: String, sha: String, message: Option<String>) -> Result<()> {
    recorded(&path, Action::CreateTag { name: name.clone() }, || ops::create_tag(&path, &name, &sha, message.as_deref()))
}

#[tauri::command(async)]
fn delete_tag(path: String, name: String) -> Result<()> {
    recorded(&path, Action::DeleteTag { name: name.clone() }, || ops::delete_tag(&path, &name))
}

#[tauri::command]
async fn push_tag(path: String, remote: String, name: String, id: String, channel: Channel<Progress>) -> Result<String> {
    tracked(id, channel, move || ops::push_tag(&path, &remote, &name)).await
}

#[tauri::command]
async fn fetch(path: String, id: String, channel: Channel<Progress>) -> Result<String> {
    tracked(id, channel, move || ops::fetch(&path)).await
}

#[tauri::command]
async fn pull(path: String, mode: String, id: String, channel: Channel<Progress>) -> Result<Follow> {
    tracked(id, channel, move || ops::pull(&path, &mode)).await
}

#[tauri::command]
async fn push(path: String, force: bool, id: String, channel: Channel<Progress>) -> Result<String> {
    tracked(id, channel, move || ops::push(&path, force)).await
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
fn stash_action(path: String, action: String, id: String) -> Result<String> {
    stash::act(&path, &action, &id)
}

/// Bring one file back from a stash. What it overwrites is protected as in a discard.
#[tauri::command]
async fn restore_file(path: String, commit: String, file: String) -> Result<()> {
    blocking(move || {
        recorded(&path, Action::Discard { files: vec![file.clone()] }, || ops::restore_file(&path, &commit, &file))
    })
    .await
}

/// Whether writing over this file may lose something.
#[tauri::command(async)]
fn file_changed(path: String, file: String) -> Result<bool> {
    worktree::file_changed(&path, &file)
}

#[tauri::command]
async fn clone_repo(url: String, dest: String, id: String, channel: Channel<Progress>) -> Result<String> {
    tracked(id, channel, move || ops::clone(&url, &dest)).await
}

#[tauri::command(async)]
fn init_repo(path: String) -> Result<()> {
    ops::init(&path)
}

#[tauri::command]
async fn file_history(path: String, file: String, limit: Option<usize>) -> Result<Vec<history::CommitBrief>> {
    reading(path, move |path| history::file_history(path, &file, limit.unwrap_or(500))).await
}

#[tauri::command]
async fn blame(path: String, file: String) -> Result<Vec<history::BlameHunk>> {
    reading(path, move |path| history::blame(path, &file)).await
}

#[tauri::command(async)]
fn rebase_commits(path: String, base: String) -> Result<Vec<history::CommitBrief>> {
    history::rebase_commits(&path, &base).map_err(|e| commits::explained(&path, e))
}

#[tauri::command]
async fn interactive_rebase(path: String, base: String, steps: Vec<ops::RebaseStep>) -> Result<Follow> {
    blocking(move || following(&path, || recorded(&path, Action::InteractiveRebase, || ops::interactive_rebase(&path, &base, &steps)))).await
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
async fn submodule_add(path: String, url: String, dest: String, branch: Option<String>, id: String, channel: Channel<Progress>) -> Result<()> {
    tracked(id, channel, move || submodules::add(&path, &url, &dest, branch.as_deref())).await
}

#[tauri::command]
async fn submodule_update(path: String, files: Vec<String>, id: String, channel: Channel<Progress>) -> Result<()> {
    tracked(id, channel, move || submodules::update(&path, &files)).await
}

#[tauri::command]
async fn submodule_latest(path: String, file: String, id: String, channel: Channel<Progress>) -> Result<()> {
    tracked(id, channel, move || submodules::latest(&path, &file)).await
}

#[tauri::command(async)]
fn submodule_remove(path: String, file: String, force: bool) -> Result<()> {
    submodules::remove(&path, &file, force)
}

// --- Git LFS ---

/// How the repository uses LFS, and which of `files` go there.
#[tauri::command]
async fn lfs_status(path: String, files: Vec<String>) -> Result<lfs::Status> {
    blocking(move || lfs::status(&path, &files)).await
}

#[tauri::command]
/// Gives back the hooks of the repository's own that git-lfs left as they were.
async fn lfs_set_up(path: String) -> Result<Vec<String>> {
    blocking(move || lfs::set_up(&path)).await
}

#[tauri::command]
async fn lfs_track(path: String, files: lfs::Tracking) -> Result<Vec<String>> {
    blocking(move || lfs::track(&path, &files.patterns, &files.names, &files.stored)).await
}

#[tauri::command]
async fn lfs_untrack(path: String, pattern: String, file: String) -> Result<()> {
    blocking(move || lfs::untrack(&path, &pattern, &file)).await
}

#[tauri::command]
async fn lfs_download(path: String, id: String, channel: Channel<Progress>) -> Result<()> {
    tracked(id, channel, move || lfs::download(&path)).await
}

/// What the next commit has that is better in LFS.
#[tauri::command]
async fn large_files(path: String, loose: Vec<String>) -> Result<lfs::LargeFiles> {
    reading(path, move |path| lfs::large_files(path, &loose)).await
}

// --- Worktrees ---

#[tauri::command]
async fn worktrees(path: String) -> Result<Vec<trees::Tree>> {
    blocking(move || trees::list(&path)).await
}

#[tauri::command]
async fn worktree_add(path: String, folder: String, source: trees::Source) -> Result<trees::Created> {
    blocking(move || trees::create(&path, &folder, &source)).await
}

#[tauri::command(async)]
fn worktree_lock(path: String, folder: String, reason: String) -> Result<()> {
    trees::lock(&path, &folder, &reason)
}

#[tauri::command(async)]
fn worktree_unlock(path: String, folder: String) -> Result<()> {
    trees::unlock(&path, &folder)
}

#[tauri::command]
async fn worktree_move(path: String, folder: String, to: String) -> Result<String> {
    blocking(move || trees::relocate(&path, &folder, &to)).await
}

/// What would be lost with these worktrees. Removing them or cleaning them up needs its fingerprint.
#[tauri::command]
async fn worktree_loss(path: String, folders: Vec<String>) -> Result<trees::Loss> {
    reading(path, move |path| trees::loss(path, &folders)).await
}

#[tauri::command]
async fn worktree_remove(path: String, folder: String, seen: String) -> Result<Option<Error>> {
    blocking(move || trees::remove(&path, &folder, &seen)).await
}

#[tauri::command]
async fn worktree_prune(path: String, folders: Vec<String>, seen: String) -> Result<()> {
    blocking(move || trees::prune(&path, &folders, &seen)).await
}

// --- Pull requests ---

/// The open pull requests of the repository in GitHub or GitLab.
#[tauri::command]
async fn pull_requests(forge: Forge) -> Result<forge::PullList> {
    blocking(move || Cli::new(forge)?.list()).await
}

#[tauri::command]
async fn pull_request(forge: Forge, number: u64) -> Result<forge::PullDetail> {
    blocking(move || Cli::new(forge)?.detail(number)).await
}

#[tauri::command]
async fn pull_request_checkout(path: String, forge: Forge, number: u64, name: String, remote: Option<String>, id: String, channel: Channel<Progress>) -> Result<Follow> {
    tracked(id, channel, move || {
        let cli = Cli::new(forge)?;
        following(&path, || recorded(&path, Action::CheckoutPull { number }, || cli.checkout(&path, number, &name, remote.as_deref())))
    })
    .await
}

#[tauri::command]
async fn pull_request_create(forge: Forge, pull: forge::NewPull) -> Result<forge::Created> {
    blocking(move || Cli::new(forge)?.create(&pull)).await
}

/// Merge it on the server. `sha` is the commit the user saw as its last one.
#[tauri::command]
async fn pull_request_merge(forge: Forge, number: u64, method: forge::Method, sha: String) -> Result<()> {
    blocking(move || Cli::new(forge)?.merge(number, method, &sha)).await
}

/// The last action that can be undone, if any.
#[tauri::command(async)]
fn undo_last(path: String) -> Result<Option<undo::UndoInfo>> {
    undo::last(&path)
}

#[tauri::command]
async fn undo_run(path: String, id: u64) -> Result<Follow> {
    blocking(move || following(&path, || undo::undo(&path, id))).await
}

/// Whether discarding these files could be undone.
#[tauri::command(async)]
fn can_restore(path: String, files: Vec<String>) -> Result<bool> {
    undo::can_restore(&path, &files)
}

/// Whether something that is about to be done could be undone.
#[tauri::command]
async fn can_undo(path: String, planned: undo::Planned) -> Result<bool> {
    blocking(move || undo::can_undo(&path, planned)).await
}

#[tauri::command]
async fn reflog(path: String, limit: Option<usize>) -> Result<Vec<undo::ReflogEntry>> {
    blocking(move || undo::reflog(&path, limit.unwrap_or(500))).await
}

/// Look for commits in the whole history. The results come with `search_next`.
#[tauri::command]
async fn search_start(path: String, query: search::Query) -> Result<u64> {
    blocking(move || search::start(&path, &query)).await
}

#[tauri::command]
async fn search_next(id: u64) -> Result<search::Found> {
    blocking(move || search::next(id)).await
}

#[tauri::command(async)]
fn search_cancel(id: u64) {
    search::cancel(id)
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
        cancel,
        repo_info,
        commit_log,
        commit_places,
        refs_state,
        commit_detail,
        working_status,
        file_diff,
        file_sides,
        file_image,
        compare,
        older_first,
        stash_list,
        stash_detail,
        restore_file,
        file_changed,
        head_message,
        stage,
        stage_all,
        ignore_path,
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
        move_branch,
        merge_preview,
        rebase_preview,
        move_preview,
        merge,
        rebase,
        cherry_pick,
        revert,
        reset,
        sequence,
        has_resolved,
        resolve,
        conflict_load,
        conflict_save,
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
        lfs_status,
        lfs_set_up,
        lfs_track,
        lfs_untrack,
        lfs_download,
        large_files,
        worktrees,
        worktree_add,
        worktree_lock,
        worktree_unlock,
        worktree_move,
        worktree_loss,
        worktree_remove,
        worktree_prune,
        pull_requests,
        pull_request,
        pull_request_checkout,
        pull_request_create,
        pull_request_merge,
        undo_last,
        undo_run,
        can_restore,
        can_undo,
        reflog,
        search_start,
        search_next,
        search_cancel,
    ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env::warm_up();
    // What a GitOpen that crashed may have left.
    std::thread::spawn(|| preview::sweep(false));
    with_commands(tauri::Builder::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_, event| {
            if let tauri::RunEvent::Exit = event {
                preview::sweep(true);
            }
        });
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
