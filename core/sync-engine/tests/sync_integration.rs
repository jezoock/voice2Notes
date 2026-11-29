//! Tests d'intégration bout-en-bout de la synchronisation :
//! 1. Multi-appareils (Téléphone <-> Bare Git Remote <-> Desktop) + conflit + résolution
//! 2. Backup FTP mode passif (working tree Markdown hors `.git/`)
//! 3. Backup Google Drive REST v3 (working tree Markdown hors `.git/`)

use git2::{Repository, RepositoryInitOptions};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use voice2notes_git_vault::{GitAuthor, GitVault, NoteFrontmatter, NoteSource};
use voice2notes_sync_engine::{
    list_vault_conflicts, resolve_vault_conflict, ConflictResolution, FtpBackupBackend,
    FtpBackupConfig, GitRemoteBackend, GitRemoteConfig, GoogleDriveBackupBackend,
    GoogleDriveBackupConfig, SyncBackend,
};

#[tokio::test]
async fn git_remote_syncs_phone_and_desktop_and_handles_conflict_safely() {
    let bare_dir = TempDir::new().unwrap();
    let phone_dir = TempDir::new().unwrap();
    let desktop_dir = TempDir::new().unwrap();

    // 1. Bare Git Remote partagé (simule GitHub/GitLab/Gitea)
    let mut bare_opts = RepositoryInitOptions::new();
    bare_opts.bare(true).initial_head("main");
    Repository::init_opts(bare_dir.path(), &bare_opts).unwrap();
    let remote_url = bare_dir.path().to_string_lossy().to_string();

    let remote_cfg = GitRemoteConfig {
        remote_url: remote_url.clone(),
        branch: "main".to_string(),
        auto_push: true,
        auth_token: None,
    };

    // 2. Téléphone crée une note et pousse vers le remote
    let phone = GitVault::init_or_open(phone_dir.path(), GitAuthor::default()).unwrap();
    let fm = NoteFrontmatter::new("Notes", Some("Theme-A".to_string()), NoteSource::Voice);
    phone
        .create_note(
            "Theme-A/notes.md",
            Some(&fm),
            "# Notes\n\nVersion initiale",
            None,
        )
        .unwrap();

    let phone_sync =
        GitRemoteBackend::new(phone.root(), remote_cfg.clone(), GitAuthor::default(), None);
    phone_sync.test_connection().await.unwrap();
    let r1 = phone_sync.sync_now().await.unwrap();
    assert_eq!(r1.pushed_files, 1);

    // 3. Desktop clone/synchronise et récupère la note
    let mut desktop_init = RepositoryInitOptions::new();
    desktop_init.initial_head("main");
    let desktop_repo = Repository::init_opts(desktop_dir.path(), &desktop_init).unwrap();
    drop(desktop_repo);
    let desktop_sync = GitRemoteBackend::new(
        desktop_dir.path(),
        remote_cfg.clone(),
        GitAuthor {
            name: "Desktop".to_string(),
            email: "desktop@local".to_string(),
        },
        None,
    );
    let r2 = desktop_sync.sync_now().await.unwrap();
    assert_eq!(r2.pulled_files, 1);
    let desktop = GitVault::init_or_open(desktop_dir.path(), GitAuthor::default()).unwrap();
    assert!(desktop
        .read_note("Theme-A/notes.md")
        .unwrap()
        .body
        .contains("Version initiale"));

    // 4. Modification concurrente sur la même note (Téléphone vs Desktop) -> Conflit préservé !
    phone
        .update_note(
            "Theme-A/notes.md",
            Some(&fm),
            "# Notes\n\nModifié sur le téléphone",
            Some("phone: edit"),
        )
        .unwrap();
    phone_sync.sync_now().await.unwrap();

    desktop
        .update_note(
            "Theme-A/notes.md",
            Some(&fm),
            "# Notes\n\nModifié sur le PC",
            Some("desktop: edit"),
        )
        .unwrap();

    let r3 = desktop_sync.sync_now().await.unwrap();
    assert_eq!(r3.conflicts.len(), 1);

    let open_conflicts = list_vault_conflicts(&desktop).unwrap();
    assert_eq!(open_conflicts.len(), 1);
    assert!(open_conflicts[0].local_content.contains("PC"));
    assert!(open_conflicts[0].remote_content.contains("téléphone"));

    // 5. Résolution par fusion manuelle/IA + suppression de la copie `.conflict-*`
    resolve_vault_conflict(
        &desktop,
        &open_conflicts[0].conflict_copy_path,
        ConflictResolution::ReplaceWithMerged {
            merged_markdown: "# Notes\n\nModifié sur le téléphone ET sur le PC".to_string(),
        },
    )
    .unwrap();
    assert!(list_vault_conflicts(&desktop).unwrap().is_empty());
    assert!(desktop
        .read_note("Theme-A/notes.md")
        .unwrap()
        .body
        .contains("ET sur le PC"));
}

#[tokio::test]
async fn ftp_backup_uploads_and_restores_markdown_without_touching_git() {
    let storage: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let store_srv = Arc::clone(&storage);

    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let store = Arc::clone(&store_srv);
            tokio::spawn(async move {
                let (read_half, mut writer) = stream.into_split();
                let mut reader = BufReader::new(read_half);
                let _ = writer.write_all(b"220 Mock FTP Ready\r\n").await;
                let mut pasv_listener: Option<TcpListener> = None;

                let mut line = String::new();
                while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                    let cmd = line.trim().to_string();
                    line.clear();
                    if cmd.starts_with("USER ") {
                        let _ = writer.write_all(b"331 Password required\r\n").await;
                    } else if cmd.starts_with("PASS ") {
                        let _ = writer.write_all(b"230 Logged in\r\n").await;
                    } else if cmd.starts_with("TYPE ") || cmd.starts_with("MKD ") {
                        let _ = writer.write_all(b"200 OK\r\n").await;
                    } else if cmd == "PASV" {
                        let dl = TcpListener::bind("127.0.0.1:0").await.unwrap();
                        let port = dl.local_addr().unwrap().port();
                        pasv_listener = Some(dl);
                        let resp = format!(
                            "227 Entering Passive Mode (127,0,0,1,{},{})\r\n",
                            port / 256,
                            port % 256
                        );
                        let _ = writer.write_all(resp.as_bytes()).await;
                    } else if let Some(path) = cmd.strip_prefix("STOR ") {
                        let dl = pasv_listener.take().unwrap();
                        let _ = writer.write_all(b"150 Opening data connection\r\n").await;
                        let (mut ds, _) = dl.accept().await.unwrap();
                        let mut data = Vec::new();
                        let _ = ds.read_to_end(&mut data).await;
                        store.lock().unwrap().insert(path.to_string(), data);
                        let _ = writer.write_all(b"226 Transfer complete\r\n").await;
                    } else if let Some(path) = cmd.strip_prefix("RETR ") {
                        let dl = pasv_listener.take().unwrap();
                        let maybe = store.lock().unwrap().get(path).cloned();
                        if let Some(bytes) = maybe {
                            let _ = writer.write_all(b"150 Sending file\r\n").await;
                            let (mut ds, _) = dl.accept().await.unwrap();
                            let _ = ds.write_all(&bytes).await;
                            let _ = ds.shutdown().await;
                            let _ = writer.write_all(b"226 Transfer complete\r\n").await;
                        } else {
                            let _ = writer.write_all(b"550 File not found\r\n").await;
                        }
                    } else if cmd == "QUIT" {
                        let _ = writer.write_all(b"221 Bye\r\n").await;
                        break;
                    }
                }
            });
        }
    });

    let src_dir = TempDir::new().unwrap();
    let dst_dir = TempDir::new().unwrap();
    let src_vault = GitVault::init_or_open(src_dir.path(), GitAuthor::default()).unwrap();
    let fm = NoteFrontmatter::new("Backup FTP", Some("Theme-A".to_string()), NoteSource::Voice);
    src_vault
        .create_note(
            "Theme-A/ftp-test.md",
            Some(&fm),
            "# FTP\n\nDonnées sauvées",
            None,
        )
        .unwrap();

    let cfg = FtpBackupConfig {
        host_port: addr.to_string(),
        username: "user".to_string(),
        password: "secret".to_string(),
        remote_dir: "/backup".to_string(),
    };

    let src_ftp = FtpBackupBackend::new(src_vault.root(), cfg.clone(), GitAuthor::default());
    let up = src_ftp.sync_now().await.unwrap();
    assert_eq!(up.pushed_files, 1);

    // Vérifie qu'aucun fichier `.git/` n'a été envoyé sur le serveur FTP.
    assert!(storage.lock().unwrap().keys().all(|k| !k.contains(".git/")));

    // Un second appareil récupère les notes depuis le backup FTP + auto-commit local.
    let dst_vault = GitVault::init_or_open(dst_dir.path(), GitAuthor::default()).unwrap();
    let dst_ftp = FtpBackupBackend::new(dst_vault.root(), cfg, GitAuthor::default());
    let down = dst_ftp.sync_now().await.unwrap();
    assert_eq!(down.pulled_files, 1);
    assert!(dst_vault
        .read_note("Theme-A/ftp-test.md")
        .unwrap()
        .body
        .contains("Données sauvées"));
}

#[tokio::test]
async fn gdrive_backup_uploads_and_restores_markdown_safely() {
    // Store simulé Google Drive : id -> (name, bytes)
    type DriveStore = Arc<Mutex<HashMap<String, (String, Vec<u8>)>>>;
    let files: DriveStore = Arc::new(Mutex::new(HashMap::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let files_srv = Arc::clone(&files);

    tokio::spawn(async move {
        let mut next_id = 1u64;
        while let Ok((mut stream, _)) = listener.accept().await {
            let store = Arc::clone(&files_srv);
            next_id += 1;
            let assigned_id = format!("file_{next_id}");
            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(8192);
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                };
                let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let first_line = headers.lines().next().unwrap_or_default();
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or_default().to_string();
                let path = parts.next().unwrap_or_default().to_string();
                let content_len: usize = headers
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            v.trim().parse().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);
                let mut body = buf[header_end + 4..].to_vec();
                while body.len() < content_len {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&chunk[..n]);
                }
                body.truncate(content_len);

                let (status, content_type, resp_bytes) = if method == "GET"
                    && path.contains("alt=media")
                {
                    let id = path
                        .trim_start_matches("/drive/v3/files/")
                        .split('?')
                        .next()
                        .unwrap_or_default();
                    let found = store.lock().unwrap().get(id).map(|(_, b)| b.clone());
                    match found {
                        Some(b) => (200, "application/octet-stream", b),
                        None => (404, "application/json", b"{}".to_vec()),
                    }
                } else if method == "GET" && path.starts_with("/drive/v3/files") {
                    let list: Vec<_> = store
                        .lock()
                        .unwrap()
                        .iter()
                        .map(|(id, (name, _))| json!({ "id": id, "name": name }))
                        .collect();
                    (
                        200,
                        "application/json",
                        json!({ "files": list }).to_string().into_bytes(),
                    )
                } else if method == "POST" && path.starts_with("/upload/drive/v3/files") {
                    // Extrait metadata JSON + payload binaire du multipart/related
                    let raw = String::from_utf8_lossy(&body);
                    let sections: Vec<&str> = raw.split("--voice2notes_drive_boundary").collect();
                    if sections.len() >= 3 {
                        let meta_part = sections[1].split("\r\n\r\n").nth(1).unwrap_or("{}").trim();
                        let meta: serde_json::Value =
                            serde_json::from_str(meta_part).unwrap_or_else(|_| json!({}));
                        let name = meta["name"].as_str().unwrap_or("unknown").to_string();
                        let payload_str = sections[2]
                            .split_once("\r\n\r\n")
                            .map(|(_, p)| p.trim_end_matches("\r\n"))
                            .unwrap_or_default();
                        store
                            .lock()
                            .unwrap()
                            .insert(assigned_id.clone(), (name, payload_str.as_bytes().to_vec()));
                    }
                    (
                        200,
                        "application/json",
                        json!({ "id": assigned_id }).to_string().into_bytes(),
                    )
                } else if method == "PATCH" && path.starts_with("/upload/drive/v3/files/") {
                    let id = path
                        .trim_start_matches("/upload/drive/v3/files/")
                        .split('?')
                        .next()
                        .unwrap_or_default();
                    if let Some(entry) = store.lock().unwrap().get_mut(id) {
                        entry.1 = body;
                    }
                    (
                        200,
                        "application/json",
                        json!({ "id": id }).to_string().into_bytes(),
                    )
                } else {
                    (404, "application/json", b"{}".to_vec())
                };

                let head = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    resp_bytes.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&resp_bytes).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    let src_dir = TempDir::new().unwrap();
    let dst_dir = TempDir::new().unwrap();
    let src_vault = GitVault::init_or_open(src_dir.path(), GitAuthor::default()).unwrap();
    let fm = NoteFrontmatter::new(
        "Backup Drive",
        Some("Perso".to_string()),
        NoteSource::Manual,
    );
    src_vault
        .create_note("Perso/drive.md", Some(&fm), "# Drive\n\nSynchro OK", None)
        .unwrap();

    let mut cfg = GoogleDriveBackupConfig::new("oauth-token", "folder-123");
    cfg.api_base_url = format!("http://{addr}");

    let src_gd =
        GoogleDriveBackupBackend::new(src_vault.root(), cfg.clone(), GitAuthor::default()).unwrap();
    let up = src_gd.sync_now().await.unwrap();
    assert_eq!(up.pushed_files, 1);

    let dst_vault = GitVault::init_or_open(dst_dir.path(), GitAuthor::default()).unwrap();
    let dst_gd =
        GoogleDriveBackupBackend::new(dst_vault.root(), cfg, GitAuthor::default()).unwrap();
    let down = dst_gd.sync_now().await.unwrap();
    assert_eq!(down.pulled_files, 1);
    assert!(dst_vault
        .read_note("Perso/drive.md")
        .unwrap()
        .body
        .contains("Synchro OK"));
}
