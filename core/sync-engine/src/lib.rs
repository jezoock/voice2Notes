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
pub mod obsidian_backup;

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
pub use obsidian_backup::{ObsidianBackend, ObsidianConfig};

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
    ObsidianVault,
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
    /// Identifiant stable de la source (référencé par `source_of_truth`).
    #[serde(default)]
    pub id: String,
    /// Nom d'affichage choisi par l'utilisateur.
    #[serde(default)]
    pub name: String,
    pub kind: SyncBackendKind,
    /// Pour FTP : `host:port`. Pour Google Drive : `folder_id`.
    /// Pour Obsidian : chemin du dossier du vault.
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
    /// Source de vérité : `"local"`, `"git"` ou l'`id` d'une cible de backup.
    #[serde(default)]
    pub source_of_truth: Option<String>,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            primary_mode: SyncBackendKind::GitRemote,
            git_remote: None,
            backup_targets: Vec::new(),
            wifi_only: false,
            source_of_truth: None,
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
    /// Télécharge uniquement les fichiers depuis la source vers le vault local (sans push).
    async fn download_only(&self) -> Result<SyncReport, SyncError> {
        self.sync_now().await
    }
    /// Propage le contenu du vault local vers la source (utilisé pour l'alignement sur la source de vérité).
    async fn push_from_local(&self) -> Result<SyncReport, SyncError> {
        self.sync_now().await
    }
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

fn target_label(target: &BackupTargetConfig) -> String {
    if target.name.trim().is_empty() {
        format!("{:?}", target.kind)
    } else {
        target.name.clone()
    }
}

/// Synchronise une cible de backup unique (FTP, Google Drive, Obsidian).
pub async fn run_backup_target(
    vault_root: &Path,
    target: &BackupTargetConfig,
    author: &GitAuthor,
) -> Result<SyncReport, SyncError> {
    match target.kind {
        SyncBackendKind::FtpBackup => {
            FtpBackupBackend::new(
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
            )
            .sync_now()
            .await
        }
        SyncBackendKind::GoogleDriveBackup => {
            GoogleDriveBackupBackend::new(
                vault_root,
                GoogleDriveBackupConfig::new(
                    target.secret.clone().unwrap_or_default(),
                    target.endpoint.clone(),
                ),
                author.clone(),
            )?
            .sync_now()
            .await
        }
        SyncBackendKind::ObsidianVault => {
            ObsidianBackend::new(
                vault_root,
                ObsidianConfig {
                    vault_dir: target.endpoint.trim().into(),
                },
                author.clone(),
            )
            .sync_now()
            .await
        }
        other => Err(SyncError::InvalidConfig(format!(
            "backup {other:?} non supporté dans ce profil"
        ))),
    }
}

/// Teste la connexion d'une cible de backup sans transférer de fichier.
pub async fn test_backup_target(
    vault_root: &Path,
    target: &BackupTargetConfig,
    author: &GitAuthor,
) -> Result<(), SyncError> {
    match target.kind {
        SyncBackendKind::FtpBackup => {
            FtpBackupBackend::new(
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
            )
            .test_connection()
            .await
        }
        SyncBackendKind::GoogleDriveBackup => {
            GoogleDriveBackupBackend::new(
                vault_root,
                GoogleDriveBackupConfig::new(
                    target.secret.clone().unwrap_or_default(),
                    target.endpoint.clone(),
                ),
                author.clone(),
            )?
            .test_connection()
            .await
        }
        SyncBackendKind::ObsidianVault => {
            ObsidianBackend::new(
                vault_root,
                ObsidianConfig {
                    vault_dir: target.endpoint.trim().into(),
                },
                author.clone(),
            )
            .test_connection()
            .await
        }
        other => Err(SyncError::InvalidConfig(format!(
            "backup {other:?} non supporté dans ce profil"
        ))),
    }
}

/// Synchronise (bidirectionnellement) une seule source identifiée par `source_id`
/// (`"git"` ou l'`id` d'une cible de backup). Les changements distants sont importés
/// dans le vault local ; les conflits sont conservés sous forme de copies.
pub async fn sync_single_source(
    vault_root: &Path,
    config: &SyncConfig,
    author: &GitAuthor,
    source_id: &str,
) -> Result<SyncReport, SyncError> {
    if source_id == "git" {
        let remote = config
            .git_remote
            .as_ref()
            .filter(|r| !r.remote_url.trim().is_empty())
            .ok_or_else(|| SyncError::InvalidConfig("dépôt Git non configuré".to_string()))?;
        return GitRemoteBackend::new(
            vault_root,
            remote.clone(),
            author.clone(),
            remote.auth_token.clone(),
        )
        .sync_now()
        .await;
    }
    let target = config
        .backup_targets
        .iter()
        .find(|t| t.id == source_id)
        .ok_or_else(|| SyncError::InvalidConfig(format!("source inconnue : {source_id}")))?;
    run_backup_target(vault_root, target, author).await
}

fn build_backup_backend(
    vault_root: &Path,
    target: &BackupTargetConfig,
    author: &GitAuthor,
) -> Result<Box<dyn SyncBackend>, SyncError> {
    match target.kind {
        SyncBackendKind::FtpBackup => Ok(Box::new(FtpBackupBackend::new(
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
        ))),
        SyncBackendKind::GoogleDriveBackup => Ok(Box::new(GoogleDriveBackupBackend::new(
            vault_root,
            GoogleDriveBackupConfig::new(
                target.secret.clone().unwrap_or_default(),
                target.endpoint.clone(),
            ),
            author.clone(),
        )?)),
        SyncBackendKind::ObsidianVault => Ok(Box::new(ObsidianBackend::new(
            vault_root,
            ObsidianConfig {
                vault_dir: target.endpoint.trim().into(),
            },
            author.clone(),
        ))),
        other => Err(SyncError::InvalidConfig(format!(
            "backup {other:?} non supporté dans ce profil"
        ))),
    }
}

/// Télécharge uniquement le contenu d'une source (`"git"` ou id de cible) dans le vault local.
pub async fn download_single_source(
    vault_root: &Path,
    config: &SyncConfig,
    author: &GitAuthor,
    source_id: &str,
) -> Result<SyncReport, SyncError> {
    if source_id == "git" {
        let remote = config
            .git_remote
            .as_ref()
            .filter(|r| !r.remote_url.trim().is_empty())
            .ok_or_else(|| SyncError::InvalidConfig("dépôt Git non configuré".to_string()))?;
        return GitRemoteBackend::new(
            vault_root,
            remote.clone(),
            author.clone(),
            remote.auth_token.clone(),
        )
        .download_only()
        .await;
    }
    let target = config
        .backup_targets
        .iter()
        .find(|t| t.id == source_id)
        .ok_or_else(|| SyncError::InvalidConfig(format!("source inconnue : {source_id}")))?;
    build_backup_backend(vault_root, target, author)?
        .download_only()
        .await
}

/// Teste la connexion d'une source (`"git"` ou id de cible).
pub async fn test_single_source(
    vault_root: &Path,
    config: &SyncConfig,
    author: &GitAuthor,
    source_id: &str,
) -> Result<(), SyncError> {
    if source_id == "git" {
        let remote = config
            .git_remote
            .as_ref()
            .filter(|r| !r.remote_url.trim().is_empty())
            .ok_or_else(|| SyncError::InvalidConfig("dépôt Git non configuré".to_string()))?;
        return GitRemoteBackend::new(
            vault_root,
            remote.clone(),
            author.clone(),
            remote.auth_token.clone(),
        )
        .test_connection()
        .await;
    }
    let target = config
        .backup_targets
        .iter()
        .find(|t| t.id == source_id)
        .ok_or_else(|| SyncError::InvalidConfig(format!("source inconnue : {source_id}")))?;
    test_backup_target(vault_root, target, author).await
}

/// Aligne toutes les sources sur la **source de vérité** : son contenu est d'abord
/// téléchargé dans le vault local (sans écraser la source de vérité), puis propagé
/// vers toutes les autres sources activées.
pub async fn sync_to_source_of_truth(
    vault_root: &Path,
    config: &SyncConfig,
    author: &GitAuthor,
) -> Result<MultiSyncReport, SyncError> {
    validate_sync_config(config)?;
    let truth = config
        .source_of_truth
        .clone()
        .unwrap_or_else(|| "local".to_string());

    let mut primary: Option<SyncReport> = None;
    let mut backups = Vec::new();
    let mut warnings = Vec::new();

    if truth != "local" {
        let pulled = download_single_source(vault_root, config, author, &truth).await?;
        if truth == "git" {
            primary = Some(pulled);
        } else {
            backups.push(pulled);
        }
    }

    if truth != "git" {
        if let (SyncBackendKind::GitRemote, Some(remote)) =
            (config.primary_mode, &config.git_remote)
        {
            if !remote.remote_url.trim().is_empty() {
                let backend = GitRemoteBackend::new(
                    vault_root,
                    remote.clone(),
                    author.clone(),
                    remote.auth_token.clone(),
                );
                match backend.push_from_local().await {
                    Ok(rep) => primary = Some(rep),
                    Err(err) => warnings.push(format!("Git ignoré : {err}")),
                }
            }
        }
    }

    for target in config
        .backup_targets
        .iter()
        .filter(|t| t.enabled && t.id != truth)
    {
        match build_backup_backend(vault_root, target, author) {
            Ok(backend) => match backend.push_from_local().await {
                Ok(rep) => backups.push(rep),
                Err(err) => warnings.push(format!(
                    "Source « {} » ignorée : {err}",
                    target_label(target)
                )),
            },
            Err(err) => warnings.push(format!(
                "Source « {} » ignorée : {err}",
                target_label(target)
            )),
        }
    }

    Ok(MultiSyncReport {
        primary,
        backups,
        warnings,
    })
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
        match run_backup_target(vault_root, target, author).await {
            Ok(report) => backups.push(report),
            Err(err) => warnings.push(format!(
                "Source « {} » ignorée : {err}",
                target_label(target)
            )),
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
