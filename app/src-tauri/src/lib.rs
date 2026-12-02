mod commands;
mod docker_freellmapi;
mod document_import;
mod state;

use state::AppState;
use tauri::Manager;

#[cfg(desktop)]
use tauri::Emitter;

#[cfg(desktop)]
fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg(desktop)]
fn setup_desktop_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item =
        MenuItem::with_id(app, "tray_show", "Afficher voice2Notes", true, None::<&str>)?;
    let record_item = MenuItem::with_id(
        app,
        "tray_toggle_record",
        "Démarrer / Arrêter la dictée (Ctrl+Shift+Espace)",
        true,
        None::<&str>,
    )?;
    let vault_item = MenuItem::with_id(
        app,
        "tray_open_vault",
        "Ouvrir le dossier du vault",
        true,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "tray_quit", "Quitter voice2Notes", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&show_item, &record_item, &vault_item, &sep, &quit_item],
    )?;

    let mut tray_builder = TrayIconBuilder::with_id("voice2notes-tray")
        .tooltip("voice2Notes — Dictaphone & Notes Git")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => focus_main_window(app),
            "tray_toggle_record" => {
                focus_main_window(app);
                let _ = app.emit("voice2notes://toggle-dictation", ());
            }
            "tray_open_vault" => {
                let state = app.state::<AppState>();
                let vault_path = state.current_config().vault_path;
                let _ = commands::open_directory_in_os(std::path::Path::new(&vault_path));
            }
            "tray_quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray_builder = tray_builder.icon(icon.clone());
    }

    let _ = tray_builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_voice::init());

    #[cfg(desktop)]
    {
        use tauri_plugin_global_shortcut::{
            Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
        };

        let toggle_shortcut =
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
        builder = builder.plugin(tauri_plugin_dialog::init()).plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if shortcut == &toggle_shortcut && event.state() == ShortcutState::Pressed {
                        focus_main_window(app);
                        let _ = app.emit("voice2notes://toggle-dictation", ());
                    }
                })
                .build(),
        );

        let reg_shortcut = toggle_shortcut;
        builder = builder
            .setup(move |app| {
                let data_dir = app
                    .path()
                    .app_data_dir()
                    .map_err(|e| format!("impossible de résoudre app_data_dir : {e}"))?;
                let app_state = AppState::load_or_init(&data_dir)?;
                app.manage(app_state);
                // Enregistre le raccourci global Ctrl+Shift+Space sans faire échouer le démarrage
                // si le gestionnaire de fenêtres (ex. Wayland headless) le refuse.
                let _ = app.global_shortcut().register(reg_shortcut);
                if let Err(err) = setup_desktop_tray(app) {
                    eprintln!("tray icon indisponible : {err}");
                }
                Ok(())
            })
            .on_window_event(|window, event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let minimize = window
                        .app_handle()
                        .try_state::<AppState>()
                        .is_some_and(|st| st.current_config().desktop.minimize_to_tray);
                    if minimize {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            });
    }

    #[cfg(not(desktop))]
    {
        builder = builder.setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("impossible de résoudre app_data_dir : {e}"))?;
            let app_state = AppState::load_or_init(&data_dir)?;
            app.manage(app_state);
            Ok(())
        });
    }

    builder
        .invoke_handler(tauri::generate_handler![
            commands::get_app_status,
            commands::get_config,
            commands::save_config,
            commands::probe_llm_instances,
            commands::probe_single_llm_source,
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
            commands::vault_read_audio_file,
            commands::sync_now,
            commands::sync_source,
            commands::sync_download_source,
            commands::sync_to_source_of_truth,
            commands::test_storage_source,
            commands::sync_list_conflicts,
            commands::sync_resolve_conflict,
            commands::sync_ai_merge_conflict,
            commands::workflow_list,
            commands::workflow_save,
            commands::workflow_delete,
            commands::workflow_run,
            commands::assistant_ask,
            commands::semantic_reindex,
            commands::semantic_search,
            commands::get_llm_usage,
            commands::reset_llm_usage,
            commands::save_temp_audio_capture,
            commands::discard_temp_audio_capture,
            commands::process_captured_recording_with_ai,
            commands::process_vault_audio_with_ai,
            commands::store_captured_recording,
            commands::open_vault_in_explorer,
            commands::pick_vault_folder,
            docker_freellmapi::docker_freellmapi_status,
            docker_freellmapi::docker_freellmapi_install,
            docker_freellmapi::docker_freellmapi_control,
            docker_freellmapi::docker_freellmapi_logs,
            docker_freellmapi::open_external_url,
            document_import::fetch_document_from_url,
            document_import::parse_uploaded_document,
        ])
        .run(tauri::generate_context!())
        .expect("erreur lors du lancement de l'application voice2Notes");
}
