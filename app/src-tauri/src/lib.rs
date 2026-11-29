mod commands;
mod state;

use state::AppState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_voice::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("impossible de résoudre app_data_dir : {e}"))?;
            let app_state = AppState::load_or_init(&data_dir)?;
            app.manage(app_state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_status,
            commands::get_config,
            commands::save_config,
            commands::probe_llm_instances,
            commands::parse_voice_utterance_preview,
            commands::start_dictation_session,
            commands::feed_dictation_utterance,
            commands::finish_and_organize_session,
            commands::finish_and_organize_with_audio,
            commands::process_inbox_drafts,
            commands::list_pending_proposals,
            commands::preview_edited_proposal,
            commands::approve_proposal,
            commands::reject_proposal,
            commands::vault_list_dir,
            commands::vault_list_tree,
            commands::vault_create_dir,
            commands::vault_read_note,
            commands::vault_create_note,
            commands::vault_update_note,
            commands::vault_rename_or_move,
            commands::vault_delete_entry,
            commands::vault_search,
            commands::vault_file_history,
            commands::vault_commit_diff,
            commands::vault_restore_note,
        ])
        .run(tauri::generate_context!())
        .expect("erreur lors du lancement de l'application voice2Notes");
}
