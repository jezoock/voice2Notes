//! Détection et résolution assistée des conflits de synchronisation multi-appareils.
//!
//! Lorsqu'un conflit survient (Git Remote, FTP ou Google Drive), la version distante
//! est écrite dans un fichier frère `<nom>.conflict-<tag>.md` afin de ne jamais perdre
//! de données ni corrompre le dépôt Git. L'utilisateur peut ensuite comparer et
//! résoudre le conflit (Garder local, Garder distant ou Fusionner).

use crate::SyncError;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use voice2notes_git_vault::{GitCommitSummary, GitVault, VaultEntryKind};

pub const CONFLICT_MARKER: &str = ".conflict-";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncConflict {
    pub relative_path: String,
    pub conflict_copy_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConflictDetail {
    pub relative_path: String,
    pub conflict_copy_path: String,
    pub local_content: String,
    pub remote_content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub enum ConflictResolution {
    KeepLocal,
    KeepRemote,
    ReplaceWithMerged { merged_markdown: String },
}

/// Construit le chemin frère `<stem>.conflict-<tag>.<ext>` pour conserver la
/// version distante sans écraser la note locale.
pub fn conflict_copy_path_for(relative_path: &str, tag: &str) -> String {
    let ts = Utc::now().format("%Y%m%d%H%M%S");
    if let Some(stem) = relative_path.strip_suffix(".md") {
        format!("{stem}{CONFLICT_MARKER}{tag}-{ts}.md")
    } else {
        format!("{relative_path}{CONFLICT_MARKER}{tag}-{ts}")
    }
}

/// Retrouve le chemin d'origine associé à un fichier `.conflict-<tag>.md`.
pub fn original_path_from_conflict(conflict_path: &str) -> Option<String> {
    let idx = conflict_path.find(CONFLICT_MARKER)?;
    let prefix = &conflict_path[..idx];
    if conflict_path.ends_with(".md") {
        Some(format!("{prefix}.md"))
    } else {
        Some(prefix.to_string())
    }
}

/// Liste tous les conflits ouverts dans le vault avec leurs contenus local et distant.
pub fn list_vault_conflicts(vault: &GitVault) -> Result<Vec<ConflictDetail>, SyncError> {
    let entries = vault
        .list_tree()
        .map_err(|e| SyncError::Vault(e.to_string()))?;
    let mut details = Vec::new();

    for entry in entries {
        if entry.kind != VaultEntryKind::MarkdownFile
            || !entry.relative_path.contains(CONFLICT_MARKER)
        {
            continue;
        }
        let Some(original_path) = original_path_from_conflict(&entry.relative_path) else {
            continue;
        };
        let remote_content = vault
            .read_note(&entry.relative_path)
            .map(|d| d.body)
            .unwrap_or_default();
        let local_content = vault
            .read_note(&original_path)
            .map(|d| d.body)
            .unwrap_or_default();
        details.push(ConflictDetail {
            relative_path: original_path,
            conflict_copy_path: entry.relative_path,
            local_content,
            remote_content,
        });
    }

    Ok(details)
}

/// Résout un conflit et crée un commit Git propre en supprimant le fichier `.conflict-*`.
pub fn resolve_vault_conflict(
    vault: &GitVault,
    conflict_copy_path: &str,
    resolution: ConflictResolution,
) -> Result<Option<GitCommitSummary>, SyncError> {
    let original_path = original_path_from_conflict(conflict_copy_path).ok_or_else(|| {
        SyncError::InvalidConfig(format!(
            "chemin de conflit non reconnu : {conflict_copy_path}"
        ))
    })?;

    match resolution {
        ConflictResolution::KeepLocal => {}
        ConflictResolution::KeepRemote => {
            let remote_doc = vault
                .read_note(conflict_copy_path)
                .map_err(|e| SyncError::Vault(e.to_string()))?;
            if vault.read_note(&original_path).is_ok() {
                let local_doc = vault
                    .read_note(&original_path)
                    .map_err(|e| SyncError::Vault(e.to_string()))?;
                vault
                    .update_note(
                        &original_path,
                        remote_doc
                            .frontmatter
                            .as_ref()
                            .or(local_doc.frontmatter.as_ref()),
                        &remote_doc.body,
                        Some(&format!(
                            "sync: résout conflit sur {original_path} (distant)"
                        )),
                    )
                    .map_err(|e| SyncError::Vault(e.to_string()))?;
            } else {
                vault
                    .create_note(
                        &original_path,
                        remote_doc.frontmatter.as_ref(),
                        &remote_doc.body,
                        Some(&format!("sync: restaure {original_path} depuis conflit")),
                    )
                    .map_err(|e| SyncError::Vault(e.to_string()))?;
            }
        }
        ConflictResolution::ReplaceWithMerged { merged_markdown } => {
            let local_doc = vault.read_note(&original_path).ok();
            let fm = local_doc.and_then(|d| d.frontmatter);
            if vault.read_note(&original_path).is_ok() {
                vault
                    .update_note(
                        &original_path,
                        fm.as_ref(),
                        &merged_markdown,
                        Some(&format!("sync: fusionne conflit sur {original_path}")),
                    )
                    .map_err(|e| SyncError::Vault(e.to_string()))?;
            } else {
                vault
                    .create_note(
                        &original_path,
                        fm.as_ref(),
                        &merged_markdown,
                        Some(&format!("sync: crée fusion sur {original_path}")),
                    )
                    .map_err(|e| SyncError::Vault(e.to_string()))?;
            }
        }
    }

    vault
        .delete_entry(
            conflict_copy_path,
            Some(&format!(
                "sync: nettoie fichier de conflit {conflict_copy_path}"
            )),
        )
        .map_err(|e| SyncError::Vault(e.to_string()))
}
