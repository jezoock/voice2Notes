use crate::cli::CliRuntimeConfig;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EndpointSource {
    /// Instance locale exécutée directement sur le téléphone (`127.0.0.1:3001/v1`).
    PrimaryLocal,
    /// Instance distante de backup hébergée sur serveur personnel (Docker/VPS/Tailscale).
    BackupServer,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FreeLlmInstanceConfig {
    pub base_url: String,
    pub api_key: String,
    pub enabled: bool,
    pub timeout_ms: u64,
}

impl FreeLlmInstanceConfig {
    /// Instance désactivée (aucune source héritée par défaut).
    pub fn disabled() -> Self {
        Self {
            base_url: String::new(),
            api_key: String::new(),
            enabled: false,
            timeout_ms: 4_000,
        }
    }

    pub fn default_phone_local() -> Self {
        Self {
            base_url: "http://127.0.0.1:3001/v1".to_string(),
            api_key: String::new(),
            enabled: true,
            timeout_ms: 4_000,
        }
    }

    /// Normalise l'URL de base OpenAI-compatible :
    /// - supprime espaces et slash final,
    /// - retire un éventuel suffixe collé par erreur (`/chat/completions`, `/models`…),
    /// - ajoute `/v1` automatiquement si l'utilisateur a saisi uniquement l'origine
    ///   (ex. `http://127.0.0.1:3001` → `http://127.0.0.1:3001/v1`).
    pub fn normalized_base_url(&self) -> String {
        let mut url = self.base_url.trim().trim_end_matches('/').to_string();
        for suffix in [
            "/chat/completions",
            "/audio/transcriptions",
            "/audio/speech",
            "/embeddings",
            "/models",
        ] {
            if let Some(stripped) = url.strip_suffix(suffix) {
                url = stripped.trim_end_matches('/').to_string();
                break;
            }
        }
        if let Some(scheme_pos) = url.find("://") {
            let after_scheme = &url[scheme_pos + 3..];
            if !after_scheme.is_empty() && !after_scheme.contains('/') {
                url.push_str("/v1");
            }
        }
        url
    }

    /// Normalise la clé API (trim + suppression d'un éventuel préfixe `Bearer ` collé).
    pub fn normalized_api_key(&self) -> &str {
        let trimmed = self.api_key.trim();
        if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
            trimmed[7..].trim()
        } else {
            trimmed
        }
    }
}

/// Définit quels modèles sont considérés comme suffisamment compétents avant de
/// décider d'une bascule vers l'instance de backup.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompetencyPolicy {
    /// Stratégie ou profil envoyé dans le champ `model` (ex: `auto:smart`, `auto:fast`).
    pub default_model: String,
    /// Préfixes / fragments optionnels identifiant les modèles compétents attendus
    /// dans `GET /v1/models?execution_status=ready`. Si vide, tout modèle catalogue
    /// `ready` (hors entrées virtuelles `auto*` / `fusion`) suffit.
    pub preferred_model_patterns: Vec<String>,
    /// Nombre minimal de modèles compétents en statut `ready` requis sur l'instance
    /// primaire avant de basculer sur le backup.
    pub min_ready_models: usize,
}

impl Default for CompetencyPolicy {
    fn default() -> Self {
        Self {
            default_model: "auto:smart".to_string(),
            preferred_model_patterns: Vec::new(),
            min_ready_models: 1,
        }
    }
}

fn default_cli_stdin() -> bool {
    true
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LlmSourceKind {
    #[default]
    HttpApi,
    CliPlugin,
}

fn default_external_timeout_ms() -> u64 {
    8_000
}

/// Source FreeLLMAPI ou fournisseur compatible OpenAI externe configurable individuellement
/// (ex. FreeLLMAPI distant, Groq, OpenRouter, Google Gemini, Mistral, Ollama).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExternalLlmSource {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub kind: LlmSourceKind,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model_override: Option<String>,
    /// Liste ordonnée de modèles préférés essayés séquentiellement sur cette source
    /// avant de basculer vers la source suivante.
    #[serde(default)]
    pub preferred_models: Vec<String>,
    /// Identifiant du plugin CLI associé (si `kind == LlmSourceKind::CliPlugin`).
    #[serde(default)]
    pub plugin_id: Option<String>,
    /// Binaire ou chemin du CLI local (ex. `gemini`, `claude`, `opencode`, `antigravity`).
    #[serde(default)]
    pub cli_binary: Option<String>,
    /// Arguments passés au CLI (`{{prompt}}`, `{{model}}` supportés).
    #[serde(default)]
    pub cli_args: Vec<String>,
    /// Flag optionnel pour passer un modèle au CLI (ex. `-m`, `--model`).
    #[serde(default)]
    pub cli_model_flag: Option<String>,
    /// Arguments utilisés pour tester la présence du CLI (défaut `["--version"]`).
    #[serde(default)]
    pub cli_version_args: Vec<String>,
    /// Si `true`, envoie le prompt sur `stdin` du processus CLI.
    #[serde(default = "default_cli_stdin")]
    pub cli_stdin: bool,
    pub enabled: bool,
    #[serde(default = "default_external_timeout_ms")]
    pub timeout_ms: u64,
}

impl ExternalLlmSource {
    pub fn is_cli(&self) -> bool {
        self.kind == LlmSourceKind::CliPlugin
    }

    pub fn is_configured(&self) -> bool {
        if self.is_cli() {
            self.cli_binary
                .as_deref()
                .is_some_and(|b| !b.trim().is_empty())
        } else {
            !self.base_url.trim().is_empty()
        }
    }

    pub fn to_instance_config(&self) -> FreeLlmInstanceConfig {
        FreeLlmInstanceConfig {
            base_url: self.base_url.clone(),
            api_key: self.api_key.clone(),
            enabled: self.enabled,
            timeout_ms: self.timeout_ms.max(1_000),
        }
    }

    pub fn to_cli_config(&self) -> Option<CliRuntimeConfig> {
        if !self.is_cli() {
            return None;
        }
        let binary = self.cli_binary.as_deref()?.trim();
        if binary.is_empty() {
            return None;
        }
        Some(CliRuntimeConfig {
            binary: binary.to_string(),
            args: self.cli_args.clone(),
            model_flag: self.cli_model_flag.clone(),
            version_args: self.cli_version_args.clone(),
            pass_prompt_via_stdin: self.cli_stdin,
            timeout_ms: self.timeout_ms.max(30_000),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailoverRouterConfig {
    #[serde(default = "FreeLlmInstanceConfig::disabled")]
    pub primary_local: FreeLlmInstanceConfig,
    #[serde(default)]
    pub backup_server: Option<FreeLlmInstanceConfig>,
    #[serde(default)]
    pub external_sources: Vec<ExternalLlmSource>,
    pub competency: CompetencyPolicy,
    /// Durée de cooldown (en secondes) sur l'instance primaire après épuisement ou
    /// indisponibilité avant de la re-sonder automatiquement.
    pub primary_cooldown_secs: u64,
}

impl Default for FailoverRouterConfig {
    fn default() -> Self {
        Self {
            primary_local: FreeLlmInstanceConfig::disabled(),
            backup_server: None,
            external_sources: Vec::new(),
            competency: CompetencyPolicy::default(),
            primary_cooldown_secs: 60,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RouterAvailability {
    PrimaryLocalReady,
    BackupServerActive,
    OfflineOrExhausted,
}

/// Résultat détaillé d'une sonde `/v1/models` (utile pour
/// l'écran Paramètres et le diagnostic de failover).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InstanceDiagnostic {
    pub reachable: bool,
    pub competent_ready: bool,
    pub total_ready_models: usize,
    pub competent_ready_models: Vec<String>,
    /// Ensemble des modèles exposés par `GET /v1/models` (alias `auto*` + modèles catalogue).
    #[serde(default)]
    pub available_models: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NamedInstanceDiagnostic {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub diagnostic: InstanceDiagnostic,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_origin_urls_and_strips_endpoint_suffixes() {
        let mut cfg = FreeLlmInstanceConfig::disabled();
        cfg.base_url = "http://127.0.0.1:3001/".to_string();
        assert_eq!(cfg.normalized_base_url(), "http://127.0.0.1:3001/v1");

        cfg.base_url = "http://localhost:3001/v1/chat/completions".to_string();
        assert_eq!(cfg.normalized_base_url(), "http://localhost:3001/v1");

        cfg.base_url = "https://openrouter.ai/api/v1/".to_string();
        assert_eq!(cfg.normalized_base_url(), "https://openrouter.ai/api/v1");

        cfg.api_key = "  Bearer freellmapi-abc123  ".to_string();
        assert_eq!(cfg.normalized_api_key(), "freellmapi-abc123");
    }
}
