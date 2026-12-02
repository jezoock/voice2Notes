//! Backend de backup optionnel **Google Drive** via API REST v3 (`reqwest` + `rustls`).
//!
//! Synchronise uniquement les fichiers Markdown du working tree (hors `.git/`)
//! à l'aide du manifeste SHA-256 `.voice2notes-sync.json` stocké dans le dossier
//! Google Drive configuré.

use crate::conflicts::{conflict_copy_path_for, SyncConflict};
use crate::manifest::{
    diff_manifests, scan_working_tree, WorkingTreeManifest, SYNC_MANIFEST_FILENAME,
};
use crate::{SyncBackend, SyncBackendKind, SyncError, SyncReport};
use async_trait::async_trait;
use chrono::Utc;
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use voice2notes_git_vault::{GitAuthor, GitRepo};

pub const DEFAULT_GDRIVE_API_BASE: &str = "https://www.googleapis.com";

#[derive(Debug, Clone)]
pub struct GoogleDriveBackupConfig {
    /// Jeton d'accès OAuth2 (Bearer) valide avec scope `drive.file`.
    pub access_token: String,
    /// Identifiant du dossier Google Drive dédié au backup.
    pub folder_id: String,
    /// Base URL de l'API (défaut `https://www.googleapis.com`, surchargeable pour tests).
    pub api_base_url: String,
}

impl GoogleDriveBackupConfig {
    pub fn new(access_token: impl Into<String>, folder_id: impl Into<String>) -> Self {
        Self {
            access_token: access_token.into(),
            folder_id: folder_id.into(),
            api_base_url: DEFAULT_GDRIVE_API_BASE.to_string(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct DriveFileList {
    files: Vec<DriveFileEntry>,
}

#[derive(Debug, Deserialize)]
struct DriveFileEntry {
    id: String,
    name: String,
}

pub struct GoogleDriveBackupBackend {
    vault_root: PathBuf,
    config: GoogleDriveBackupConfig,
    author: GitAuthor,
    http: Client,
}

impl GoogleDriveBackupBackend {
    pub fn new(
        vault_root: impl AsRef<Path>,
        config: GoogleDriveBackupConfig,
        author: GitAuthor,
    ) -> Result<Self, SyncError> {
        let http = Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::GoogleDriveBackup,
                reason: e.to_string(),
            })?;
        Ok(Self {
            vault_root: vault_root.as_ref().to_path_buf(),
            config,
            author,
            http,
        })
    }

    fn api_base(&self) -> String {
        self.config.api_base_url.trim_end_matches('/').to_string()
    }

    async fn list_folder_files(&self) -> Result<HashMap<String, String>, SyncError> {
        let url = format!(
            "{}/drive/v3/files?q='{}'+in+parents+and+trashed=false&fields=files(id,name)&pageSize=1000",
            self.api_base(),
            self.config.folder_id
        );
        let resp = self
            .http
            .get(url)
            .bearer_auth(&self.config.access_token)
            .send()
            .await
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::GoogleDriveBackup,
                reason: e.to_string(),
            })?;
        if !resp.status().is_success() {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::GoogleDriveBackup,
                reason: format!("Google Drive list HTTP {}", resp.status().as_u16()),
            });
        }
        let parsed: DriveFileList = resp.json().await.map_err(|e| SyncError::ConnectionFailed {
            backend: SyncBackendKind::GoogleDriveBackup,
            reason: format!("réponse Drive invalide : {e}"),
        })?;
        Ok(parsed.files.into_iter().map(|f| (f.name, f.id)).collect())
    }

    async fn download_file(&self, file_id: &str) -> Result<Vec<u8>, SyncError> {
        let url = format!("{}/drive/v3/files/{file_id}?alt=media", self.api_base());
        let resp = self
            .http
            .get(url)
            .bearer_auth(&self.config.access_token)
            .send()
            .await
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::GoogleDriveBackup,
                reason: e.to_string(),
            })?;
        if !resp.status().is_success() {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::GoogleDriveBackup,
                reason: format!("Google Drive download HTTP {}", resp.status().as_u16()),
            });
        }
        resp.bytes()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| SyncError::Io(e.to_string()))
    }

    async fn upsert_file(
        &self,
        existing_id: Option<&str>,
        rel_name: &str,
        bytes: &[u8],
    ) -> Result<(), SyncError> {
        if let Some(id) = existing_id {
            let url = format!(
                "{}/upload/drive/v3/files/{id}?uploadType=media",
                self.api_base()
            );
            let resp = self
                .http
                .patch(url)
                .bearer_auth(&self.config.access_token)
                .header("Content-Type", "application/octet-stream")
                .body(bytes.to_vec())
                .send()
                .await
                .map_err(|e| SyncError::ConnectionFailed {
                    backend: SyncBackendKind::GoogleDriveBackup,
                    reason: e.to_string(),
                })?;
            if !resp.status().is_success() {
                return Err(SyncError::ConnectionFailed {
                    backend: SyncBackendKind::GoogleDriveBackup,
                    reason: format!("Google Drive PATCH HTTP {}", resp.status().as_u16()),
                });
            }
            return Ok(());
        }

        // Création multipart/related (métadonnées JSON + contenu binaire).
        let boundary = "voice2notes_drive_boundary";
        let meta = json!({
            "name": rel_name,
            "parents": [self.config.folder_id]
        })
        .to_string();
        let mut payload = Vec::with_capacity(meta.len() + bytes.len() + 256);
        payload.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        payload.extend_from_slice(bytes);
        payload.extend_from_slice(format!("\r\n--{boundary}--").as_bytes());

        let url = format!(
            "{}/upload/drive/v3/files?uploadType=multipart",
            self.api_base()
        );
        let resp = self
            .http
            .post(url)
            .bearer_auth(&self.config.access_token)
            .header(
                "Content-Type",
                format!("multipart/related; boundary={boundary}"),
            )
            .body(payload)
            .send()
            .await
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::GoogleDriveBackup,
                reason: e.to_string(),
            })?;
        if !resp.status().is_success() {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::GoogleDriveBackup,
                reason: format!("Google Drive POST HTTP {}", resp.status().as_u16()),
            });
        }
        Ok(())
    }
}

#[async_trait]
impl SyncBackend for GoogleDriveBackupBackend {
    fn kind(&self) -> SyncBackendKind {
        SyncBackendKind::GoogleDriveBackup
    }

    async fn test_connection(&self) -> Result<(), SyncError> {
        let _ = self.list_folder_files().await?;
        Ok(())
    }

    async fn sync_now(&self) -> Result<SyncReport, SyncError> {
        let remote_files = self.list_folder_files().await?;
        let local_manifest =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let base_manifest_path = self
            .vault_root
            .join(".git")
            .join("voice2notes-gdrive-base.json");
        let base_manifest: WorkingTreeManifest = fs::read_to_string(&base_manifest_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();

        let remote_manifest: WorkingTreeManifest =
            if let Some(manifest_id) = remote_files.get(SYNC_MANIFEST_FILENAME) {
                match self.download_file(manifest_id).await {
                    Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
                    Err(_) => WorkingTreeManifest::default(),
                }
            } else {
                WorkingTreeManifest::default()
            };

        let diff = diff_manifests(&local_manifest, &base_manifest, &remote_manifest);
        let mut pushed_files = 0usize;
        let mut pulled_files = 0usize;
        let mut conflicts = Vec::new();

        for rel in &diff.to_upload {
            let bytes = fs::read(self.vault_root.join(rel))
                .map_err(|e| SyncError::Io(format!("lecture {rel} : {e}")))?;
            self.upsert_file(remote_files.get(rel).map(String::as_str), rel, &bytes)
                .await?;
            pushed_files += 1;
        }

        for rel in &diff.to_download {
            if let Some(file_id) = remote_files.get(rel) {
                let bytes = self.download_file(file_id).await?;
                let abs = self.vault_root.join(rel);
                if let Some(parent) = abs.parent() {
                    fs::create_dir_all(parent).map_err(|e| SyncError::Io(e.to_string()))?;
                }
                fs::write(&abs, bytes).map_err(|e| SyncError::Io(e.to_string()))?;
                pulled_files += 1;
            }
        }

        for rel in &diff.conflicts {
            if let Some(file_id) = remote_files.get(rel) {
                if let Ok(bytes) = self.download_file(file_id).await {
                    let copy_rel = conflict_copy_path_for(rel, "gdrive");
                    let abs = self.vault_root.join(&copy_rel);
                    if let Some(parent) = abs.parent() {
                        fs::create_dir_all(parent).map_err(|e| SyncError::Io(e.to_string()))?;
                    }
                    fs::write(&abs, bytes).map_err(|e| SyncError::Io(e.to_string()))?;
                    conflicts.push(SyncConflict {
                        relative_path: rel.clone(),
                        conflict_copy_path: copy_rel,
                    });
                }
            }
        }

        if pulled_files > 0 || !conflicts.is_empty() {
            let repo =
                GitRepo::open(&self.vault_root).map_err(|e| SyncError::Vault(e.to_string()))?;
            repo.commit_all(
                "sync(gdrive): importe modifications distantes",
                &self.author,
            )
            .map_err(|e| SyncError::Vault(e.to_string()))?;
        }

        let final_manifest =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let manifest_bytes =
            serde_json::to_vec_pretty(&final_manifest).map_err(|e| SyncError::Io(e.to_string()))?;
        self.upsert_file(
            remote_files.get(SYNC_MANIFEST_FILENAME).map(String::as_str),
            SYNC_MANIFEST_FILENAME,
            &manifest_bytes,
        )
        .await?;
        let _ = fs::write(&base_manifest_path, &manifest_bytes);

        Ok(SyncReport {
            backend: SyncBackendKind::GoogleDriveBackup,
            pulled_files,
            pushed_files,
            conflicts,
            synced_at: Utc::now(),
        })
    }

    async fn download_only(&self) -> Result<SyncReport, SyncError> {
        let local =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let remote_files = self.list_folder_files().await?;
        let remote: WorkingTreeManifest = match remote_files.get(SYNC_MANIFEST_FILENAME) {
            Some(id) => self
                .download_file(id)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default(),
            None => WorkingTreeManifest::default(),
        };

        let mut pulled_files = 0usize;
        for (rel, id) in &remote_files {
            if rel == SYNC_MANIFEST_FILENAME {
                continue;
            }
            if let Some(re) = remote.files.get(rel) {
                if local.files.get(rel).is_some_and(|l| l.sha256 == re.sha256) {
                    continue;
                }
            }
            let bytes = self.download_file(id).await?;
            let abs = self.vault_root.join(rel);
            if let Some(parent) = abs.parent() {
                fs::create_dir_all(parent).map_err(|e| SyncError::Io(e.to_string()))?;
            }
            fs::write(&abs, bytes).map_err(|e| SyncError::Io(e.to_string()))?;
            pulled_files += 1;
        }

        if pulled_files > 0 {
            let repo =
                GitRepo::open(&self.vault_root).map_err(|e| SyncError::Vault(e.to_string()))?;
            repo.commit_all(
                "sync(gdrive): téléchargement depuis Google Drive",
                &self.author,
            )
            .map_err(|e| SyncError::Vault(e.to_string()))?;
        }

        Ok(SyncReport {
            backend: SyncBackendKind::GoogleDriveBackup,
            pulled_files,
            pushed_files: 0,
            conflicts: Vec::new(),
            synced_at: Utc::now(),
        })
    }

    async fn push_from_local(&self) -> Result<SyncReport, SyncError> {
        let local =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let remote_files = self.list_folder_files().await?;
        let remote: WorkingTreeManifest = match remote_files.get(SYNC_MANIFEST_FILENAME) {
            Some(id) => self
                .download_file(id)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default(),
            None => WorkingTreeManifest::default(),
        };

        let mut pushed_files = 0usize;
        for (rel, entry) in &local.files {
            if remote
                .files
                .get(rel)
                .is_some_and(|r| r.sha256 == entry.sha256)
            {
                continue;
            }
            let bytes = fs::read(self.vault_root.join(rel))
                .map_err(|e| SyncError::Io(format!("lecture {rel} : {e}")))?;
            self.upsert_file(remote_files.get(rel).map(String::as_str), rel, &bytes)
                .await?;
            pushed_files += 1;
        }

        let manifest_bytes =
            serde_json::to_vec_pretty(&local).map_err(|e| SyncError::Io(e.to_string()))?;
        self.upsert_file(
            remote_files.get(SYNC_MANIFEST_FILENAME).map(String::as_str),
            SYNC_MANIFEST_FILENAME,
            &manifest_bytes,
        )
        .await?;
        let base_manifest_path = self
            .vault_root
            .join(".git")
            .join("voice2notes-gdrive-base.json");
        let _ = fs::write(&base_manifest_path, &manifest_bytes);

        Ok(SyncReport {
            backend: SyncBackendKind::GoogleDriveBackup,
            pulled_files: 0,
            pushed_files,
            conflicts: Vec::new(),
            synced_at: Utc::now(),
        })
    }
}
