//! Backend de backup optionnel **FTP** (RFC 959 mode passif) en Rust pur asynchrone.
//!
//! Synchronise uniquement le working tree Markdown (hors `.git/`) à l'aide du
//! manifeste SHA-256 `.voice2notes-sync.json` pour garantir zéro corruption Git.

use crate::conflicts::{conflict_copy_path_for, SyncConflict};
use crate::manifest::{
    diff_manifests, scan_working_tree, WorkingTreeManifest, SYNC_MANIFEST_FILENAME,
};
use crate::{SyncBackend, SyncBackendKind, SyncError, SyncReport};
use async_trait::async_trait;
use chrono::Utc;
use std::fs;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use voice2notes_git_vault::{GitAuthor, GitRepo};

#[derive(Debug, Clone)]
pub struct FtpBackupConfig {
    /// Hôte et port (ex: `"192.168.1.50:21"`).
    pub host_port: String,
    pub username: String,
    pub password: String,
    /// Répertoire cible sur le serveur FTP (ex: `"/voice2notes"`).
    pub remote_dir: String,
}

pub struct FtpBackupBackend {
    vault_root: PathBuf,
    config: FtpBackupConfig,
    author: GitAuthor,
}

impl FtpBackupBackend {
    pub fn new(vault_root: impl AsRef<Path>, config: FtpBackupConfig, author: GitAuthor) -> Self {
        Self {
            vault_root: vault_root.as_ref().to_path_buf(),
            config,
            author,
        }
    }

    async fn connect(&self) -> Result<FtpSession, SyncError> {
        let stream = TcpStream::connect(&self.config.host_port)
            .await
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("connexion FTP {} : {e}", self.config.host_port),
            })?;
        let mut session = FtpSession::new(stream);
        let (code, msg) = session.read_reply().await?;
        if code != 220 {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("bannière FTP inattendue ({code}) : {msg}"),
            });
        }
        session
            .command(&format!("USER {}", self.config.username))
            .await?;
        let (pass_code, pass_msg) = session
            .command(&format!("PASS {}", self.config.password))
            .await?;
        if !(200..300).contains(&pass_code) {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("authentification FTP refusée ({pass_code}) : {pass_msg}"),
            });
        }
        let _ = session.command("TYPE I").await?;
        Ok(session)
    }

    fn remote_path_for(&self, rel: &str) -> String {
        let base = self.config.remote_dir.trim_end_matches('/');
        if base.is_empty() {
            rel.to_string()
        } else {
            format!("{base}/{rel}")
        }
    }
}

#[async_trait]
impl SyncBackend for FtpBackupBackend {
    fn kind(&self) -> SyncBackendKind {
        SyncBackendKind::FtpBackup
    }

    async fn test_connection(&self) -> Result<(), SyncError> {
        let mut session = self.connect().await?;
        let _ = session.command("QUIT").await;
        Ok(())
    }

    async fn sync_now(&self) -> Result<SyncReport, SyncError> {
        let mut session = self.connect().await?;
        let base_dir = self.config.remote_dir.trim_end_matches('/');
        if !base_dir.is_empty() {
            let _ = session.command(&format!("MKD {base_dir}")).await;
        }

        let local_manifest =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let base_manifest_path = self
            .vault_root
            .join(".git")
            .join("voice2notes-ftp-base.json");
        let base_manifest: WorkingTreeManifest = fs::read_to_string(&base_manifest_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();

        let remote_manifest_path = self.remote_path_for(SYNC_MANIFEST_FILENAME);
        let remote_manifest: WorkingTreeManifest = match session.retr(&remote_manifest_path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
            Err(_) => WorkingTreeManifest::default(),
        };

        let diff = diff_manifests(&local_manifest, &base_manifest, &remote_manifest);
        let mut pushed_files = 0usize;
        let mut pulled_files = 0usize;
        let mut conflicts = Vec::new();

        for rel in &diff.to_upload {
            let bytes = fs::read(self.vault_root.join(rel))
                .map_err(|e| SyncError::Io(format!("lecture {rel} : {e}")))?;
            self.ensure_remote_parents(&mut session, rel).await;
            session.stor(&self.remote_path_for(rel), &bytes).await?;
            pushed_files += 1;
        }

        for rel in &diff.to_download {
            let bytes = session.retr(&self.remote_path_for(rel)).await?;
            let abs = self.vault_root.join(rel);
            if let Some(parent) = abs.parent() {
                fs::create_dir_all(parent).map_err(|e| SyncError::Io(e.to_string()))?;
            }
            fs::write(&abs, bytes).map_err(|e| SyncError::Io(e.to_string()))?;
            pulled_files += 1;
        }

        for rel in &diff.conflicts {
            if let Ok(bytes) = session.retr(&self.remote_path_for(rel)).await {
                let copy_rel = conflict_copy_path_for(rel, "ftp");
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

        // Committe localement les fichiers téléchargés ou conflits préservés.
        if pulled_files > 0 || !conflicts.is_empty() {
            let repo =
                GitRepo::open(&self.vault_root).map_err(|e| SyncError::Vault(e.to_string()))?;
            repo.commit_all("sync(ftp): importe modifications distantes", &self.author)
                .map_err(|e| SyncError::Vault(e.to_string()))?;
        }

        // Met à jour le manifeste distant + la base locale.
        let final_manifest =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let manifest_bytes =
            serde_json::to_vec_pretty(&final_manifest).map_err(|e| SyncError::Io(e.to_string()))?;
        session.stor(&remote_manifest_path, &manifest_bytes).await?;
        let _ = fs::write(&base_manifest_path, &manifest_bytes);
        let _ = session.command("QUIT").await;

        Ok(SyncReport {
            backend: SyncBackendKind::FtpBackup,
            pulled_files,
            pushed_files,
            conflicts,
            synced_at: Utc::now(),
        })
    }

    async fn download_only(&self) -> Result<SyncReport, SyncError> {
        let mut session = self.connect().await?;
        let local =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let remote_manifest_path = self.remote_path_for(SYNC_MANIFEST_FILENAME);
        let remote: WorkingTreeManifest = match session.retr(&remote_manifest_path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
            Err(_) => WorkingTreeManifest::default(),
        };
        let mut pulled_files = 0usize;

        for (rel, entry) in &remote.files {
            if local
                .files
                .get(rel)
                .is_some_and(|l| l.sha256 == entry.sha256)
            {
                continue;
            }
            let bytes = session.retr(&self.remote_path_for(rel)).await?;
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
            repo.commit_all("sync(ftp): téléchargement depuis FTP", &self.author)
                .map_err(|e| SyncError::Vault(e.to_string()))?;
        }
        let _ = session.command("QUIT").await;

        Ok(SyncReport {
            backend: SyncBackendKind::FtpBackup,
            pulled_files,
            pushed_files: 0,
            conflicts: Vec::new(),
            synced_at: Utc::now(),
        })
    }

    async fn push_from_local(&self) -> Result<SyncReport, SyncError> {
        let mut session = self.connect().await?;
        let base_dir = self.config.remote_dir.trim_end_matches('/');
        if !base_dir.is_empty() {
            let _ = session.command(&format!("MKD {base_dir}")).await;
        }
        let local =
            scan_working_tree(&self.vault_root).map_err(|e| SyncError::Io(e.to_string()))?;
        let remote_manifest_path = self.remote_path_for(SYNC_MANIFEST_FILENAME);
        let remote: WorkingTreeManifest = match session.retr(&remote_manifest_path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
            Err(_) => WorkingTreeManifest::default(),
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
            self.ensure_remote_parents(&mut session, rel).await;
            session.stor(&self.remote_path_for(rel), &bytes).await?;
            pushed_files += 1;
        }

        let manifest_bytes =
            serde_json::to_vec_pretty(&local).map_err(|e| SyncError::Io(e.to_string()))?;
        session.stor(&remote_manifest_path, &manifest_bytes).await?;
        let base_manifest_path = self
            .vault_root
            .join(".git")
            .join("voice2notes-ftp-base.json");
        let _ = fs::write(&base_manifest_path, &manifest_bytes);
        let _ = session.command("QUIT").await;

        Ok(SyncReport {
            backend: SyncBackendKind::FtpBackup,
            pulled_files: 0,
            pushed_files,
            conflicts: Vec::new(),
            synced_at: Utc::now(),
        })
    }
}

impl FtpBackupBackend {
    async fn ensure_remote_parents(&self, session: &mut FtpSession, rel: &str) {
        let mut parts: Vec<&str> = rel.split('/').collect();
        parts.pop();
        let mut accum = self.config.remote_dir.trim_end_matches('/').to_string();
        for part in parts {
            if part.is_empty() {
                continue;
            }
            if accum.is_empty() {
                accum.push_str(part);
            } else {
                accum.push('/');
                accum.push_str(part);
            }
            let _ = session.command(&format!("MKD {accum}")).await;
        }
    }
}

struct FtpSession {
    reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
    writer: tokio::net::tcp::OwnedWriteHalf,
}

impl FtpSession {
    fn new(stream: TcpStream) -> Self {
        let (read_half, write_half) = stream.into_split();
        Self {
            reader: BufReader::new(read_half),
            writer: write_half,
        }
    }

    async fn read_reply(&mut self) -> Result<(u16, String), SyncError> {
        let mut line = String::new();
        self.reader
            .read_line(&mut line)
            .await
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("lecture réponse FTP : {e}"),
            })?;
        let trimmed = line.trim().to_string();
        let code: u16 = trimmed
            .get(0..3)
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("réponse FTP invalide : {trimmed}"),
            })?;
        Ok((code, trimmed))
    }

    async fn command(&mut self, cmd: &str) -> Result<(u16, String), SyncError> {
        self.writer
            .write_all(format!("{cmd}\r\n").as_bytes())
            .await
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("envoi commande FTP : {e}"),
            })?;
        self.read_reply().await
    }

    async fn open_pasv_data(&mut self) -> Result<TcpStream, SyncError> {
        let (code, msg) = self.command("PASV").await?;
        if code != 227 {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("PASV refusé ({code}) : {msg}"),
            });
        }
        let addr = parse_pasv_addr(&msg).ok_or_else(|| SyncError::ConnectionFailed {
            backend: SyncBackendKind::FtpBackup,
            reason: format!("adresse PASV illisible : {msg}"),
        })?;
        TcpStream::connect(&addr)
            .await
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("connexion canal données FTP {addr} : {e}"),
            })
    }

    async fn stor(&mut self, remote_path: &str, bytes: &[u8]) -> Result<(), SyncError> {
        let mut data = self.open_pasv_data().await?;
        let (code, msg) = self.command(&format!("STOR {remote_path}")).await?;
        if code != 150 && code != 125 {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("STOR {remote_path} refusé ({code}) : {msg}"),
            });
        }
        data.write_all(bytes)
            .await
            .map_err(|e| SyncError::Io(e.to_string()))?;
        data.shutdown()
            .await
            .map_err(|e| SyncError::Io(e.to_string()))?;
        drop(data);
        let (done_code, done_msg) = self.read_reply().await?;
        if !(200..300).contains(&done_code) {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("fin STOR invalide ({done_code}) : {done_msg}"),
            });
        }
        Ok(())
    }

    async fn retr(&mut self, remote_path: &str) -> Result<Vec<u8>, SyncError> {
        let mut data = self.open_pasv_data().await?;
        let (code, msg) = self.command(&format!("RETR {remote_path}")).await?;
        if code != 150 && code != 125 {
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::FtpBackup,
                reason: format!("RETR {remote_path} absent ({code}) : {msg}"),
            });
        }
        let mut buf = Vec::new();
        data.read_to_end(&mut buf)
            .await
            .map_err(|e| SyncError::Io(e.to_string()))?;
        drop(data);
        let _ = self.read_reply().await?;
        Ok(buf)
    }
}

fn parse_pasv_addr(reply: &str) -> Option<String> {
    let start = reply.find('(')?;
    let end = reply[start + 1..].find(')')?;
    let nums: Vec<u16> = reply[start + 1..start + 1 + end]
        .split(',')
        .filter_map(|part| part.trim().parse().ok())
        .collect();
    if nums.len() != 6 {
        return None;
    }
    let port = nums[4] * 256 + nums[5];
    Some(format!(
        "{}.{}.{}.{}:{port}",
        nums[0], nums[1], nums[2], nums[3]
    ))
}
