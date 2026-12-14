mod git;
mod graph;

// Commands run off the main thread (`async`), so a large repo never freezes the window.

#[tauri::command(async)]
fn repo_info(path: String) -> git::Result<git::RepoInfo> {
    git::repo_info(&path)
}

#[tauri::command(async)]
fn commit_log(path: String, limit: Option<usize>) -> git::Result<git::CommitLog> {
    git::commit_log(&path, limit.unwrap_or(5000))
}

#[tauri::command(async)]
fn commit_detail(path: String, id: String) -> git::Result<git::CommitDetail> {
    git::commit_detail(&path, &id)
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
        .invoke_handler(tauri::generate_handler![repo_info, commit_log, commit_detail, initial_path])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
