//! Synchronisation par défaut **Local + Git Remote**.
//!
//! - Pour les remotes locaux / `file://` : `fetch`, merge fast-forward ou 3-way
//!   et `push` 100 % natifs via `git2` (`libgit2` vendored sans OpenSSL).
//! - Pour les remotes `https://` / `http://` : test réseau via `reqwest` (`rustls`)
//!   sur `/info/refs?service=git-upload-pack`, transfert via binaire `git` lorsque
//!   disponible (Desktop / Termux) avec header `Authorization` éphémère (jamais
//!   stocké dans `.git/config`), suivi de la même logique sûre de merge / conflits.

use crate::conflicts::{conflict_copy_path_for, SyncConflict};
use crate::{GitRemoteConfig, SyncBackend, SyncBackendKind, SyncError, SyncReport};
use async_trait::async_trait;
use chrono::Utc;
use git2::{build::CheckoutBuilder, Oid, Repository, Signature};
use reqwest::Client;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
use voice2notes_git_vault::GitAuthor;

pub struct GitRemoteBackend {
    vault_root: PathBuf,
    config: GitRemoteConfig,
    author: GitAuthor,
    auth_token: Option<String>,
}

impl GitRemoteBackend {
    pub fn new(
        vault_root: impl AsRef<Path>,
        config: GitRemoteConfig,
        author: GitAuthor,
        auth_token: Option<String>,
    ) -> Self {
        Self {
            vault_root: vault_root.as_ref().to_path_buf(),
            config,
            author,
            auth_token,
        }
    }

    fn is_http_remote(&self) -> bool {
        let lower = self.config.remote_url.trim().to_lowercase();
        lower.starts_with("https://") || lower.starts_with("http://")
    }

    fn ensure_origin_remote<'a>(
        &self,
        repo: &'a Repository,
    ) -> Result<git2::Remote<'a>, SyncError> {
        let url = self.config.remote_url.trim();
        match repo.find_remote("origin") {
            Ok(existing) => {
                if existing.url() != Some(url) {
                    repo.remote_set_url("origin", url)
                        .map_err(|e| SyncError::Git(e.to_string()))?;
                    repo.find_remote("origin")
                        .map_err(|e| SyncError::Git(e.to_string()))
                } else {
                    Ok(existing)
                }
            }
            Err(_) => repo
                .remote("origin", url)
                .map_err(|e| SyncError::Git(e.to_string())),
        }
    }

    fn sync_via_libgit2(&self, allow_push: bool) -> Result<SyncReport, SyncError> {
        let repo = Repository::open(&self.vault_root)
            .map_err(|e| SyncError::Git(format!("ouverture repo local : {e}")))?;
        let mut remote = self.ensure_origin_remote(&repo)?;
        let branch = self.config.branch.trim();

        // 1. Fetch depuis le remote (si le remote est vide, on autorise le push initial).
        let fetch_refspec = format!("refs/heads/{branch}:refs/remotes/origin/{branch}");
        let fetch_res = remote.fetch(&[&fetch_refspec], None, None);
        if let Err(err) = fetch_res {
            let msg = err.message().to_lowercase();
            if !msg.contains("not found") && !msg.contains("unborn") {
                return Err(SyncError::ConnectionFailed {
                    backend: SyncBackendKind::GitRemote,
                    reason: err.to_string(),
                });
            }
        }

        let mut pulled_files = 0usize;
        let mut conflicts = Vec::new();

        // 2. Merge (fast-forward ou 3-way avec copie `.conflict-git-*.md` si conflit).
        let remote_ref_name = format!("refs/remotes/origin/{branch}");
        if let Ok(remote_ref) = repo.find_reference(&remote_ref_name) {
            if let Some(remote_oid) = remote_ref.target() {
                let (pulled, merge_conflicts) = self.merge_remote_oid(&repo, branch, remote_oid)?;
                pulled_files = pulled;
                conflicts = merge_conflicts;
            }
        }

        // 3. Push local vers remote.
        let mut pushed_files = 0usize;
        let head_oid = repo.head().ok().and_then(|h| h.target());
        let remote_oid_before_push = repo
            .find_reference(&remote_ref_name)
            .ok()
            .and_then(|r| r.target());

        if allow_push && head_oid.is_some() && head_oid != remote_oid_before_push {
            let push_refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
            remote
                .push(&[&push_refspec], None)
                .map_err(|e| SyncError::Git(format!("échec git push : {e}")))?;
            pushed_files = 1;
        }

        Ok(SyncReport {
            backend: SyncBackendKind::GitRemote,
            pulled_files,
            pushed_files,
            conflicts,
            synced_at: Utc::now(),
        })
    }

    fn merge_remote_oid(
        &self,
        repo: &Repository,
        branch: &str,
        remote_oid: Oid,
    ) -> Result<(usize, Vec<SyncConflict>), SyncError> {
        let remote_commit = repo
            .find_commit(remote_oid)
            .map_err(|e| SyncError::Git(e.to_string()))?;

        let Ok(head) = repo.head() else {
            // Dépôt local sans commit : on adopte directement le commit distant.
            let refname = format!("refs/heads/{branch}");
            repo.reference(&refname, remote_oid, true, "sync: checkout initial")
                .map_err(|e| SyncError::Git(e.to_string()))?;
            repo.set_head(&refname)
                .map_err(|e| SyncError::Git(e.to_string()))?;
            let mut cb = CheckoutBuilder::new();
            cb.force();
            repo.checkout_head(Some(&mut cb))
                .map_err(|e| SyncError::Git(e.to_string()))?;
            return Ok((1, Vec::new()));
        };

        let local_commit = head
            .peel_to_commit()
            .map_err(|e| SyncError::Git(e.to_string()))?;
        let local_oid = local_commit.id();

        if local_oid == remote_oid {
            return Ok((0, Vec::new()));
        }

        // Déjà en avance sur le remote -> rien à merger, juste à pousser.
        if repo
            .graph_descendant_of(local_oid, remote_oid)
            .unwrap_or(false)
        {
            return Ok((0, Vec::new()));
        }

        // Fast-forward pur possible.
        if repo
            .graph_descendant_of(remote_oid, local_oid)
            .unwrap_or(false)
        {
            let refname = format!("refs/heads/{branch}");
            repo.reference(&refname, remote_oid, true, "sync: fast-forward")
                .map_err(|e| SyncError::Git(e.to_string()))?;
            repo.set_head(&refname)
                .map_err(|e| SyncError::Git(e.to_string()))?;
            let mut cb = CheckoutBuilder::new();
            cb.force();
            repo.checkout_head(Some(&mut cb))
                .map_err(|e| SyncError::Git(e.to_string()))?;
            return Ok((1, Vec::new()));
        }

        // Merge 3-way réel via libgit2.
        let mut merged_index = repo
            .merge_commits(&local_commit, &remote_commit, None)
            .map_err(|e| SyncError::Git(format!("merge_commits : {e}")))?;

        let mut conflicts = Vec::new();
        if merged_index.has_conflicts() {
            // Extrait chaque version distante en conflit dans `<note>.conflict-git-*.md`
            // et conserve la version locale proprement pour permettre un commit de merge sain.
            let mut conflict_entries = Vec::new();
            let conflict_iter = merged_index
                .conflicts()
                .map_err(|e| SyncError::Git(e.to_string()))?;
            for entry in conflict_iter.flatten() {
                if let (Some(ours), Some(theirs)) = (entry.our, entry.their) {
                    let path = String::from_utf8_lossy(&ours.path).to_string();
                    conflict_entries.push((path, ours.id, theirs.id));
                }
            }

            // Rebase l'index sur l'arbre local + ajouts non conflictuels du remote + copies `.conflict-git-*`.
            let local_tree = local_commit
                .tree()
                .map_err(|e| SyncError::Git(e.to_string()))?;
            let mut work_index = repo.index().map_err(|e| SyncError::Git(e.to_string()))?;
            work_index
                .read_tree(&local_tree)
                .map_err(|e| SyncError::Git(e.to_string()))?;

            // Ajoute les fichiers non conflictuels issus du remote.
            let remote_tree = remote_commit
                .tree()
                .map_err(|e| SyncError::Git(e.to_string()))?;
            remote_tree
                .walk(git2::TreeWalkMode::PreOrder, |dir, entry| {
                    if entry.kind() == Some(git2::ObjectType::Blob) {
                        let full = if dir.is_empty() {
                            entry.name().unwrap_or_default().to_string()
                        } else {
                            format!("{dir}{}", entry.name().unwrap_or_default())
                        };
                        let is_conflicting = conflict_entries.iter().any(|(p, _, _)| p == &full);
                        if !is_conflicting && local_tree.get_path(Path::new(&full)).is_err() {
                            if let Ok(blob) = repo.find_blob(entry.id()) {
                                let abs = self.vault_root.join(&full);
                                if let Some(parent) = abs.parent() {
                                    let _ = fs::create_dir_all(parent);
                                }
                                let _ = fs::write(&abs, blob.content());
                                let _ = work_index.add_path(Path::new(&full));
                            }
                        }
                    }
                    git2::TreeWalkResult::Ok
                })
                .map_err(|e| SyncError::Git(e.to_string()))?;

            for (path, _ours_id, theirs_id) in conflict_entries {
                let copy_rel = conflict_copy_path_for(&path, "git");
                if let Ok(blob) = repo.find_blob(theirs_id) {
                    let abs = self.vault_root.join(&copy_rel);
                    if let Some(parent) = abs.parent() {
                        fs::create_dir_all(parent).map_err(|e| SyncError::Io(e.to_string()))?;
                    }
                    fs::write(&abs, blob.content()).map_err(|e| SyncError::Io(e.to_string()))?;
                    work_index
                        .add_path(Path::new(&copy_rel))
                        .map_err(|e| SyncError::Git(e.to_string()))?;
                    conflicts.push(SyncConflict {
                        relative_path: path,
                        conflict_copy_path: copy_rel,
                    });
                }
            }

            work_index
                .write()
                .map_err(|e| SyncError::Git(e.to_string()))?;
            let tree_id = work_index
                .write_tree()
                .map_err(|e| SyncError::Git(e.to_string()))?;
            let tree = repo
                .find_tree(tree_id)
                .map_err(|e| SyncError::Git(e.to_string()))?;
            let sig = Signature::now(&self.author.name, &self.author.email)
                .map_err(|e| SyncError::Git(e.to_string()))?;
            repo.commit(
                Some("HEAD"),
                &sig,
                &sig,
                "sync: merge avec copies de conflit préservées",
                &tree,
                &[&local_commit, &remote_commit],
            )
            .map_err(|e| SyncError::Git(e.to_string()))?;
            return Ok((1, conflicts));
        }

        // Merge 3-way sans conflit : écrit l'arbre fusionné et crée le commit de merge.
        let tree_id = merged_index
            .write_tree_to(repo)
            .map_err(|e| SyncError::Git(e.to_string()))?;
        let tree = repo
            .find_tree(tree_id)
            .map_err(|e| SyncError::Git(e.to_string()))?;
        let sig = Signature::now(&self.author.name, &self.author.email)
            .map_err(|e| SyncError::Git(e.to_string()))?;
        repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            "sync: merge automatique depuis origin",
            &tree,
            &[&local_commit, &remote_commit],
        )
        .map_err(|e| SyncError::Git(e.to_string()))?;

        let mut cb = CheckoutBuilder::new();
        cb.force();
        repo.checkout_head(Some(&mut cb))
            .map_err(|e| SyncError::Git(e.to_string()))?;

        Ok((1, Vec::new()))
    }

    fn sync_http_via_git_cli(&self, allow_push: bool) -> Result<SyncReport, SyncError> {
        let branch = self.config.branch.trim();
        let url = self.config.remote_url.trim();

        let mut fetch_cmd = Command::new("git");
        fetch_cmd.current_dir(&self.vault_root);
        if let Some(token) = &self.auth_token {
            fetch_cmd
                .arg("-c")
                .arg(format!("http.extraHeader=Authorization: Bearer {token}"));
        }
        let fetch_out = fetch_cmd
            .args([
                "fetch",
                url,
                &format!("refs/heads/{branch}:refs/remotes/origin/{branch}"),
            ])
            .output()
            .map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::GitRemote,
                reason: format!("binaire git indisponible pour remote HTTPS ({e})"),
            })?;

        if !fetch_out.status.success() {
            let stderr = String::from_utf8_lossy(&fetch_out.stderr);
            if !stderr.to_lowercase().contains("couldn't find remote ref") {
                return Err(SyncError::ConnectionFailed {
                    backend: SyncBackendKind::GitRemote,
                    reason: stderr.trim().to_string(),
                });
            }
        }

        let repo = Repository::open(&self.vault_root).map_err(|e| SyncError::Git(e.to_string()))?;
        let remote_ref_name = format!("refs/remotes/origin/{branch}");
        let mut pulled_files = 0;
        let mut conflicts = Vec::new();
        if let Ok(remote_ref) = repo.find_reference(&remote_ref_name) {
            if let Some(oid) = remote_ref.target() {
                let (p, c) = self.merge_remote_oid(&repo, branch, oid)?;
                pulled_files = p;
                conflicts = c;
            }
        }

        let mut pushed_files = 0usize;
        if allow_push {
            let mut push_cmd = Command::new("git");
            push_cmd.current_dir(&self.vault_root);
            if let Some(token) = &self.auth_token {
                push_cmd
                    .arg("-c")
                    .arg(format!("http.extraHeader=Authorization: Bearer {token}"));
            }
            let push_out = push_cmd
                .args(["push", url, &format!("HEAD:refs/heads/{branch}")])
                .output()
                .map_err(|e| SyncError::Git(e.to_string()))?;
            if !push_out.status.success() {
                return Err(SyncError::Git(
                    String::from_utf8_lossy(&push_out.stderr).trim().to_string(),
                ));
            }
            pushed_files = 1;
        }

        Ok(SyncReport {
            backend: SyncBackendKind::GitRemote,
            pulled_files,
            pushed_files,
            conflicts,
            synced_at: Utc::now(),
        })
    }
}

#[async_trait]
impl SyncBackend for GitRemoteBackend {
    fn kind(&self) -> SyncBackendKind {
        SyncBackendKind::GitRemote
    }

    async fn test_connection(&self) -> Result<(), SyncError> {
        let url = self.config.remote_url.trim();
        if url.is_empty() {
            return Err(SyncError::InvalidConfig("remote_url vide".to_string()));
        }

        if self.is_http_remote() {
            let probe_url = format!(
                "{}/info/refs?service=git-upload-pack",
                url.trim_end_matches('/')
            );
            let client = Client::builder()
                .timeout(Duration::from_secs(6))
                .build()
                .map_err(|e| SyncError::ConnectionFailed {
                    backend: SyncBackendKind::GitRemote,
                    reason: e.to_string(),
                })?;
            let mut req = client.get(probe_url);
            if let Some(token) = &self.auth_token {
                req = req.bearer_auth(token);
            }
            let resp = req.send().await.map_err(|e| SyncError::ConnectionFailed {
                backend: SyncBackendKind::GitRemote,
                reason: e.to_string(),
            })?;
            if resp.status().is_success() {
                return Ok(());
            }
            return Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::GitRemote,
                reason: format!("HTTP {}", resp.status().as_u16()),
            });
        }

        // Remote local ou file://
        let path_str = url.strip_prefix("file://").unwrap_or(url);
        if Path::new(path_str).exists() {
            Ok(())
        } else {
            Err(SyncError::ConnectionFailed {
                backend: SyncBackendKind::GitRemote,
                reason: format!("dépôt distant introuvable : {path_str}"),
            })
        }
    }

    async fn sync_now(&self) -> Result<SyncReport, SyncError> {
        if self.is_http_remote() {
            self.sync_http_via_git_cli(true)
        } else {
            self.sync_via_libgit2(true)
        }
    }

    async fn download_only(&self) -> Result<SyncReport, SyncError> {
        if self.is_http_remote() {
            self.sync_http_via_git_cli(false)
        } else {
            self.sync_via_libgit2(false)
        }
    }
}
