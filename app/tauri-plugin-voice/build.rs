const COMMANDS: &[&str] = &[
    "start_listening",
    "stop_listening",
    "trigger_haptic",
    "get_recorder_status",
    "open_shortcut_settings",
    "speak_text",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
