use crate::models::{
    AckResponse, HapticRequest, OpenShortcutSettingsRequest, RecorderStatus, StartListeningRequest,
    StopListeningResponse,
};
use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

pub fn init<R: Runtime, C: DeserializeOwned>(
    app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> crate::Result<Voice<R>> {
    Ok(Voice { _app: app.clone() })
}

/// Implémentation Desktop (stub léger en Phase 1 ; sera remplacée par la capture
/// micro native + raccourci global clavier en Phase 3).
pub struct Voice<R: Runtime> {
    _app: AppHandle<R>,
}

impl<R: Runtime> Voice<R> {
    pub fn start_listening(
        &self,
        _payload: StartListeningRequest,
    ) -> crate::Result<RecorderStatus> {
        Ok(RecorderStatus {
            listening: false,
            audio_file_path: None,
            permission_granted: false,
            platform_supported: false,
        })
    }

    pub fn stop_listening(&self) -> crate::Result<StopListeningResponse> {
        Ok(StopListeningResponse::default())
    }

    pub fn trigger_haptic(&self, _payload: HapticRequest) -> crate::Result<AckResponse> {
        Ok(AckResponse { ok: false })
    }

    pub fn get_recorder_status(&self) -> crate::Result<RecorderStatus> {
        Ok(RecorderStatus {
            listening: false,
            audio_file_path: None,
            permission_granted: false,
            platform_supported: false,
        })
    }

    pub fn open_shortcut_settings(
        &self,
        _payload: OpenShortcutSettingsRequest,
    ) -> crate::Result<AckResponse> {
        Ok(AckResponse { ok: false })
    }

    pub fn speak_text(
        &self,
        _payload: crate::models::SpeakTextRequest,
    ) -> crate::Result<AckResponse> {
        Ok(AckResponse { ok: false })
    }

    pub fn install_apk(
        &self,
        _payload: crate::models::InstallApkRequest,
    ) -> crate::Result<AckResponse> {
        Ok(AckResponse { ok: false })
    }
}
