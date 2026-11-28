//! Moteur de synchronisation multi-backends pour `voice2Notes`.
//!
//! Fonctionnement par défaut : **Local + Git Remote**.
//! Backends complémentaires servant de backup optionnel : **FTP/SFTP** puis
//! **Google Drive** (synchronisation du working tree Markdown hors `.git/`).

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum SyncError {
    #[error("configuration de synchronisation invalide : {0}")]
    InvalidConfig(String),

    #[error("échec de connexion au backend {backend:?} : {reason}")]
    ConnectionFailed {
        backend: SyncBackendKind,
        reason: String,
    },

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
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupTargetConfig {
    pub kind: SyncBackendKind,
    pub endpoint: String,
    pub remote_dir: String,
    pub enabled: bool,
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
pub struct SyncConflict {
    pub relative_path: String,
    pub conflict_copy_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncReport {
    pub backend: SyncBackendKind,
    pub pulled_files: usize,
    pub pushed_files: usize,
    pub conflicts: Vec<SyncConflict>,
    pub synced_at: DateTime<Utc>,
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
