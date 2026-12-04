use crate::models::{
    AckResponse, HapticRequest, OpenShortcutSettingsRequest, RecorderStatus, StartListeningRequest,
    StopListeningResponse,
};
use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.jezoock.voice2notes.voice";

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> crate::Result<Voice<R>> {
    #[cfg(target_os = "android")]
    let handle = api.register_android_plugin(PLUGIN_IDENTIFIER, "VoiceRecorderPlugin")?;
    #[cfg(not(target_os = "android"))]
    return Err(crate::Error::UnsupportedPlatform(
        "seul Android est supporté en Phase 1".to_string(),
    ));
    #[cfg(target_os = "android")]
    Ok(Voice(handle))
}

/// Pont vers le plugin natif Kotlin `VoiceRecorderPlugin` sur Android.
pub struct Voice<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Voice<R> {
    pub fn start_listening(&self, payload: StartListeningRequest) -> crate::Result<RecorderStatus> {
        self.0
            .run_mobile_plugin("startListening", payload)
            .map_err(Into::into)
    }

    pub fn stop_listening(&self) -> crate::Result<StopListeningResponse> {
        self.0
            .run_mobile_plugin("stopListening", ())
            .map_err(Into::into)
    }

    pub fn trigger_haptic(&self, payload: HapticRequest) -> crate::Result<AckResponse> {
        self.0
            .run_mobile_plugin("triggerHaptic", payload)
            .map_err(Into::into)
    }

    pub fn get_recorder_status(&self) -> crate::Result<RecorderStatus> {
        self.0
            .run_mobile_plugin("getRecorderStatus", ())
            .map_err(Into::into)
    }

    pub fn open_shortcut_settings(
        &self,
        payload: OpenShortcutSettingsRequest,
    ) -> crate::Result<AckResponse> {
        self.0
            .run_mobile_plugin("openShortcutSettings", payload)
            .map_err(Into::into)
    }

    pub fn speak_text(
        &self,
        payload: crate::models::SpeakTextRequest,
    ) -> crate::Result<AckResponse> {
        self.0
            .run_mobile_plugin("speakText", payload)
            .map_err(Into::into)
    }

    pub fn install_apk(
        &self,
        payload: crate::models::InstallApkRequest,
    ) -> crate::Result<AckResponse> {
        self.0
            .run_mobile_plugin("installApk", payload)
            .map_err(Into::into)
    }
}
