//! Client OpenAI-compatible pour `tashfeenahmed/freellmapi` avec bascule
//! automatique (failover) de l'instance locale sur téléphone vers une instance
//! serveur de backup lorsque la réserve de tokens des modèles compétents est
//! épuisée ou lorsque l'instance locale est indisponible.

use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum LlmError {
    #[error("aucune instance FreeLLMAPI joignable ou tous les modèles compétents sont épuisés")]
    OfflineOrExhausted,

    #[error("configuration FreeLLMAPI invalide : {0}")]
    InvalidConfig(String),

    #[error("erreur HTTP ({status}) sur {source_kind:?} : {body}")]
    UpstreamHttp {
        source_kind: EndpointSource,
        status: u16,
        body: String,
    },

    #[error("erreur réseau : {0}")]
    Network(#[from] reqwest::Error),
}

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ModelExecutionStatus {
    Ready,
    NeedsKey,
    Exhausted,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogModelEntry {
    pub id: String,
    pub execution_status: Option<ModelExecutionStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelListResponse {
    pub data: Vec<CatalogModelEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatCompletionRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatCompletionChoice {
    pub index: usize,
    pub message: ChatMessage,
    pub finish_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatCompletionResponse {
    pub id: Option<String>,
    pub model: Option<String>,
    pub choices: Vec<ChatCompletionChoice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoutedCompletion {
    pub source: EndpointSource,
    pub routed_via: Option<String>,
    pub response: ChatCompletionResponse,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RouterAvailability {
    PrimaryLocalReady,
    BackupServerActive,
    OfflineOrExhausted,
}

/// Évalue si la liste de modèles retournée par `GET /v1/models` satisfait la
/// politique de compétence (en ignorant les alias virtuels `auto`, `auto:*`, `fusion`).
pub fn has_competent_ready_models(models: &[CatalogModelEntry], policy: &CompetencyPolicy) -> bool {
    let ready_count = models
        .iter()
        .filter(|entry| !is_virtual_router_alias(&entry.id))
        .filter(|entry| entry.execution_status == Some(ModelExecutionStatus::Ready))
        .filter(|entry| {
            if policy.preferred_model_patterns.is_empty() {
                true
            } else {
                let lower_id = entry.id.to_lowercase();
                policy
                    .preferred_model_patterns
                    .iter()
                    .any(|pattern| lower_id.contains(&pattern.to_lowercase()))
            }
        })
        .count();

    ready_count >= policy.min_ready_models
}

fn is_virtual_router_alias(id: &str) -> bool {
    let lower = id.to_lowercase();
    lower == "auto" || lower.starts_with("auto:") || lower == "fusion"
}

/// Détermine si un code HTTP et un corps d'erreur justifient une bascule vers
/// l'instance serveur de backup (tokens épuisés, rate-limit ou erreur transitoire).
pub fn should_failover_http(status: StatusCode, body: &str) -> bool {
    if matches!(
        status,
        StatusCode::TOO_MANY_REQUESTS
            | StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT
    ) {
        return true;
    }

    let lower = body.to_lowercase();
    lower.contains("exhausted")
        || lower.contains("rate limit")
        || lower.contains("quota")
        || lower.contains("no available provider")
}

/// Circuit-breaker minimal pour éviter de re-tester l'instance primaire à chaque
/// appel lorsqu'elle est épuisée ou arrêtée.
#[derive(Debug, Default)]
pub struct PrimaryCircuitBreaker {
    blocked_until: Mutex<Option<Instant>>,
}

impl PrimaryCircuitBreaker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_open(&self) -> bool {
        let guard = self.blocked_until.lock().expect("circuit breaker mutex");
        guard.is_some_and(|until| Instant::now() < until)
    }

    pub fn trip(&self, cooldown: Duration) {
        let mut guard = self.blocked_until.lock().expect("circuit breaker mutex");
        *guard = Some(Instant::now() + cooldown);
    }

    pub fn reset(&self) {
        let mut guard = self.blocked_until.lock().expect("circuit breaker mutex");
        *guard = None;
    }
}

/// Routeur FreeLLMAPI gérant l'instance locale téléphone + failover serveur backup.
pub struct FreeLlmRouter {
    config: FailoverRouterConfig,
    http: Client,
    breaker: PrimaryCircuitBreaker,
}

impl FreeLlmRouter {
    pub fn new(config: FailoverRouterConfig) -> Result<Self, LlmError> {
        let http = Client::builder().build()?;
        Ok(Self {
            config,
            http,
            breaker: PrimaryCircuitBreaker::new(),
        })
    }

    pub fn config(&self) -> &FailoverRouterConfig {
        &self.config
    }

    /// Vérifie si une instance donnée est joignable et dispose de modèles compétents `ready`.
    pub async fn probe_instance_ready(
        &self,
        instance: &FreeLlmInstanceConfig,
    ) -> Result<bool, LlmError> {
        if !instance.enabled || instance.base_url.trim().is_empty() {
            return Ok(false);
        }

        let url = format!(
            "{}/models?execution_status=ready",
            instance.normalized_base_url()
        );
        let mut req = self
            .http
            .get(url)
            .timeout(Duration::from_millis(instance.timeout_ms));
        if !instance.api_key.is_empty() {
            req = req.bearer_auth(&instance.api_key);
        }

        let resp = match req.send().await {
            Ok(resp) if resp.status().is_success() => resp,
            Ok(_) | Err(_) => return Ok(false),
        };

        match resp.json::<ModelListResponse>().await {
            Ok(catalog) => Ok(has_competent_ready_models(
                &catalog.data,
                &self.config.competency,
            )),
            Err(_) => Ok(false),
        }
    }

    /// Exécute une complétion chat avec bascule automatique Primaire (téléphone) → Backup (serveur).
    pub async fn chat_completions(
        &self,
        request: &ChatCompletionRequest,
    ) -> Result<RoutedCompletion, LlmError> {
        let primary = &self.config.primary_local;
        let cooldown = Duration::from_secs(self.config.primary_cooldown_secs);

        if primary.enabled && !self.breaker.is_open() {
            match self.probe_instance_ready(primary).await {
                Ok(true) => match self
                    .send_chat(primary, EndpointSource::PrimaryLocal, request)
                    .await
                {
                    Ok(result) => return Ok(result),
                    Err(LlmError::UpstreamHttp { status, body, .. })
                        if should_failover_http(
                            StatusCode::from_u16(status)
                                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                            &body,
                        ) =>
                    {
                        tracing::warn!(
                            status,
                            "instance FreeLLMAPI locale épuisée ou indisponible, bascule vers backup"
                        );
                        self.breaker.trip(cooldown);
                    }
                    Err(LlmError::Network(err)) => {
                        tracing::warn!(%err, "instance FreeLLMAPI locale injoignable, bascule vers backup");
                        self.breaker.trip(cooldown);
                    }
                    Err(other) => return Err(other),
                },
                Ok(false) | Err(_) => {
                    tracing::info!(
                        "aucun modèle compétent ready sur l'instance locale, tentative sur backup"
                    );
                    self.breaker.trip(cooldown);
                }
            }
        }

        if let Some(backup) = self.config.backup_server.as_ref().filter(|b| b.enabled) {
            if self.probe_instance_ready(backup).await.unwrap_or(false) {
                return self
                    .send_chat(backup, EndpointSource::BackupServer, request)
                    .await;
            }
        }

        Err(LlmError::OfflineOrExhausted)
    }

    async fn send_chat(
        &self,
        instance: &FreeLlmInstanceConfig,
        source_kind: EndpointSource,
        request: &ChatCompletionRequest,
    ) -> Result<RoutedCompletion, LlmError> {
        let url = format!("{}/chat/completions", instance.normalized_base_url());
        let mut req = self
            .http
            .post(url)
            .timeout(Duration::from_millis(instance.timeout_ms.max(15_000)))
            .json(request);

        if !instance.api_key.is_empty() {
            req = req.bearer_auth(&instance.api_key);
        }

        let resp = req.send().await?;
        let status = resp.status();
        let routed_via = resp
            .headers()
            .get("x-routed-via")
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);

        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(LlmError::UpstreamHttp {
                source_kind,
                status: status.as_u16(),
                body,
            });
        }

        let payload = resp.json::<ChatCompletionResponse>().await?;
        Ok(RoutedCompletion {
            source: source_kind,
            routed_via,
            response: payload,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_virtual_aliases_and_detects_exhausted_competent_models() {
        let policy = CompetencyPolicy {
            default_model: "auto:smart".to_string(),
            preferred_model_patterns: vec!["gemini".to_string(), "llama-3.3-70b".to_string()],
            min_ready_models: 1,
        };

        let exhausted_catalog = vec![
            CatalogModelEntry {
                id: "auto".to_string(),
                execution_status: Some(ModelExecutionStatus::Ready),
            },
            CatalogModelEntry {
                id: "auto:smart".to_string(),
                execution_status: Some(ModelExecutionStatus::Ready),
            },
            CatalogModelEntry {
                id: "gemini-2.5-flash".to_string(),
                execution_status: Some(ModelExecutionStatus::Exhausted),
            },
            CatalogModelEntry {
                id: "tiny-model-1b".to_string(),
                execution_status: Some(ModelExecutionStatus::Ready),
            },
        ];

        assert!(!has_competent_ready_models(&exhausted_catalog, &policy));

        let ready_catalog = vec![CatalogModelEntry {
            id: "gemini-2.5-flash".to_string(),
            execution_status: Some(ModelExecutionStatus::Ready),
        }];
        assert!(has_competent_ready_models(&ready_catalog, &policy));
    }

    #[test]
    fn detects_failover_http_conditions() {
        assert!(should_failover_http(StatusCode::TOO_MANY_REQUESTS, ""));
        assert!(should_failover_http(StatusCode::SERVICE_UNAVAILABLE, ""));
        assert!(should_failover_http(
            StatusCode::BAD_REQUEST,
            r#"{"error":"all models exhausted for profile"}"#
        ));
        assert!(!should_failover_http(
            StatusCode::UNAUTHORIZED,
            r#"{"error":"invalid api key"}"#
        ));
    }

    #[test]
    fn circuit_breaker_opens_and_resets() {
        let cb = PrimaryCircuitBreaker::new();
        assert!(!cb.is_open());
        cb.trip(Duration::from_secs(30));
        assert!(cb.is_open());
        cb.reset();
        assert!(!cb.is_open());
    }
}
