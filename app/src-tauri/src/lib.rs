mod commands;
mod docker_freellmapi;
mod document_import;
mod plugins;
mod state;
mod updater;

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
fn parse_desktop_shortcut(raw: &str) -> Result<tauri_plugin_global_shortcut::Shortcut, String> {
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("raccourci vide".to_string());
    }
    let mut mods = Modifiers::empty();
    let mut key_code: Option<Code> = None;

    for part in trimmed.split('+').map(str::trim).filter(|p| !p.is_empty()) {
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => mods |= Modifiers::CONTROL,
            "shift" | "maj" => mods |= Modifiers::SHIFT,
            "alt" | "option" => mods |= Modifiers::ALT,
            "super" | "meta" | "cmd" | "win" => mods |= Modifiers::SUPER,
            other => {
                let code = match other {
                    "space" | "espace" => Code::Space,
                    "enter" | "return" => Code::Enter,
                    "tab" => Code::Tab,
                    "escape" | "esc" => Code::Escape,
                    "a" => Code::KeyA,
                    "b" => Code::KeyB,
                    "c" => Code::KeyC,
                    "d" => Code::KeyD,
                    "e" => Code::KeyE,
                    "f" => Code::KeyF,
                    "g" => Code::KeyG,
                    "h" => Code::KeyH,
                    "i" => Code::KeyI,
                    "j" => Code::KeyJ,
                    "k" => Code::KeyK,
                    "l" => Code::KeyL,
                    "m" => Code::KeyM,
                    "n" => Code::KeyN,
                    "o" => Code::KeyO,
                    "p" => Code::KeyP,
                    "q" => Code::KeyQ,
                    "r" => Code::KeyR,
                    "s" => Code::KeyS,
                    "t" => Code::KeyT,
                    "u" => Code::KeyU,
                    "v" => Code::KeyV,
                    "w" => Code::KeyW,
                    "x" => Code::KeyX,
                    "y" => Code::KeyY,
                    "z" => Code::KeyZ,
                    "0" => Code::Digit0,
                    "1" => Code::Digit1,
                    "2" => Code::Digit2,
                    "3" => Code::Digit3,
                    "4" => Code::Digit4,
                    "5" => Code::Digit5,
                    "6" => Code::Digit6,
                    "7" => Code::Digit7,
                    "8" => Code::Digit8,
                    "9" => Code::Digit9,
                    "f1" => Code::F1,
                    "f2" => Code::F2,
                    "f3" => Code::F3,
                    "f4" => Code::F4,
                    "f5" => Code::F5,
                    "f6" => Code::F6,
                    "f7" => Code::F7,
                    "f8" => Code::F8,
                    "f9" => Code::F9,
                    "f10" => Code::F10,
                    "f11" => Code::F11,
                    "f12" => Code::F12,
                    _ => return Err(format!("touche non supportée dans le raccourci : {part}")),
                };
                key_code = Some(code);
            }
        }
    }

    let code = key_code.ok_or_else(|| "aucune touche principale dans le raccourci".to_string())?;
    let opt_mods = if mods.is_empty() { None } else { Some(mods) };
    Ok(Shortcut::new(opt_mods, code))
}

#[cfg(desktop)]
pub fn apply_dictaphone_shortcut(app: &tauri::AppHandle, raw: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    let _ = app.global_shortcut().unregister_all();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let shortcut = parse_desktop_shortcut(trimmed)?;
    if let Err(err) = app.global_shortcut().register(shortcut) {
        eprintln!("raccourci global « {trimmed} » non enregistré par l'OS : {err}");
    }
    Ok(())
}

#[cfg(desktop)]
fn setup_desktop_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item =
        MenuItem::with_id(app, "tray_show", "Afficher voice2Notes", true, None::<&str>)?;
    let shortcut_label = app
        .try_state::<AppState>()
        .map(|st| st.current_config().desktop.dictaphone_shortcut)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(state::default_dictaphone_shortcut);
    let record_item = MenuItem::with_id(
        app,
        "tray_toggle_record",
        format!("Démarrer / Arrêter la dictée ({shortcut_label})"),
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
        use tauri_plugin_global_shortcut::ShortcutState;

        builder = builder.plugin(tauri_plugin_dialog::init()).plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        focus_main_window(app);
                        let _ = app.emit("voice2notes://toggle-dictation", ());
                    }
                })
                .build(),
        );

        builder = builder
            .setup(move |app| {
                let data_dir = app
                    .path()
                    .app_data_dir()
                    .map_err(|e| format!("impossible de résoudre app_data_dir : {e}"))?;
                let app_state = AppState::load_or_init(&data_dir)?;
                let shortcut_cfg = app_state.current_config().desktop.dictaphone_shortcut;
                app.manage(app_state);
                let _ = apply_dictaphone_shortcut(app.handle(), &shortcut_cfg);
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
            commands::check_app_update,
            commands::install_app_update,
            commands::plugins_get_overview,
            commands::plugins_install,
            commands::plugins_uninstall,
            commands::plugins_update_config,
            commands::plugins_test,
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
