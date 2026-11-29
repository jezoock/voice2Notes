//! Moteur de synchronisation multi-backends pour `voice2Notes`.
//!
//! Fonctionnement par défaut : **Local + Git Remote** ([`GitRemoteBackend`]).
//! Backends complémentaires servant de backup optionnel : **FTP** ([`FtpBackupBackend`])
//! et **Google Drive** ([`GoogleDriveBackupBackend`]) synchronisant uniquement le
//! working tree Markdown (hors `.git/`) avec un manifeste SHA-256 anti-corruption.

pub mod conflicts;
pub mod ftp_backup;
pub mod gdrive_backup;
pub mod git_remote;
pub mod manifest;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::Path;
use thiserror::Error;
use voice2notes_git_vault::GitAuthor;

pub use conflicts::{
    conflict_copy_path_for, list_vault_conflicts, original_path_from_conflict,
    resolve_vault_conflict, ConflictDetail, ConflictResolution, SyncConflict,
};
pub use ftp_backup::{FtpBackupBackend, FtpBackupConfig};
pub use gdrive_backup::{
    GoogleDriveBackupBackend, GoogleDriveBackupConfig, DEFAULT_GDRIVE_API_BASE,
};
pub use git_remote::GitRemoteBackend;
pub use manifest::{
    diff_manifests, scan_working_tree, sha256_hex, ManifestDiff, ManifestEntry,
    WorkingTreeManifest, SYNC_MANIFEST_FILENAME,
};

#[derive(Debug, Error)]
pub enum SyncError {
    #[error("configuration de synchronisation invalide : {0}")]
    InvalidConfig(String),

    #[error("échec de connexion au backend {backend:?} : {reason}")]
    ConnectionFailed {
        backend: SyncBackendKind,
        reason: String,
    },

    #[error("erreur Git : {0}")]
    Git(String),

    #[error("erreur vault : {0}")]
    Vault(String),

    #[error("erreur I/O : {0}")]
    Io(String),

    #[error("conflit détecté sur {0} fichier(s)")]
    Conflicts(usize),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SyncBackendKind {
    LocalOnly,
    GitRemote,
    FtpBackup,
    SftpBackup,
    GoogleDriveBackup,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitRemoteConfig {
    pub remote_url: String,
    pub branch: String,
    pub auto_push: bool,
    #[serde(default)]
    pub auth_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupTargetConfig {
    pub kind: SyncBackendKind,
    /// Pour FTP : `host:port`. Pour Google Drive : `folder_id`.
    pub endpoint: String,
    pub remote_dir: String,
    pub enabled: bool,
    #[serde(default)]
    pub username: Option<String>,
    /// Mot de passe FTP ou token OAuth2 Google Drive.
    #[serde(default)]
    pub secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncConfig {
    /// Mode principal (Local seul ou Local + Git Remote par défaut).
    pub primary_mode: SyncBackendKind,
    pub git_remote: Option<GitRemoteConfig>,
    /// Backends secondaires facultatifs (FTP/SFTP, Google Drive) utilisés comme backup.
    pub backup_targets: Vec<BackupTargetConfig>,
    pub wifi_only: bool,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            primary_mode: SyncBackendKind::GitRemote,
            git_remote: None,
            backup_targets: Vec::new(),
            wifi_only: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncReport {
    pub backend: SyncBackendKind,
    pub pulled_files: usize,
    pub pushed_files: usize,
    pub conflicts: Vec<SyncConflict>,
    pub synced_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MultiSyncReport {
    pub primary: Option<SyncReport>,
    pub backups: Vec<SyncReport>,
    pub warnings: Vec<String>,
}

/// Contrat commun pour tous les adaptateurs de synchronisation / backup.
#[async_trait]
pub trait SyncBackend: Send + Sync {
    fn kind(&self) -> SyncBackendKind;
    async fn test_connection(&self) -> Result<(), SyncError>;
    async fn sync_now(&self) -> Result<SyncReport, SyncError>;
}

/// Valide la cohérence d'une `SyncConfig`.
pub fn validate_sync_config(config: &SyncConfig) -> Result<(), SyncError> {
    if !matches!(
        config.primary_mode,
        SyncBackendKind::LocalOnly | SyncBackendKind::GitRemote
    ) {
        return Err(SyncError::InvalidConfig(
            "le mode primaire doit être `local_only` ou `git_remote`".to_string(),
        ));
    }

    if let (SyncBackendKind::GitRemote, Some(remote)) = (config.primary_mode, &config.git_remote) {
        if remote.remote_url.trim().is_empty() || remote.branch.trim().is_empty() {
            return Err(SyncError::InvalidConfig(
                "remote_url et branch doivent être renseignés".to_string(),
            ));
        }
    }

    for target in &config.backup_targets {
        if target.enabled && target.endpoint.trim().is_empty() {
            return Err(SyncError::InvalidConfig(format!(
                "endpoint manquant pour le backup {:?}",
                target.kind
            )));
        }
    }

    Ok(())
}

/// Exécute la synchronisation principale (`GitRemote`) puis les backups optionnels
/// activés (`FTP`, `Google Drive`) sans bloquer le fonctionnement local en cas
/// d'indisponibilité d'un backup secondaire.
pub async fn run_configured_sync(
    vault_root: &Path,
    config: &SyncConfig,
    author: &GitAuthor,
) -> Result<MultiSyncReport, SyncError> {
    validate_sync_config(config)?;

    let primary = match (config.primary_mode, &config.git_remote) {
        (SyncBackendKind::GitRemote, Some(remote)) if !remote.remote_url.trim().is_empty() => {
            let backend = GitRemoteBackend::new(
                vault_root,
                remote.clone(),
                author.clone(),
                remote.auth_token.clone(),
            );
            Some(backend.sync_now().await?)
        }
        _ => None,
    };

    let mut backups = Vec::new();
    let mut warnings = Vec::new();

    for target in config.backup_targets.iter().filter(|t| t.enabled) {
        match target.kind {
            SyncBackendKind::FtpBackup => {
                let ftp = FtpBackupBackend::new(
                    vault_root,
                    FtpBackupConfig {
                        host_port: target.endpoint.clone(),
                        username: target
                            .username
                            .clone()
                            .unwrap_or_else(|| "anonymous".to_string()),
                        password: target.secret.clone().unwrap_or_default(),
                        remote_dir: target.remote_dir.clone(),
                    },
                    author.clone(),
                );
                match ftp.sync_now().await {
                    Ok(report) => backups.push(report),
                    Err(err) => warnings.push(format!("Backup FTP ignoré : {err}")),
                }
            }
            SyncBackendKind::GoogleDriveBackup => {
                let gdrive = GoogleDriveBackupBackend::new(
                    vault_root,
                    GoogleDriveBackupConfig::new(
                        target.secret.clone().unwrap_or_default(),
                        target.endpoint.clone(),
                    ),
                    author.clone(),
                )?;
                match gdrive.sync_now().await {
                    Ok(report) => backups.push(report),
                    Err(err) => warnings.push(format!("Backup Google Drive ignoré : {err}")),
                }
            }
            other => {
                warnings.push(format!("Backup {other:?} non supporté dans ce profil"));
            }
        }
    }

    Ok(MultiSyncReport {
        primary,
        backups,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_uses_git_remote_primary_and_validates() {
        let cfg = SyncConfig::default();
        assert_eq!(cfg.primary_mode, SyncBackendKind::GitRemote);
        assert!(validate_sync_config(&cfg).is_ok());
    }

    #[test]
    fn rejects_backup_kind_as_primary_mode() {
        let cfg = SyncConfig {
            primary_mode: SyncBackendKind::FtpBackup,
            ..SyncConfig::default()
        };
        assert!(validate_sync_config(&cfg).is_err());
    }
}
