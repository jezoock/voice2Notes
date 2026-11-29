//! Index vectoriel ultra-léger en Rust pur utilisant `POST /v1/embeddings` de
//! `FreeLLMAPI` pour la recherche sémantique sur le dépôt Git Markdown (Phase 2).

use crate::schema::WorkflowError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use voice2notes_git_vault::{GitVault, VaultEntryKind};
use voice2notes_llm_client::{EmbeddingsRequest, FreeLlmRouter};

const SEMANTIC_INDEX_FILE: &str = ".git/voice2notes-semantic-index.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexedNoteVector {
    pub relative_path: String,
    pub title: String,
    pub content_sha256: String,
    pub snippet: String,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SemanticIndexData {
    pub notes: BTreeMap<String, IndexedNoteVector>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SemanticSearchHit {
    pub relative_path: String,
    pub title: String,
    pub snippet: String,
    pub similarity: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SemanticIndexReport {
    pub total_indexed: usize,
    pub updated_count: usize,
}

pub struct SemanticIndex {
    index_path: PathBuf,
    data: SemanticIndexData,
}

impl SemanticIndex {
    pub fn load_or_new(vault: &GitVault) -> Self {
        let index_path = vault.root().join(SEMANTIC_INDEX_FILE);
        let data = fs::read_to_string(&index_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SemanticIndexData>(&raw).ok())
            .unwrap_or_default();
        Self { index_path, data }
    }

    /// Ré-indexe de manière incrémentale uniquement les notes Markdown modifiées
    /// (détection par SHA-256 pour économiser les tokens d'embeddings).
    pub async fn sync_with_vault(
        &mut self,
        vault: &GitVault,
        router: &FreeLlmRouter,
    ) -> Result<SemanticIndexReport, WorkflowError> {
        struct PendingEmbed {
            path: String,
            title: String,
            hash: String,
            snippet: String,
            embed_text: String,
        }

        let entries = vault.list_tree()?;
        let mut live_paths = Vec::new();
        let mut to_embed: Vec<PendingEmbed> = Vec::new();

        for entry in entries {
            if entry.kind != VaultEntryKind::MarkdownFile
                || entry.relative_path.starts_with("_inbox/")
            {
                continue;
            }
            live_paths.push(entry.relative_path.clone());
            let Ok(doc) = vault.read_note(&entry.relative_path) else {
                continue;
            };
            let title = doc
                .frontmatter
                .as_ref()
                .map(|fm| fm.title.clone())
                .unwrap_or_else(|| entry.name.clone());
            let hash = hash_text(&doc.body);
            let unchanged = self
                .data
                .notes
                .get(&entry.relative_path)
                .is_some_and(|existing| existing.content_sha256 == hash);
            if !unchanged {
                let snippet = doc
                    .body
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .unwrap_or_default()
                    .chars()
                    .take(160)
                    .collect();
                let embed_text: String = format!("{title}\n\n{}", doc.body)
                    .chars()
                    .take(2_500)
                    .collect();
                to_embed.push(PendingEmbed {
                    path: entry.relative_path,
                    title,
                    hash,
                    snippet,
                    embed_text,
                });
            }
        }

        self.data
            .notes
            .retain(|path, _| live_paths.iter().any(|p| p == path));

        let mut updated_count = 0usize;
        if !to_embed.is_empty() {
            let inputs: Vec<String> = to_embed
                .iter()
                .map(|item| item.embed_text.clone())
                .collect();
            let resp = router
                .create_embeddings(&EmbeddingsRequest::new(inputs))
                .await?;

            for (item, vector) in to_embed.into_iter().zip(resp.embeddings.into_iter()) {
                self.data.notes.insert(
                    item.path.clone(),
                    IndexedNoteVector {
                        relative_path: item.path,
                        title: item.title,
                        content_sha256: item.hash,
                        snippet: item.snippet,
                        vector,
                    },
                );
                updated_count += 1;
            }
        }

        if let Some(parent) = self.index_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let serialized = serde_json::to_string(&self.data).unwrap_or_else(|_| "{}".to_string());
        fs::write(&self.index_path, serialized)?;

        Ok(SemanticIndexReport {
            total_indexed: self.data.notes.len(),
            updated_count,
        })
    }

    /// Recherche par similarité cosinus sur les vecteurs stockés.
    pub async fn search(
        &self,
        router: &FreeLlmRouter,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SemanticSearchHit>, WorkflowError> {
        if self.data.notes.is_empty() || query.trim().is_empty() {
            return Ok(Vec::new());
        }
        let resp = router
            .create_embeddings(&EmbeddingsRequest::new(vec![query.to_string()]))
            .await?;
        let Some(query_vec) = resp.embeddings.first() else {
            return Ok(Vec::new());
        };

        let mut hits: Vec<SemanticSearchHit> = self
            .data
            .notes
            .values()
            .map(|item| SemanticSearchHit {
                relative_path: item.relative_path.clone(),
                title: item.title.clone(),
                snippet: item.snippet.clone(),
                similarity: cosine_similarity(query_vec, &item.vector),
            })
            .collect();

        hits.sort_by(|a, b| b.similarity.total_cmp(&a.similarity));
        hits.truncate(limit);
        Ok(hits)
    }
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut norm_a = 0.0f32;
    let mut norm_b = 0.0f32;
    for (x, y) in a.iter().zip(b.iter()) {
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom == 0.0 {
        0.0
    } else {
        dot / denom
    }
}

fn hash_text(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}
