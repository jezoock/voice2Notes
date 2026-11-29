//! Compteur persistant de consommation des modèles LLM / STT / Embeddings
//! (requêtes, tokens prompt/complétion/total, bascules Primaire → Backup et
//! erreurs de quota HTTP 429).

use crate::config::EndpointSource;
use crate::types::TokenUsage;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelUsageStats {
    pub model: String,
    pub endpoint: EndpointSource,
    pub requests: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub audio_bytes: u64,
    pub rate_limit_errors: u64,
    pub other_errors: u64,
    pub last_used_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct LlmUsageSummary {
    pub total_requests: u64,
    pub total_prompt_tokens: u64,
    pub total_completion_tokens: u64,
    pub total_tokens: u64,
    pub total_failovers: u64,
    pub total_rate_limits: u64,
    pub by_model: Vec<ModelUsageStats>,
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedUsageData {
    total_failovers: u64,
    updated_at: Option<DateTime<Utc>>,
    entries: BTreeMap<String, ModelUsageStats>,
}

/// Magasin thread-safe de télémétrie LLM (persistant en JSON léger).
#[derive(Debug)]
pub struct LlmUsageStore {
    storage_path: Option<PathBuf>,
    data: Mutex<PersistedUsageData>,
}

impl LlmUsageStore {
    pub fn in_memory() -> Self {
        Self {
            storage_path: None,
            data: Mutex::new(PersistedUsageData::default()),
        }
    }

    pub fn load_or_new(storage_path: PathBuf) -> Self {
        let initial = fs::read_to_string(&storage_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedUsageData>(&raw).ok())
            .unwrap_or_default();
        Self {
            storage_path: Some(storage_path),
            data: Mutex::new(initial),
        }
    }

    pub fn record_chat_success(
        &self,
        endpoint: EndpointSource,
        model: &str,
        usage: Option<&TokenUsage>,
    ) {
        let mut guard = self.data.lock().expect("llm usage mutex");
        let entry = entry_for(&mut guard, endpoint, model);
        entry.requests += 1;
        if let Some(u) = usage {
            let prompt = u64::from(u.prompt_tokens.unwrap_or(0));
            let completion = u64::from(u.completion_tokens.unwrap_or(0));
            let total = u64::from(u.total_tokens.unwrap_or(0)).max(prompt + completion);
            entry.prompt_tokens += prompt;
            entry.completion_tokens += completion;
            entry.total_tokens += total;
        }
        let now = Utc::now();
        entry.last_used_at = Some(now);
        guard.updated_at = Some(now);
        self.persist_locked(&guard);
    }

    pub fn record_transcription_success(
        &self,
        endpoint: EndpointSource,
        model: &str,
        audio_bytes: u64,
    ) {
        let mut guard = self.data.lock().expect("llm usage mutex");
        let entry = entry_for(&mut guard, endpoint, model);
        entry.requests += 1;
        entry.audio_bytes += audio_bytes;
        let now = Utc::now();
        entry.last_used_at = Some(now);
        guard.updated_at = Some(now);
        self.persist_locked(&guard);
    }

    pub fn record_embeddings_success(
        &self,
        endpoint: EndpointSource,
        model: &str,
        estimated_tokens: u64,
    ) {
        let mut guard = self.data.lock().expect("llm usage mutex");
        let entry = entry_for(&mut guard, endpoint, model);
        entry.requests += 1;
        entry.prompt_tokens += estimated_tokens;
        entry.total_tokens += estimated_tokens;
        let now = Utc::now();
        entry.last_used_at = Some(now);
        guard.updated_at = Some(now);
        self.persist_locked(&guard);
    }

    pub fn record_tts_success(&self, endpoint: EndpointSource, model: &str, audio_bytes: u64) {
        let mut guard = self.data.lock().expect("llm usage mutex");
        let entry = entry_for(&mut guard, endpoint, model);
        entry.requests += 1;
        entry.audio_bytes += audio_bytes;
        let now = Utc::now();
        entry.last_used_at = Some(now);
        guard.updated_at = Some(now);
        self.persist_locked(&guard);
    }

    pub fn record_failover(&self) {
        let mut guard = self.data.lock().expect("llm usage mutex");
        guard.total_failovers += 1;
        guard.updated_at = Some(Utc::now());
        self.persist_locked(&guard);
    }

    pub fn record_error(&self, endpoint: EndpointSource, model: &str, is_rate_limit: bool) {
        let mut guard = self.data.lock().expect("llm usage mutex");
        let entry = entry_for(&mut guard, endpoint, model);
        if is_rate_limit {
            entry.rate_limit_errors += 1;
        } else {
            entry.other_errors += 1;
        }
        let now = Utc::now();
        entry.last_used_at = Some(now);
        guard.updated_at = Some(now);
        self.persist_locked(&guard);
    }

    pub fn snapshot(&self) -> LlmUsageSummary {
        let guard = self.data.lock().expect("llm usage mutex");
        let mut by_model: Vec<ModelUsageStats> = guard.entries.values().cloned().collect();
        by_model.sort_by(|a, b| {
            b.total_tokens
                .cmp(&a.total_tokens)
                .then_with(|| b.requests.cmp(&a.requests))
                .then_with(|| a.model.cmp(&b.model))
        });

        let mut summary = LlmUsageSummary {
            total_failovers: guard.total_failovers,
            updated_at: guard.updated_at,
            ..LlmUsageSummary::default()
        };
        for item in &by_model {
            summary.total_requests += item.requests;
            summary.total_prompt_tokens += item.prompt_tokens;
            summary.total_completion_tokens += item.completion_tokens;
            summary.total_tokens += item.total_tokens;
            summary.total_rate_limits += item.rate_limit_errors;
        }
        summary.by_model = by_model;
        summary
    }

    pub fn reset(&self) -> LlmUsageSummary {
        let mut guard = self.data.lock().expect("llm usage mutex");
        *guard = PersistedUsageData::default();
        self.persist_locked(&guard);
        LlmUsageSummary::default()
    }

    fn persist_locked(&self, data: &PersistedUsageData) {
        let Some(path) = &self.storage_path else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(serialized) = serde_json::to_string_pretty(data) {
            let _ = fs::write(path, serialized);
        }
    }
}

fn entry_for<'a>(
    data: &'a mut PersistedUsageData,
    endpoint: EndpointSource,
    model: &str,
) -> &'a mut ModelUsageStats {
    let clean_model = if model.trim().is_empty() {
        "auto".to_string()
    } else {
        model.trim().to_string()
    };
    let endpoint_tag = match endpoint {
        EndpointSource::PrimaryLocal => "primary_local",
        EndpointSource::BackupServer => "backup_server",
    };
    let key = format!("{endpoint_tag}::{clean_model}");
    data.entries.entry(key).or_insert_with(|| ModelUsageStats {
        model: clean_model,
        endpoint,
        requests: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        audio_bytes: 0,
        rate_limit_errors: 0,
        other_errors: 0,
        last_used_at: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn persists_and_aggregates_usage_per_model_and_endpoint() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("llm-usage.json");
        let store = LlmUsageStore::load_or_new(path.clone());

        store.record_chat_success(
            EndpointSource::PrimaryLocal,
            "gemini-2.5-flash",
            Some(&TokenUsage {
                prompt_tokens: Some(120),
                completion_tokens: Some(80),
                total_tokens: Some(200),
            }),
        );
        store.record_error(EndpointSource::PrimaryLocal, "gemini-2.5-flash", true);
        store.record_failover();
        store.record_chat_success(
            EndpointSource::BackupServer,
            "llama-3.3-70b",
            Some(&TokenUsage {
                prompt_tokens: Some(300),
                completion_tokens: Some(150),
                total_tokens: Some(450),
            }),
        );
        store.record_transcription_success(EndpointSource::PrimaryLocal, "whisper-large-v3", 12345);

        // Recharge depuis le disque pour vérifier la persistance.
        let reloaded = LlmUsageStore::load_or_new(path);
        let snap = reloaded.snapshot();
        assert_eq!(snap.total_requests, 3);
        assert_eq!(snap.total_prompt_tokens, 420);
        assert_eq!(snap.total_completion_tokens, 230);
        assert_eq!(snap.total_tokens, 650);
        assert_eq!(snap.total_failovers, 1);
        assert_eq!(snap.total_rate_limits, 1);
        assert_eq!(snap.by_model.len(), 3);
        assert_eq!(snap.by_model[0].model, "llama-3.3-70b");

        let empty = reloaded.reset();
        assert_eq!(empty.total_requests, 0);
        assert!(empty.by_model.is_empty());
    }
}
