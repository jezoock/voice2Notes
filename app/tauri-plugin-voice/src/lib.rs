//! Plugin Tauri v2 `voice` fournissant l'accès natif Android au mode dictaphone
//! en arrière-plan (`ForegroundService` micro), STT continu, retours haptiques et
//! déclencheurs rapides (Assistant par défaut, Intent double-Power, Quick Settings
//! Tile, Widget 1x1 et service d'accessibilité boutons Volume).

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

pub use error::{Error, Result};
pub use models::*;

#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;

mod commands;
mod error;
mod models;

#[cfg(desktop)]
use desktop::Voice;
#[cfg(mobile)]
use mobile::Voice;

pub trait VoiceExt<R: Runtime> {
    fn voice(&self) -> &Voice<R>;
}

impl<R: Runtime, T: Manager<R>> VoiceExt<R> for T {
    fn voice(&self) -> &Voice<R> {
        self.state::<Voice<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("voice")
        .invoke_handler(tauri::generate_handler![
            commands::start_listening,
            commands::stop_listening,
            commands::trigger_haptic,
            commands::get_recorder_status,
            commands::open_shortcut_settings,
            commands::speak_text,
            commands::install_apk,
        ])
        .setup(|app, api| {
            #[cfg(mobile)]
            let voice = mobile::init(app, api)?;
            #[cfg(desktop)]
            let voice = desktop::init(app, api)?;
            app.manage(voice);
            Ok(())
        })
        .build()
}
