use crate::config::{
    CompetencyPolicy, EndpointSource, FailoverRouterConfig, FreeLlmInstanceConfig,
    InstanceDiagnostic, RouterAvailability,
};
use crate::types::{
    AudioTranscriptionRequest, AudioTranscriptionResponse, CatalogModelEntry,
    ChatCompletionRequest, ChatCompletionResponse, EmbeddingsRequest, EmbeddingsResponse,
    ModelExecutionStatus, ModelListResponse, RoutedCompletion, TextToSpeechRequest,
    TextToSpeechResponse,
};
use crate::usage::LlmUsageStore;
use reqwest::multipart::{Form, Part};
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use std::sync::{Arc, Mutex};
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

/// Retourne la liste des identifiants de modèles compétents en statut `ready`
/// (en ignorant les alias virtuels `auto`, `auto:*` et `fusion`).
pub fn filter_competent_ready_models(
    models: &[CatalogModelEntry],
    policy: &CompetencyPolicy,
) -> Vec<String> {
    models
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
        .map(|entry| entry.id.clone())
        .collect()
}

/// Évalue si la liste de modèles retournée par `GET /v1/models` satisfait la
/// politique de compétence configurée.
pub fn has_competent_ready_models(models: &[CatalogModelEntry], policy: &CompetencyPolicy) -> bool {
    filter_competent_ready_models(models, policy).len() >= policy.min_ready_models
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

/// Circuit-breaker minimal pour éviter de re-sonder l'instance primaire à chaque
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
    usage_store: Option<Arc<LlmUsageStore>>,
}

#[derive(Debug, Deserialize)]
struct RawTranscriptionPayload {
    text: String,
}

impl FreeLlmRouter {
    pub fn new(config: FailoverRouterConfig) -> Result<Self, LlmError> {
        let http = Client::builder().build()?;
        Ok(Self {
            config,
            http,
            breaker: PrimaryCircuitBreaker::new(),
            usage_store: None,
        })
    }

    pub fn with_usage_store(mut self, store: Arc<LlmUsageStore>) -> Self {
        self.usage_store = Some(store);
        self
    }

    pub fn config(&self) -> &FailoverRouterConfig {
        &self.config
    }

    pub fn reset_primary_cooldown(&self) {
        self.breaker.reset();
    }

    pub fn is_primary_in_cooldown(&self) -> bool {
        self.breaker.is_open()
    }

    /// Sonde une instance FreeLLMAPI (`GET /v1/models?execution_status=ready`)
    /// et retourne son diagnostic détaillé.
    pub async fn probe_instance(&self, instance: &FreeLlmInstanceConfig) -> InstanceDiagnostic {
        if !instance.enabled || instance.base_url.trim().is_empty() {
            return InstanceDiagnostic {
                reachable: false,
                competent_ready: false,
                total_ready_models: 0,
                competent_ready_models: Vec::new(),
                error: Some("instance désactivée ou URL vide".to_string()),
            };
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
            Ok(resp) => resp,
            Err(err) => {
                return InstanceDiagnostic {
                    reachable: false,
                    competent_ready: false,
                    total_ready_models: 0,
                    competent_ready_models: Vec::new(),
                    error: Some(err.to_string()),
                };
            }
        };

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            return InstanceDiagnostic {
                reachable: true,
                competent_ready: false,
                total_ready_models: 0,
                competent_ready_models: Vec::new(),
                error: Some(format!("HTTP {status}")),
            };
        }

        match resp.json::<ModelListResponse>().await {
            Ok(catalog) => {
                let total_ready = catalog
                    .data
                    .iter()
                    .filter(|m| {
                        !is_virtual_router_alias(&m.id)
                            && m.execution_status == Some(ModelExecutionStatus::Ready)
                    })
                    .count();
                let competent =
                    filter_competent_ready_models(&catalog.data, &self.config.competency);
                let competent_ready = competent.len() >= self.config.competency.min_ready_models;
                InstanceDiagnostic {
                    reachable: true,
                    competent_ready,
                    total_ready_models: total_ready,
                    competent_ready_models: competent,
                    error: None,
                }
            }
            Err(err) => InstanceDiagnostic {
                reachable: true,
                competent_ready: false,
                total_ready_models: 0,
                competent_ready_models: Vec::new(),
                error: Some(format!("réponse /v1/models invalide : {err}")),
            },
        }
    }

    /// Vérifie rapidement si une instance dispose de modèles compétents `ready`.
    pub async fn probe_instance_ready(
        &self,
        instance: &FreeLlmInstanceConfig,
    ) -> Result<bool, LlmError> {
        Ok(self.probe_instance(instance).await.competent_ready)
    }

    /// Détermine la disponibilité courante pour le badge d'état de l'UI.
    pub async fn current_availability(&self) -> RouterAvailability {
        let primary = &self.config.primary_local;
        if primary.enabled
            && !self.breaker.is_open()
            && self.probe_instance(primary).await.competent_ready
        {
            return RouterAvailability::PrimaryLocalReady;
        }

        if let Some(backup) = self.config.backup_server.as_ref().filter(|b| b.enabled) {
            if self.probe_instance(backup).await.competent_ready {
                return RouterAvailability::BackupServerActive;
            }
        }

        RouterAvailability::OfflineOrExhausted
    }

    /// Exécute une complétion chat (avec ou sans Tool Calling) en appliquant le
    /// failover automatique Primaire (téléphone) → Backup (serveur).
    pub async fn chat_completions(
        &self,
        request: &ChatCompletionRequest,
    ) -> Result<RoutedCompletion, LlmError> {
        let primary = &self.config.primary_local;
        let cooldown = Duration::from_secs(self.config.primary_cooldown_secs);
        let mut tripped_from_primary = false;

        if primary.enabled && !self.breaker.is_open() {
            let diag = self.probe_instance(primary).await;
            if diag.competent_ready {
                match self
                    .send_chat(primary, EndpointSource::PrimaryLocal, request)
                    .await
                {
                    Ok(result) => {
                        self.record_chat_ok(&result, &request.model);
                        return Ok(result);
                    }
                    Err(LlmError::UpstreamHttp { status, body, .. })
                        if should_failover_http(
                            StatusCode::from_u16(status)
                                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                            &body,
                        ) =>
                    {
                        if let Some(store) = &self.usage_store {
                            store.record_error(
                                EndpointSource::PrimaryLocal,
                                &request.model,
                                status == 429 || body.to_lowercase().contains("quota"),
                            );
                        }
                        tracing::warn!(
                            status,
                            "instance FreeLLMAPI locale épuisée ou indisponible, bascule vers backup"
                        );
                        self.breaker.trip(cooldown);
                        tripped_from_primary = true;
                    }
                    Err(LlmError::Network(err)) => {
                        if let Some(store) = &self.usage_store {
                            store.record_error(EndpointSource::PrimaryLocal, &request.model, false);
                        }
                        tracing::warn!(%err, "instance FreeLLMAPI locale injoignable, bascule vers backup");
                        self.breaker.trip(cooldown);
                        tripped_from_primary = true;
                    }
                    Err(other) => {
                        if let Some(store) = &self.usage_store {
                            store.record_error(EndpointSource::PrimaryLocal, &request.model, false);
                        }
                        return Err(other);
                    }
                }
            } else {
                tracing::info!(
                    reachable = diag.reachable,
                    ready_count = diag.competent_ready_models.len(),
                    "aucun modèle compétent ready sur l'instance locale, bascule vers backup"
                );
                self.breaker.trip(cooldown);
                tripped_from_primary = true;
            }
        }

        if let Some(backup) = self.config.backup_server.as_ref().filter(|b| b.enabled) {
            let diag = self.probe_instance(backup).await;
            if diag.competent_ready {
                match self
                    .send_chat(backup, EndpointSource::BackupServer, request)
                    .await
                {
                    Ok(result) => {
                        if tripped_from_primary {
                            if let Some(store) = &self.usage_store {
                                store.record_failover();
                            }
                        }
                        self.record_chat_ok(&result, &request.model);
                        return Ok(result);
                    }
                    Err(LlmError::UpstreamHttp { status, body, .. })
                        if should_failover_http(
                            StatusCode::from_u16(status)
                                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                            &body,
                        ) =>
                    {
                        if let Some(store) = &self.usage_store {
                            store.record_error(
                                EndpointSource::BackupServer,
                                &request.model,
                                status == 429 || body.to_lowercase().contains("quota"),
                            );
                        }
                        return Err(LlmError::OfflineOrExhausted);
                    }
                    Err(LlmError::Network(_)) => {
                        if let Some(store) = &self.usage_store {
                            store.record_error(EndpointSource::BackupServer, &request.model, false);
                        }
                        return Err(LlmError::OfflineOrExhausted);
                    }
                    Err(other) => {
                        if let Some(store) = &self.usage_store {
                            store.record_error(EndpointSource::BackupServer, &request.model, false);
                        }
                        return Err(other);
                    }
                }
            }
        }

        Err(LlmError::OfflineOrExhausted)
    }

    /// Transcrit un enregistrement audio compressé via `POST /v1/audio/transcriptions`
    /// avec bascule automatique Primaire (téléphone) → Backup (serveur).
    pub async fn transcribe_audio(
        &self,
        request: &AudioTranscriptionRequest,
    ) -> Result<AudioTranscriptionResponse, LlmError> {
        let primary = &self.config.primary_local;
        let cooldown = Duration::from_secs(self.config.primary_cooldown_secs);
        let audio_len = request.audio_bytes.len() as u64;
        let mut tripped_from_primary = false;

        if primary.enabled && !self.breaker.is_open() {
            match self
                .send_transcription(primary, EndpointSource::PrimaryLocal, request)
                .await
            {
                Ok(resp) => {
                    if let Some(store) = &self.usage_store {
                        let model = resp.routed_via.as_deref().unwrap_or(&request.model);
                        store.record_transcription_success(
                            EndpointSource::PrimaryLocal,
                            model,
                            audio_len,
                        );
                    }
                    return Ok(resp);
                }
                Err(LlmError::UpstreamHttp { status, body, .. })
                    if should_failover_http(
                        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        &body,
                    ) =>
                {
                    if let Some(store) = &self.usage_store {
                        store.record_error(
                            EndpointSource::PrimaryLocal,
                            &request.model,
                            status == 429,
                        );
                    }
                    tracing::warn!(status, "STT FreeLLMAPI local épuisé, bascule vers backup");
                    self.breaker.trip(cooldown);
                    tripped_from_primary = true;
                }
                Err(LlmError::Network(err)) => {
                    if let Some(store) = &self.usage_store {
                        store.record_error(EndpointSource::PrimaryLocal, &request.model, false);
                    }
                    tracing::warn!(%err, "STT FreeLLMAPI local injoignable, bascule vers backup");
                    self.breaker.trip(cooldown);
                    tripped_from_primary = true;
                }
                Err(other) => return Err(other),
            }
        }

        if let Some(backup) = self.config.backup_server.as_ref().filter(|b| b.enabled) {
            match self
                .send_transcription(backup, EndpointSource::BackupServer, request)
                .await
            {
                Ok(resp) => {
                    if let Some(store) = &self.usage_store {
                        if tripped_from_primary {
                            store.record_failover();
                        }
                        let model = resp.routed_via.as_deref().unwrap_or(&request.model);
                        store.record_transcription_success(
                            EndpointSource::BackupServer,
                            model,
                            audio_len,
                        );
                    }
                    return Ok(resp);
                }
                Err(LlmError::UpstreamHttp { status, body, .. })
                    if should_failover_http(
                        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        &body,
                    ) =>
                {
                    if let Some(store) = &self.usage_store {
                        store.record_error(
                            EndpointSource::BackupServer,
                            &request.model,
                            status == 429,
                        );
                    }
                    return Err(LlmError::OfflineOrExhausted);
                }
                Err(LlmError::Network(_)) => return Err(LlmError::OfflineOrExhausted),
                Err(other) => return Err(other),
            }
        }

        Err(LlmError::OfflineOrExhausted)
    }

    /// Calcule des vecteurs d'embeddings via `POST /v1/embeddings` avec failover Primaire → Backup.
    pub async fn create_embeddings(
        &self,
        request: &EmbeddingsRequest,
    ) -> Result<EmbeddingsResponse, LlmError> {
        let primary = &self.config.primary_local;
        let cooldown = Duration::from_secs(self.config.primary_cooldown_secs);
        let est_tokens: u64 = request
            .input
            .iter()
            .map(|s| ((s.len() as u64) / 4).max(1))
            .sum();
        let mut tripped_from_primary = false;

        if primary.enabled && !self.breaker.is_open() {
            match self
                .send_embeddings(primary, EndpointSource::PrimaryLocal, request)
                .await
            {
                Ok(resp) => {
                    if let Some(store) = &self.usage_store {
                        let model = resp.routed_via.as_deref().unwrap_or(&request.model);
                        store.record_embeddings_success(
                            EndpointSource::PrimaryLocal,
                            model,
                            est_tokens,
                        );
                    }
                    return Ok(resp);
                }
                Err(LlmError::UpstreamHttp { status, body, .. })
                    if should_failover_http(
                        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        &body,
                    ) =>
                {
                    if let Some(store) = &self.usage_store {
                        store.record_error(
                            EndpointSource::PrimaryLocal,
                            &request.model,
                            status == 429,
                        );
                    }
                    self.breaker.trip(cooldown);
                    tripped_from_primary = true;
                }
                Err(LlmError::Network(_)) => {
                    self.breaker.trip(cooldown);
                    tripped_from_primary = true;
                }
                Err(other) => return Err(other),
            }
        }

        if let Some(backup) = self.config.backup_server.as_ref().filter(|b| b.enabled) {
            match self
                .send_embeddings(backup, EndpointSource::BackupServer, request)
                .await
            {
                Ok(resp) => {
                    if let Some(store) = &self.usage_store {
                        if tripped_from_primary {
                            store.record_failover();
                        }
                        let model = resp.routed_via.as_deref().unwrap_or(&request.model);
                        store.record_embeddings_success(
                            EndpointSource::BackupServer,
                            model,
                            est_tokens,
                        );
                    }
                    return Ok(resp);
                }
                Err(LlmError::UpstreamHttp { status, body, .. })
                    if should_failover_http(
                        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        &body,
                    ) =>
                {
                    return Err(LlmError::OfflineOrExhausted);
                }
                Err(LlmError::Network(_)) => return Err(LlmError::OfflineOrExhausted),
                Err(other) => return Err(other),
            }
        }

        Err(LlmError::OfflineOrExhausted)
    }

    /// Synthétise une réponse vocale via `POST /v1/audio/speech` avec failover Primaire → Backup.
    pub async fn text_to_speech(
        &self,
        request: &TextToSpeechRequest,
    ) -> Result<TextToSpeechResponse, LlmError> {
        let primary = &self.config.primary_local;
        let cooldown = Duration::from_secs(self.config.primary_cooldown_secs);
        let mut tripped_from_primary = false;

        if primary.enabled && !self.breaker.is_open() {
            match self
                .send_tts(primary, EndpointSource::PrimaryLocal, request)
                .await
            {
                Ok(resp) => {
                    if let Some(store) = &self.usage_store {
                        let model = resp.routed_via.as_deref().unwrap_or(&request.model);
                        store.record_tts_success(
                            EndpointSource::PrimaryLocal,
                            model,
                            resp.audio_bytes.len() as u64,
                        );
                    }
                    return Ok(resp);
                }
                Err(LlmError::UpstreamHttp { status, body, .. })
                    if should_failover_http(
                        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        &body,
                    ) =>
                {
                    self.breaker.trip(cooldown);
                    tripped_from_primary = true;
                }
                Err(LlmError::Network(_)) => {
                    self.breaker.trip(cooldown);
                    tripped_from_primary = true;
                }
                Err(other) => return Err(other),
            }
        }

        if let Some(backup) = self.config.backup_server.as_ref().filter(|b| b.enabled) {
            match self
                .send_tts(backup, EndpointSource::BackupServer, request)
                .await
            {
                Ok(resp) => {
                    if let Some(store) = &self.usage_store {
                        if tripped_from_primary {
                            store.record_failover();
                        }
                        let model = resp.routed_via.as_deref().unwrap_or(&request.model);
                        store.record_tts_success(
                            EndpointSource::BackupServer,
                            model,
                            resp.audio_bytes.len() as u64,
                        );
                    }
                    return Ok(resp);
                }
                Err(LlmError::UpstreamHttp { status, body, .. })
                    if should_failover_http(
                        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                        &body,
                    ) =>
                {
                    return Err(LlmError::OfflineOrExhausted);
                }
                Err(LlmError::Network(_)) => return Err(LlmError::OfflineOrExhausted),
                Err(other) => return Err(other),
            }
        }

        Err(LlmError::OfflineOrExhausted)
    }

    fn record_chat_ok(&self, completion: &RoutedCompletion, requested_model: &str) {
        let Some(store) = &self.usage_store else {
            return;
        };
        let model = completion
            .response
            .model
            .as_deref()
            .filter(|m| !m.trim().is_empty())
            .or(completion.routed_via.as_deref())
            .unwrap_or(requested_model);
        store.record_chat_success(completion.source, model, completion.response.usage.as_ref());
    }

    async fn send_embeddings(
        &self,
        instance: &FreeLlmInstanceConfig,
        source_kind: EndpointSource,
        request: &EmbeddingsRequest,
    ) -> Result<EmbeddingsResponse, LlmError> {
        #[derive(Deserialize)]
        struct RawEmbedRow {
            embedding: Vec<f32>,
        }
        #[derive(Deserialize)]
        struct RawEmbedResp {
            data: Vec<RawEmbedRow>,
        }

        let url = format!("{}/embeddings", instance.normalized_base_url());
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

        let parsed = resp.json::<RawEmbedResp>().await?;
        Ok(EmbeddingsResponse {
            embeddings: parsed.data.into_iter().map(|r| r.embedding).collect(),
            source: source_kind,
            routed_via,
        })
    }

    async fn send_tts(
        &self,
        instance: &FreeLlmInstanceConfig,
        source_kind: EndpointSource,
        request: &TextToSpeechRequest,
    ) -> Result<TextToSpeechResponse, LlmError> {
        let url = format!("{}/audio/speech", instance.normalized_base_url());
        let mut req = self
            .http
            .post(url)
            .timeout(Duration::from_millis(instance.timeout_ms.max(20_000)))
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
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("audio/mpeg")
            .to_string();

        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(LlmError::UpstreamHttp {
                source_kind,
                status: status.as_u16(),
                body,
            });
        }

        let audio_bytes = resp.bytes().await?.to_vec();
        Ok(TextToSpeechResponse {
            audio_bytes,
            content_type,
            source: source_kind,
            routed_via,
        })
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

    async fn send_transcription(
        &self,
        instance: &FreeLlmInstanceConfig,
        source_kind: EndpointSource,
        request: &AudioTranscriptionRequest,
    ) -> Result<AudioTranscriptionResponse, LlmError> {
        let url = format!("{}/audio/transcriptions", instance.normalized_base_url());
        let file_part = Part::bytes(request.audio_bytes.clone())
            .file_name(request.filename.clone())
            .mime_str(&request.mime_type)
            .map_err(|e| LlmError::InvalidConfig(format!("MIME invalide : {e}")))?;

        let mut form = Form::new()
            .part("file", file_part)
            .text("model", request.model.clone());
        if let Some(lang) = &request.language {
            form = form.text("language", lang.clone());
        }
        if let Some(prompt) = &request.prompt {
            form = form.text("prompt", prompt.clone());
        }

        let mut req = self
            .http
            .post(url)
            .timeout(Duration::from_millis(instance.timeout_ms.max(30_000)))
            .multipart(form);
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

        let payload = resp.json::<RawTranscriptionPayload>().await?;
        Ok(AudioTranscriptionResponse {
            text: payload.text,
            source: source_kind,
            routed_via,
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
