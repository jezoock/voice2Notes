//! Gestionnaire de plugins voice2Notes (téléchargement, installation, configuration, test et désinstallation).
//!
//! Les plugins installés sont stockés dans `<app_data_dir>/plugins/<id>/plugin.json` (+ `meta.json`).
//! Les plugins de catégorie `"llm_cli"` (Antigravity, Gemini CLI, Claude CLI, Claude Code, OpenCode
//! ou tout plugin CLI installé par URL) sont automatiquement synchronisés comme sources IA dans la
//! chaîne ordonnée de `AppConfig.llm.external_sources`.

use crate::state::AppState;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use voice2notes_llm_client::{
    probe_cli, CliRuntimeConfig, ExternalLlmSource, InstanceDiagnostic, LlmSourceKind,
};

const REMOTE_REGISTRY_URL: &str =
    "https://raw.githubusercontent.com/jezoock/voice2Notes/main/plugins/registry.json";

const EMBEDDED_REGISTRY_JSON: &str = include_str!("../../../plugins/registry.json");

fn embedded_manifest_json(id: &str) -> Option<&'static str> {
    match id {
        "cli-antigravity" => Some(include_str!("../../../plugins/cli-antigravity/plugin.json")),
        "cli-gemini" => Some(include_str!("../../../plugins/cli-gemini/plugin.json")),
        "cli-claude" => Some(include_str!("../../../plugins/cli-claude/plugin.json")),
        "cli-claude-code" => Some(include_str!("../../../plugins/cli-claude-code/plugin.json")),
        "cli-opencode" => Some(include_str!("../../../plugins/cli-opencode/plugin.json")),
        _ => None,
    }
}

fn default_true() -> bool {
    true
}

fn default_cli_timeout_ms() -> u64 {
    90_000
}

fn default_category() -> String {
    "llm_cli".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliPluginSpec {
    pub binary: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub model_flag: Option<String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default = "default_true")]
    pub pass_prompt_via_stdin: bool,
    #[serde(default)]
    pub default_model: String,
    #[serde(default = "default_cli_timeout_ms")]
    pub timeout_ms: u64,
}

impl CliPluginSpec {
    pub fn to_runtime(&self) -> CliRuntimeConfig {
        CliRuntimeConfig {
            binary: self.binary.clone(),
            args: self.args.clone(),
            model_flag: self.model_flag.clone(),
            version_args: self.version_args.clone(),
            pass_prompt_via_stdin: self.pass_prompt_via_stdin,
            timeout_ms: self.timeout_ms.max(30_000),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_category")]
    pub category: String,
    #[serde(default)]
    pub install_hint: Option<String>,
    #[serde(default)]
    pub cli: Option<CliPluginSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PluginMeta {
    enabled: bool,
    installed_at: String,
    #[serde(default)]
    source_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InstalledPlugin {
    pub manifest: PluginManifest,
    pub enabled: bool,
    pub installed_at: String,
    pub source_url: Option<String>,
    pub linked_source_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct RegistryFile {
    #[serde(default)]
    plugins: Vec<RegistryRawEntry>,
}

#[derive(Debug, Clone, Deserialize)]
struct RegistryRawEntry {
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    description: String,
    #[serde(default = "default_category")]
    category: String,
    #[serde(default)]
    manifest_url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PluginCatalogEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub category: String,
    pub manifest_url: String,
    pub installed: bool,
    pub installed_version: Option<String>,
    pub install_hint: Option<String>,
    pub default_binary: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PluginsOverview {
    pub installed: Vec<InstalledPlugin>,
    pub catalog: Vec<PluginCatalogEntry>,
    pub registry_online: bool,
}

fn validate_plugin_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("identifiant de plugin invalide (1 à 64 caractères requis)".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!(
            "identifiant de plugin invalide « {trimmed} » (lettres, chiffres, '-' et '_' uniquement)"
        ));
    }
    Ok(())
}

fn now_iso_stub() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

fn build_http_client(timeout_secs: u64) -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("voice2Notes/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("client HTTP indisponible : {e}"))
}

fn plugin_dir(root: &Path, id: &str) -> PathBuf {
    root.join(id)
}

fn read_installed_plugins_map(state: &AppState) -> HashMap<String, InstalledPlugin> {
    let root = state.plugins_dir();
    let cfg = state.current_config();
    let mut map = HashMap::new();
    let Ok(entries) = fs::read_dir(&root) else {
        return map;
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let manifest_path = dir.join("plugin.json");
        let Ok(raw_manifest) = fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(manifest) = serde_json::from_str::<PluginManifest>(&raw_manifest) else {
            continue;
        };
        let meta_path = dir.join("meta.json");
        let meta = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|s| serde_json::from_str::<PluginMeta>(&s).ok())
            .unwrap_or_else(|| PluginMeta {
                enabled: true,
                installed_at: String::new(),
                source_url: None,
            });
        let linked_source_id = cfg
            .llm
            .external_sources
            .iter()
            .find(|s| s.plugin_id.as_deref() == Some(manifest.id.as_str()))
            .map(|s| s.id.clone());

        map.insert(
            manifest.id.clone(),
            InstalledPlugin {
                manifest,
                enabled: meta.enabled,
                installed_at: meta.installed_at,
                source_url: meta.source_url,
                linked_source_id,
            },
        );
    }
    map
}

fn sync_cli_plugin_to_sources(
    state: &AppState,
    manifest: &PluginManifest,
    enabled: bool,
) -> Result<(), String> {
    let Some(cli) = &manifest.cli else {
        return Ok(());
    };
    let mut cfg = state.current_config();
    let source_id = format!("plugin-{}", manifest.id);
    let model_override = if cli.default_model.trim().is_empty() {
        None
    } else {
        Some(cli.default_model.trim().to_string())
    };

    if let Some(existing) = cfg
        .llm
        .external_sources
        .iter_mut()
        .find(|s| s.plugin_id.as_deref() == Some(manifest.id.as_str()) || s.id == source_id)
    {
        existing.name = manifest.name.clone();
        existing.kind = LlmSourceKind::CliPlugin;
        existing.plugin_id = Some(manifest.id.clone());
        existing.cli_binary = Some(cli.binary.clone());
        existing.cli_args = cli.args.clone();
        existing.cli_model_flag = cli.model_flag.clone();
        existing.cli_version_args = cli.version_args.clone();
        existing.cli_stdin = cli.pass_prompt_via_stdin;
        existing.enabled = enabled;
        existing.timeout_ms = cli.timeout_ms.max(30_000);
        existing.model_override = model_override;
    } else {
        cfg.llm.external_sources.push(ExternalLlmSource {
            id: source_id,
            name: manifest.name.clone(),
            kind: LlmSourceKind::CliPlugin,
            base_url: String::new(),
            api_key: String::new(),
            model_override,
            preferred_models: Vec::new(),
            plugin_id: Some(manifest.id.clone()),
            cli_binary: Some(cli.binary.clone()),
            cli_args: cli.args.clone(),
            cli_model_flag: cli.model_flag.clone(),
            cli_version_args: cli.version_args.clone(),
            cli_stdin: cli.pass_prompt_via_stdin,
            enabled,
            timeout_ms: cli.timeout_ms.max(30_000),
        });
    }

    let _ = state.update_config(cfg)?;
    Ok(())
}

fn remove_cli_plugin_from_sources(state: &AppState, plugin_id: &str) -> Result<(), String> {
    let mut cfg = state.current_config();
    let expected_id = format!("plugin-{plugin_id}");
    let before = cfg.llm.external_sources.len();
    cfg.llm
        .external_sources
        .retain(|s| s.plugin_id.as_deref() != Some(plugin_id) && s.id != expected_id);
    if cfg.llm.external_sources.len() != before {
        let _ = state.update_config(cfg)?;
    }
    Ok(())
}

async fn fetch_registry() -> (RegistryFile, bool) {
    if let Ok(client) = build_http_client(8) {
        if let Ok(resp) = client.get(REMOTE_REGISTRY_URL).send().await {
            if resp.status().is_success() {
                if let Ok(body) = resp.text().await {
                    if let Ok(parsed) = serde_json::from_str::<RegistryFile>(&body) {
                        if !parsed.plugins.is_empty() {
                            return (parsed, true);
                        }
                    }
                }
            }
        }
    }
    let fallback =
        serde_json::from_str::<RegistryFile>(EMBEDDED_REGISTRY_JSON).unwrap_or(RegistryFile {
            plugins: Vec::new(),
        });
    (fallback, false)
}

pub async fn get_plugins_overview(state: &AppState) -> Result<PluginsOverview, String> {
    let (registry, registry_online) = fetch_registry().await;
    let installed_map = read_installed_plugins_map(state);

    let mut installed: Vec<InstalledPlugin> = installed_map.values().cloned().collect();
    installed.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));

    let catalog: Vec<PluginCatalogEntry> = registry
        .plugins
        .into_iter()
        .map(|entry| {
            let embedded = embedded_manifest_json(&entry.id)
                .and_then(|raw| serde_json::from_str::<PluginManifest>(raw).ok());
            let inst = installed_map.get(&entry.id);
            PluginCatalogEntry {
                id: entry.id,
                name: entry.name,
                version: entry.version,
                author: entry.author,
                description: entry.description,
                category: entry.category,
                manifest_url: entry.manifest_url,
                installed: inst.is_some(),
                installed_version: inst.map(|p| p.manifest.version.clone()),
                install_hint: embedded.as_ref().and_then(|m| m.install_hint.clone()),
                default_binary: embedded
                    .as_ref()
                    .and_then(|m| m.cli.as_ref().map(|c| c.binary.clone())),
            }
        })
        .collect();

    Ok(PluginsOverview {
        installed,
        catalog,
        registry_online,
    })
}

pub async fn install_plugin(
    state: &AppState,
    id_or_url: String,
) -> Result<InstalledPlugin, String> {
    let trimmed = id_or_url.trim();
    if trimmed.is_empty() {
        return Err("identifiant ou URL du plugin manquant".to_string());
    }

    let (manifest, source_url): (PluginManifest, Option<String>) =
        if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
            let client = build_http_client(20)?;
            let resp = client
                .get(trimmed)
                .send()
                .await
                .map_err(|e| format!("téléchargement du manifeste impossible : {e}"))?;
            if !resp.status().is_success() {
                return Err(format!(
                    "échec téléchargement manifeste (HTTP {})",
                    resp.status().as_u16()
                ));
            }
            let body = resp
                .text()
                .await
                .map_err(|e| format!("lecture manifeste impossible : {e}"))?;
            let parsed = serde_json::from_str::<PluginManifest>(&body)
                .map_err(|e| format!("manifeste plugin JSON invalide : {e}"))?;
            (parsed, Some(trimmed.to_string()))
        } else {
            validate_plugin_id(trimmed)?;
            let (registry, _) = fetch_registry().await;
            let remote_url = registry
                .plugins
                .iter()
                .find(|p| p.id == trimmed)
                .map(|p| p.manifest_url.clone())
                .filter(|u| !u.trim().is_empty());

            let mut downloaded: Option<PluginManifest> = None;
            if let Some(url) = &remote_url {
                if let Ok(client) = build_http_client(12) {
                    if let Ok(resp) = client.get(url).send().await {
                        if resp.status().is_success() {
                            if let Ok(body) = resp.text().await {
                                if let Ok(parsed) = serde_json::from_str::<PluginManifest>(&body) {
                                    downloaded = Some(parsed);
                                }
                            }
                        }
                    }
                }
            }

            let parsed = match downloaded {
                Some(m) => m,
                None => {
                    let raw = embedded_manifest_json(trimmed).ok_or_else(|| {
                        format!("plugin « {trimmed} » introuvable dans le catalogue")
                    })?;
                    serde_json::from_str::<PluginManifest>(raw)
                        .map_err(|e| format!("manifeste embarqué invalide : {e}"))?
                }
            };
            (parsed, remote_url)
        };

    validate_plugin_id(&manifest.id)?;

    let dir = plugin_dir(&state.plugins_dir(), &manifest.id);
    fs::create_dir_all(&dir).map_err(|e| format!("création dossier plugin impossible : {e}"))?;
    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("sérialisation manifeste : {e}"))?;
    fs::write(dir.join("plugin.json"), manifest_json)
        .map_err(|e| format!("écriture plugin.json : {e}"))?;

    let meta = PluginMeta {
        enabled: true,
        installed_at: now_iso_stub(),
        source_url: source_url.clone(),
    };
    let meta_json =
        serde_json::to_string_pretty(&meta).map_err(|e| format!("sérialisation meta : {e}"))?;
    fs::write(dir.join("meta.json"), meta_json).map_err(|e| format!("écriture meta.json : {e}"))?;

    sync_cli_plugin_to_sources(state, &manifest, true)?;

    let linked_source_id = if manifest.cli.is_some() {
        Some(format!("plugin-{}", manifest.id))
    } else {
        None
    };

    Ok(InstalledPlugin {
        manifest,
        enabled: true,
        installed_at: meta.installed_at,
        source_url,
        linked_source_id,
    })
}

pub fn uninstall_plugin(state: &AppState, plugin_id: &str) -> Result<(), String> {
    validate_plugin_id(plugin_id)?;
    let dir = plugin_dir(&state.plugins_dir(), plugin_id);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("suppression plugin impossible : {e}"))?;
    }
    remove_cli_plugin_from_sources(state, plugin_id)?;
    Ok(())
}

pub fn update_plugin_config(
    state: &AppState,
    plugin_id: &str,
    enabled: bool,
    cli: Option<CliPluginSpec>,
) -> Result<InstalledPlugin, String> {
    validate_plugin_id(plugin_id)?;
    let dir = plugin_dir(&state.plugins_dir(), plugin_id);
    let manifest_path = dir.join("plugin.json");
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("plugin « {plugin_id} » introuvable : {e}"))?;
    let mut manifest = serde_json::from_str::<PluginManifest>(&raw)
        .map_err(|e| format!("manifeste corrompu : {e}"))?;

    if let Some(updated_cli) = cli {
        manifest.cli = Some(updated_cli);
    }

    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("sérialisation manifeste : {e}"))?;
    fs::write(&manifest_path, manifest_json).map_err(|e| format!("écriture plugin.json : {e}"))?;

    let meta_path = dir.join("meta.json");
    let mut meta = fs::read_to_string(&meta_path)
        .ok()
        .and_then(|s| serde_json::from_str::<PluginMeta>(&s).ok())
        .unwrap_or_else(|| PluginMeta {
            enabled,
            installed_at: now_iso_stub(),
            source_url: None,
        });
    meta.enabled = enabled;
    let meta_json =
        serde_json::to_string_pretty(&meta).map_err(|e| format!("sérialisation meta : {e}"))?;
    fs::write(&meta_path, meta_json).map_err(|e| format!("écriture meta.json : {e}"))?;

    sync_cli_plugin_to_sources(state, &manifest, enabled)?;

    let linked_source_id = if manifest.cli.is_some() {
        Some(format!("plugin-{}", manifest.id))
    } else {
        None
    };

    Ok(InstalledPlugin {
        manifest,
        enabled,
        installed_at: meta.installed_at,
        source_url: meta.source_url,
        linked_source_id,
    })
}

pub async fn test_installed_plugin(
    state: &AppState,
    plugin_id: &str,
) -> Result<InstanceDiagnostic, String> {
    validate_plugin_id(plugin_id)?;
    let dir = plugin_dir(&state.plugins_dir(), plugin_id);
    let raw = fs::read_to_string(dir.join("plugin.json"))
        .map_err(|e| format!("plugin « {plugin_id} » introuvable : {e}"))?;
    let manifest = serde_json::from_str::<PluginManifest>(&raw)
        .map_err(|e| format!("manifeste invalide : {e}"))?;
    let cli = manifest
        .cli
        .ok_or_else(|| "ce plugin ne définit pas de commande CLI".to_string())?;
    Ok(probe_cli(&cli.to_runtime()).await)
}
