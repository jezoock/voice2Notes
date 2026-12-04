use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartListeningRequest {
    pub language: String,
    pub wake_word: String,
    #[serde(default = "default_record_audio")]
    pub record_audio_backup: bool,
    #[serde(default)]
    pub enable_live_stt: bool,
}

fn default_record_audio() -> bool {
    true
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecorderStatus {
    pub listening: bool,
    #[serde(default)]
    pub audio_file_path: Option<String>,
    pub permission_granted: bool,
    pub platform_supported: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopListeningResponse {
    #[serde(default)]
    pub audio_file_path: Option<String>,
    #[serde(default)]
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HapticRequest {
    /// `"short_single"`, `"double_short"`, `"double_micro"` ou `"medium_single"`.
    pub cue: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenShortcutSettingsRequest {
    /// `"assistant"` (appui Power) ou `"app_details"`.
    pub target: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AckResponse {
    pub ok: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeakTextRequest {
    pub text: String,
    pub language: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallApkRequest {
    pub apk_path: String,
}
