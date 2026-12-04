use crate::models::{
    AckResponse, HapticRequest, OpenShortcutSettingsRequest, RecorderStatus, StartListeningRequest,
    StopListeningResponse,
};
use crate::{Result, VoiceExt};
use tauri::{command, AppHandle, Runtime};

#[command]
pub(crate) async fn start_listening<R: Runtime>(
    app: AppHandle<R>,
    payload: StartListeningRequest,
) -> Result<RecorderStatus> {
    app.voice().start_listening(payload)
}

#[command]
pub(crate) async fn stop_listening<R: Runtime>(app: AppHandle<R>) -> Result<StopListeningResponse> {
    app.voice().stop_listening()
}

#[command]
pub(crate) async fn trigger_haptic<R: Runtime>(
    app: AppHandle<R>,
    payload: HapticRequest,
) -> Result<AckResponse> {
    app.voice().trigger_haptic(payload)
}

#[command]
pub(crate) async fn get_recorder_status<R: Runtime>(app: AppHandle<R>) -> Result<RecorderStatus> {
    app.voice().get_recorder_status()
}

#[command]
pub(crate) async fn open_shortcut_settings<R: Runtime>(
    app: AppHandle<R>,
    payload: OpenShortcutSettingsRequest,
) -> Result<AckResponse> {
    app.voice().open_shortcut_settings(payload)
}

#[command]
pub(crate) async fn speak_text<R: Runtime>(
    app: AppHandle<R>,
    payload: crate::models::SpeakTextRequest,
) -> Result<AckResponse> {
    app.voice().speak_text(payload)
}

#[command]
pub(crate) async fn install_apk<R: Runtime>(
    app: AppHandle<R>,
    payload: crate::models::InstallApkRequest,
) -> Result<AckResponse> {
    app.voice().install_apk(payload)
}
