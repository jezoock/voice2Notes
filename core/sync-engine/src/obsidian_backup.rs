//! Source optionnelle **Obsidian** : synchronise le working tree Markdown du vault
//! voice2Notes avec un dossier local servant de vault Obsidian (dossier synchronisé
//! par Obsidian Sync, iCloud, Syncthing…).
//!
//! Même stratégie que les autres backups : manifeste SHA-256, 3-way diff, copies de
//! conflit préservées. Le dossier `.obsidian/` (réglages Obsidian) n'est jamais touché.

use crate::conflicts::{conflict_copy_path_for, SyncConflict};
use crate::manifest::{
    diff_manifests, scan_working_tree, WorkingTreeManifest, SYNC_MANIFEST_FILENAME,
};
use crate::{SyncBackend, SyncBackendKind, SyncError, SyncReport};
use async_trait::async_trait;
use chrono::Utc;
use std::fs;
use std::path::{Path, PathBuf};
use voice2notes_git_vault::{GitAuthor, GitRepo};

#[derive(Debug, Clone)]
pub struct ObsidianConfig {
    /// Chemin absolu du dossier du vault Obsidian.
    pub vault_dir: PathBuf,
}

pub struct ObsidianBackend {
    vault_root: PathBuf,
    config: ObsidianConfig,
    author: GitAuthor,
}

impl ObsidianBackend {
    pub fn new(vault_root: impl AsRef<Path>, config: ObsidianConfig, author: GitAuthor) -> Self {
        Self {
            vault_root: vault_root.as_ref().to_path_buf(),
            config,
            author,
        }
    }

    fn check_dir(&self) -> Result<(), SyncError> {
        if self.config.vault_dir.as_os_str().is_empty() {
            return Err(SyncError::InvalidConfig(
                "chemin du vault Obsidian manquant".to_string(),
            ));
        }
        fs::create_dir_all(&self.config.vault_dir).map_err(|e| SyncError::ConnectionFailed {
            backend: SyncBackendKind::ObsidianVault,
            reason: format!("dossier Obsidian inaccessible : {e}"),
        })
    }

    /// Scanne le vault Obsidian en ignorant `.obsidian/` et `.trash/`.
    fn scan_obsidian(&self) -> Result<WorkingTreeManifest, SyncError> {
        let mut manifest =
            scan_working_tree(&self.config.vault_dir).map_err(|e| SyncError::Io(e.to_string()))?;
        manifest
            .files
            .retain(|path, _| !path.starts_with(".obsidian/") && !path.starts_with(".trash/"));
        Ok(manifest)
    }
}

#[async_trait]
impl SyncBackend for ObsidianBackend {
    fn kind(&self) -> SyncBackendKind {
        SyncBackendKind::ObsidianVault
    }

    async fn test_connection(&self) -> Result<(), SyncError> {
        self.check_dir()
    }

    async fn sync_now(&self) -> Result<SyncReport, SyncError> {
        self.check_dir()?;
        let local =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let base_path = self
            .vault_root
            .join(".git")
            .join("voice2notes-obsidian-base.json");
        let base: WorkingTreeManifest = fs::read_to_string(&base_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        let remote = self.scan_obsidian()?;

        let diff = diff_manifests(&local, &base, &remote);
        let mut pushed_files = 0usize;
        let mut pulled_files = 0usize;
        let mut conflicts = Vec::new();

        for rel in &diff.to_upload {
            copy_file(&self.vault_root, &self.config.vault_dir, rel)?;
            pushed_files += 1;
        }
        for rel in &diff.to_download {
            copy_file(&self.config.vault_dir, &self.vault_root, rel)?;
            pulled_files += 1;
        }
        for rel in &diff.conflicts {
            let copy_rel = conflict_copy_path_for(rel, "obsidian");
            let src = self.config.vault_dir.join(rel);
            if src.is_file() {
                let dst = self.vault_root.join(&copy_rel);
                if let Some(parent) = dst.parent() {
                    fs::create_dir_all(parent).map_err(|e| SyncError::Io(e.to_string()))?;
                }
                fs::copy(&src, &dst).map_err(|e| SyncError::Io(e.to_string()))?;
                conflicts.push(SyncConflict {
                    relative_path: rel.clone(),
                    conflict_copy_path: copy_rel,
                });
            }
        }

        if pulled_files > 0 || !conflicts.is_empty() {
            let repo =
                GitRepo::open(&self.vault_root).map_err(|e| SyncError::Vault(e.to_string()))?;
            repo.commit_all(
                "sync(obsidian): importe modifications distantes",
                &self.author,
            )
            .map_err(|e| SyncError::Vault(e.to_string()))?;
        }

        let final_manifest =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let bytes =
            serde_json::to_vec_pretty(&final_manifest).map_err(|e| SyncError::Io(e.to_string()))?;
        let _ = fs::write(&base_path, &bytes);
        let _ = fs::write(self.config.vault_dir.join(SYNC_MANIFEST_FILENAME), &bytes);

        Ok(SyncReport {
            backend: SyncBackendKind::ObsidianVault,
            pulled_files,
            pushed_files,
            conflicts,
            synced_at: Utc::now(),
        })
    }

    async fn download_only(&self) -> Result<SyncReport, SyncError> {
        self.check_dir()?;
        let local =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let remote = self.scan_obsidian()?;
        let mut pulled_files = 0usize;

        for (rel, entry) in &remote.files {
            if local
                .files
                .get(rel)
                .is_some_and(|l| l.sha256 == entry.sha256)
            {
                continue;
            }
            copy_file(&self.config.vault_dir, &self.vault_root, rel)?;
            pulled_files += 1;
        }

        if pulled_files > 0 {
            let repo =
                GitRepo::open(&self.vault_root).map_err(|e| SyncError::Vault(e.to_string()))?;
            repo.commit_all(
                "sync(obsidian): téléchargement depuis Obsidian",
                &self.author,
            )
            .map_err(|e| SyncError::Vault(e.to_string()))?;
        }

        let base_path = self
            .vault_root
            .join(".git")
            .join("voice2notes-obsidian-base.json");
        let final_manifest =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        if let Ok(bytes) = serde_json::to_vec_pretty(&final_manifest) {
            let _ = fs::write(&base_path, &bytes);
        }

        Ok(SyncReport {
            backend: SyncBackendKind::ObsidianVault,
            pulled_files,
            pushed_files: 0,
            conflicts: Vec::new(),
            synced_at: Utc::now(),
        })
    }

    async fn push_from_local(&self) -> Result<SyncReport, SyncError> {
        self.check_dir()?;
        let local =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let remote = self.scan_obsidian()?;
        let mut pushed_files = 0usize;

        for (rel, entry) in &local.files {
            if remote
                .files
                .get(rel)
                .is_some_and(|r| r.sha256 == entry.sha256)
            {
                continue;
            }
            copy_file(&self.vault_root, &self.config.vault_dir, rel)?;
            pushed_files += 1;
        }

        let base_path = self
            .vault_root
            .join(".git")
            .join("voice2notes-obsidian-base.json");
        if let Ok(bytes) = serde_json::to_vec_pretty(&local) {
            let _ = fs::write(&base_path, &bytes);
            let _ = fs::write(self.config.vault_dir.join(SYNC_MANIFEST_FILENAME), &bytes);
        }

        Ok(SyncReport {
            backend: SyncBackendKind::ObsidianVault,
            pulled_files: 0,
            pushed_files,
            conflicts: Vec::new(),
            synced_at: Utc::now(),
        })
    }
}

fn copy_file(from_root: &Path, to_root: &Path, rel: &str) -> Result<(), SyncError> {
    let src = from_root.join(rel);
    let dst = to_root.join(rel);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| SyncError::Io(e.to_string()))?;
    }
    fs::copy(&src, &dst)
        .map(|_| ())
        .map_err(|e| SyncError::Io(format!("copie {rel} : {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;
    use voice2notes_git_vault::GitVault;

    #[tokio::test]
    async fn syncs_both_ways_with_obsidian_folder() {
        let local = TempDir::new().unwrap();
        let obsidian = TempDir::new().unwrap();
        let _vault = GitVault::init_or_open(local.path(), GitAuthor::default()).unwrap();
        fs::write(local.path().join("a.md"), "# A").unwrap();
        fs::write(obsidian.path().join("b.md"), "# B").unwrap();
        fs::create_dir_all(obsidian.path().join(".obsidian")).unwrap();
        fs::write(obsidian.path().join(".obsidian/app.json"), "{}").unwrap();

        let backend = ObsidianBackend::new(
            local.path(),
            ObsidianConfig {
                vault_dir: obsidian.path().to_path_buf(),
            },
            GitAuthor::default(),
        );
        let report = backend.sync_now().await.unwrap();
        assert_eq!(report.pushed_files, 1);
        assert_eq!(report.pulled_files, 1);
        assert!(obsidian.path().join("a.md").is_file());
        assert!(local.path().join("b.md").is_file());
        assert!(!local.path().join(".obsidian").exists());
    }

    #[tokio::test]
    async fn download_only_pulls_without_modifying_obsidian() {
        let local = TempDir::new().unwrap();
        let obsidian = TempDir::new().unwrap();
        let _vault = GitVault::init_or_open(local.path(), GitAuthor::default()).unwrap();
        fs::write(local.path().join("only-local.md"), "# Local").unwrap();
        fs::write(obsidian.path().join("from-obsidian.md"), "# Obsidian").unwrap();

        let backend = ObsidianBackend::new(
            local.path(),
            ObsidianConfig {
                vault_dir: obsidian.path().to_path_buf(),
            },
            GitAuthor::default(),
        );
        let report = backend.download_only().await.unwrap();
        assert_eq!(report.pulled_files, 1);
        assert_eq!(report.pushed_files, 0);
        assert!(local.path().join("from-obsidian.md").is_file());
        assert!(!obsidian.path().join("only-local.md").exists());
    }
}
