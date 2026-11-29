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
    pub fn default_phone_local() -> Self {
        Self {
            base_url: "http://127.0.0.1:3001/v1".to_string(),
            api_key: String::new(),
            enabled: true,
            timeout_ms: 4_000,
        }
    }

    pub fn normalized_base_url(&self) -> String {
        self.base_url.trim().trim_end_matches('/').to_string()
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailoverRouterConfig {
    pub primary_local: FreeLlmInstanceConfig,
    pub backup_server: Option<FreeLlmInstanceConfig>,
    pub competency: CompetencyPolicy,
    /// Durée de cooldown (en secondes) sur l'instance primaire après épuisement ou
    /// indisponibilité avant de la re-sonder automatiquement.
    pub primary_cooldown_secs: u64,
}

impl Default for FailoverRouterConfig {
    fn default() -> Self {
        Self {
            primary_local: FreeLlmInstanceConfig::default_phone_local(),
            backup_server: None,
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

/// Résultat détaillé d'une sonde `/v1/models?execution_status=ready` (utile pour
/// l'écran Paramètres et le diagnostic de failover).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InstanceDiagnostic {
    pub reachable: bool,
    pub competent_ready: bool,
    pub total_ready_models: usize,
    pub competent_ready_models: Vec<String>,
    pub error: Option<String>,
}
