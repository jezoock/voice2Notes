use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use voice2notes_git_vault::{GitAuthor, GitVault};
use voice2notes_llm_client::{FailoverRouterConfig, FreeLlmRouter, LlmUsageStore};
use voice2notes_note_organizer::{
    AgentConfig, ClassificationProposal, DictationSession, VoiceCommandConfig,
};
use voice2notes_sync_engine::SyncConfig;

const CONFIG_FILENAME: &str = "voice2notes-config.json";
const USAGE_FILENAME: &str = "llm-usage.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopSettings {
    #[serde(default = "default_minimize_to_tray")]
    pub minimize_to_tray: bool,
    /// Raccourci global déclenchant le dictaphone (ex. `"Ctrl+Shift+Space"`).
    #[serde(default = "default_dictaphone_shortcut")]
    pub dictaphone_shortcut: String,
}

fn default_minimize_to_tray() -> bool {
    true
}

pub fn default_dictaphone_shortcut() -> String {
    "Ctrl+Shift+Space".to_string()
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            minimize_to_tray: true,
            dictaphone_shortcut: default_dictaphone_shortcut(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    pub vault_path: String,
    pub git_author: GitAuthor,
    pub llm: FailoverRouterConfig,
    pub voice: VoiceCommandConfig,
    pub agent: AgentConfig,
    pub sync: SyncConfig,
    #[serde(default)]
    pub desktop: DesktopSettings,
}

impl AppConfig {
    pub fn default_for_data_dir(data_dir: &Path) -> Self {
        let vault_path = data_dir.join("vault").to_string_lossy().to_string();
        Self {
            vault_path,
            git_author: GitAuthor::default(),
            llm: FailoverRouterConfig::default(),
            voice: VoiceCommandConfig::default(),
            agent: AgentConfig::default(),
            sync: SyncConfig::default(),
            desktop: DesktopSettings::default(),
        }
    }
}

/// Convertit les anciens champs `primary_local` / `backup_server` en sources ordonnées
/// (`external_sources`). Retourne `true` si la configuration a été modifiée.
fn migrate_legacy_llm_endpoints(config: &mut AppConfig) -> bool {
    use voice2notes_llm_client::ExternalLlmSource;
    let mut changed = false;
    let default_local = voice2notes_llm_client::FreeLlmInstanceConfig::default_phone_local();
    let mut legacy = Vec::new();
    {
        let p = &config.llm.primary_local;
        if p.enabled {
            let is_untouched_default =
                p.base_url == default_local.base_url && p.api_key.trim().is_empty();
            if !p.base_url.trim().is_empty() && !is_untouched_default {
                legacy.push(("legacy-primary", "FreeLLMAPI (local)", p.clone()));
            }
        }
    }
    if let Some(b) = config.llm.backup_server.as_ref() {
        if b.enabled && !b.base_url.trim().is_empty() {
            legacy.push(("legacy-backup", "FreeLLMAPI (backup)", b.clone()));
        }
    }
    if config.llm.primary_local.enabled {
        config.llm.primary_local.enabled = false;
        changed = true;
    }
    if config.llm.backup_server.take().is_some() {
        changed = true;
    }
    for (index, (id, name, inst)) in legacy.into_iter().enumerate() {
        config.llm.external_sources.insert(
            index,
            ExternalLlmSource {
                id: id.to_string(),
                name: name.to_string(),
                kind: voice2notes_llm_client::LlmSourceKind::HttpApi,
                base_url: inst.base_url,
                api_key: inst.api_key,
                model_override: None,
                preferred_models: Vec::new(),
                plugin_id: None,
                cli_binary: None,
                cli_args: Vec::new(),
                cli_model_flag: None,
                cli_version_args: Vec::new(),
                cli_stdin: true,
                enabled: true,
                timeout_ms: inst.timeout_ms.max(8_000),
            },
        );
    }
    changed
}

pub struct AppState {
    data_dir: PathBuf,
    config_path: PathBuf,
    pub config: Mutex<AppConfig>,
    pub active_session: Mutex<Option<DictationSession>>,
    pub pending_proposals: Mutex<Vec<ClassificationProposal>>,
    pub usage_store: Arc<LlmUsageStore>,
}

impl AppState {
    pub fn load_or_init(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("impossible de créer app_data_dir : {e}"))?;
        let config_path = data_dir.join(CONFIG_FILENAME);

        let mut config = if config_path.is_file() {
            let raw = fs::read_to_string(&config_path)
                .map_err(|e| format!("lecture config impossible : {e}"))?;
            serde_json::from_str::<AppConfig>(&raw)
                .unwrap_or_else(|_| AppConfig::default_for_data_dir(data_dir))
        } else {
            let defaults = AppConfig::default_for_data_dir(data_dir);
            let serialized = serde_json::to_string_pretty(&defaults)
                .map_err(|e| format!("sérialisation config : {e}"))?;
            fs::write(&config_path, serialized)
                .map_err(|e| format!("écriture config impossible : {e}"))?;
            defaults
        };

        if migrate_legacy_llm_endpoints(&mut config) {
            if let Ok(serialized) = serde_json::to_string_pretty(&config) {
                let _ = fs::write(&config_path, serialized);
            }
        }

        // Initialise immédiatement le dépôt Git Markdown s'il n'existe pas encore.
        GitVault::init_or_open(&config.vault_path, config.git_author.clone())
            .map_err(|e| format!("initialisation GitVault impossible : {e}"))?;

        let usage_store = Arc::new(LlmUsageStore::load_or_new(data_dir.join(USAGE_FILENAME)));

        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            config_path,
            config: Mutex::new(config),
            active_session: Mutex::new(None),
            pending_proposals: Mutex::new(Vec::new()),
            usage_store,
        })
    }

    pub fn captures_dir(&self) -> PathBuf {
        self.data_dir.join("captures")
    }

    pub fn plugins_dir(&self) -> PathBuf {
        self.data_dir.join("plugins")
    }

    pub fn freellmapi_dir(&self) -> PathBuf {
        self.data_dir.join("freellmapi")
    }

    pub fn current_config(&self) -> AppConfig {
        self.config.lock().expect("config mutex").clone()
    }

    pub fn update_config(&self, new_config: AppConfig) -> Result<AppConfig, String> {
        // S'assure que le vault cible est valide et initialisé avant de sauvegarder.
        GitVault::init_or_open(&new_config.vault_path, new_config.git_author.clone())
            .map_err(|e| format!("vault invalide : {e}"))?;

        let serialized = serde_json::to_string_pretty(&new_config)
            .map_err(|e| format!("sérialisation config : {e}"))?;
        fs::write(&self.config_path, serialized)
            .map_err(|e| format!("sauvegarde config impossible : {e}"))?;

        let mut guard = self.config.lock().expect("config mutex");
        *guard = new_config.clone();
        Ok(new_config)
    }

    pub fn open_vault(&self) -> Result<GitVault, String> {
        let cfg = self.current_config();
        GitVault::init_or_open(&cfg.vault_path, cfg.git_author)
            .map_err(|e| format!("ouverture GitVault : {e}"))
    }

    pub fn build_router(&self) -> Result<FreeLlmRouter, String> {
        let cfg = self.current_config();
        FreeLlmRouter::new(cfg.llm)
            .map(|r| r.with_usage_store(Arc::clone(&self.usage_store)))
            .map_err(|e| format!("initialisation FreeLlmRouter : {e}"))
    }
}
