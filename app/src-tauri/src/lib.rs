use serde::Serialize;
use voice2notes_llm_client::RouterAvailability;
use voice2notes_note_organizer::{parse_voice_utterance, UtteranceParseResult, VoiceCommandConfig};

#[derive(Debug, Serialize)]
pub struct AppStatus {
    pub version: String,
    pub platform: String,
    pub llm_status: RouterAvailability,
    pub sync_mode: String,
    pub inbox_count: usize,
}

#[tauri::command]
fn get_app_status() -> AppStatus {
    AppStatus {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        llm_status: RouterAvailability::PrimaryLocalReady,
        sync_mode: "git_remote".to_string(),
        inbox_count: 0,
    }
}

#[tauri::command]
fn parse_voice_utterance_preview(utterance: String, wake_word: String) -> UtteranceParseResult {
    let config = VoiceCommandConfig {
        wake_word,
        ..VoiceCommandConfig::default()
    };
    parse_voice_utterance(&utterance, &config)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_app_status,
            parse_voice_utterance_preview
        ])
        .run(tauri::generate_context!())
        .expect("erreur lors du lancement de l'application voice2Notes");
}
