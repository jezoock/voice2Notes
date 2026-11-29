//! Manifeste SHA-256 léger du working tree Markdown (strictement hors `.git/`).
//!
//! Utilisé par les backends de backup (FTP/SFTP, Google Drive) pour effectuer
//! une synchronisation incrémentale sans jamais transférer ni corrompre `.git/`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

pub const SYNC_MANIFEST_FILENAME: &str = ".voice2notes-sync.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManifestEntry {
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct WorkingTreeManifest {
    pub updated_at: Option<DateTime<Utc>>,
    pub files: BTreeMap<String, ManifestEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ManifestDiff {
    pub to_upload: Vec<String>,
    pub to_download: Vec<String>,
    pub conflicts: Vec<String>,
}

/// Calcule le SHA-256 hexadécimal d'un tampon d'octets.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

/// Scanne l'ensemble des fichiers du working tree d'un vault en ignorant `.git/`
/// et le fichier de manifeste lui-même.
pub fn scan_working_tree(vault_root: &Path) -> Result<WorkingTreeManifest, std::io::Error> {
    let mut files = BTreeMap::new();
    collect_files(vault_root, vault_root, &mut files)?;
    Ok(WorkingTreeManifest {
        updated_at: Some(Utc::now()),
        files,
    })
}

fn collect_files(
    root: &Path,
    current: &Path,
    out: &mut BTreeMap<String, ManifestEntry>,
) -> Result<(), std::io::Error> {
    for entry in fs::read_dir(current)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str == ".git" || name_str == SYNC_MANIFEST_FILENAME || name_str == ".gitkeep" {
            continue;
        }
        let abs = entry.path();
        if abs.is_dir() {
            collect_files(root, &abs, out)?;
        } else if abs.is_file() {
            let bytes = fs::read(&abs)?;
            let rel = abs
                .strip_prefix(root)
                .map_err(std::io::Error::other)?
                .components()
                .filter_map(|c| c.as_os_str().to_str())
                .collect::<Vec<_>>()
                .join("/");
            out.insert(
                rel,
                ManifestEntry {
                    sha256: sha256_hex(&bytes),
                    size_bytes: bytes.len() as u64,
                },
            );
        }
    }
    Ok(())
}

/// Calcule les fichiers à envoyer, télécharger ou marquer en conflit entre l'état
/// local, le dernier manifeste synchronisé connu (`base`), et l'état distant.
pub fn diff_manifests(
    local: &WorkingTreeManifest,
    base: &WorkingTreeManifest,
    remote: &WorkingTreeManifest,
) -> ManifestDiff {
    let mut diff = ManifestDiff::default();
    let mut all_paths: Vec<&String> = local.files.keys().chain(remote.files.keys()).collect();
    all_paths.sort();
    all_paths.dedup();

    for path in all_paths {
        let l = local.files.get(path);
        let b = base.files.get(path);
        let r = remote.files.get(path);

        match (l, r) {
            (Some(le), Some(re)) if le.sha256 == re.sha256 => {}
            (Some(le), None) => {
                // Présent uniquement en local -> upload (sauf si supprimé côté distant mais inchangé localement)
                let unchanged_since_base = b.is_some_and(|be| be.sha256 == le.sha256);
                if !unchanged_since_base {
                    diff.to_upload.push(path.clone());
                }
            }
            (None, Some(_)) => {
                // Présent uniquement sur le backup distant -> download
                diff.to_download.push(path.clone());
            }
            (Some(le), Some(re)) => {
                let local_changed = b.is_none_or(|be| be.sha256 != le.sha256);
                let remote_changed = b.is_none_or(|be| be.sha256 != re.sha256);
                if local_changed && remote_changed {
                    diff.conflicts.push(path.clone());
                } else if local_changed {
                    diff.to_upload.push(path.clone());
                } else {
                    diff.to_download.push(path.clone());
                }
            }
            (None, None) => {}
        }
    }

    diff
}
