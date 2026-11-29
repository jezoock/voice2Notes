use crate::error::VaultError;
use chrono::{DateTime, Utc};
use git2::{
    DiffFormat, DiffOptions, IndexAddOption, Oid, Repository, RepositoryInitOptions, Signature,
    Sort, Status, StatusOptions,
};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitAuthor {
    pub name: String,
    pub email: String,
}

impl Default for GitAuthor {
    fn default() -> Self {
        Self {
            name: "voice2Notes".to_string(),
            email: "voice2notes@local".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitCommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub message: String,
    pub author: String,
    pub timestamp: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FileChangeState {
    Added,
    Modified,
    Deleted,
    Untracked,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultStatusEntry {
    pub relative_path: String,
    pub state: FileChangeState,
}

/// Wrapper thread-safe (`Send + Sync`) autour de `git2::Repository`.
///
/// `git2::Repository` est `Send` mais `!Sync` ; l'encapsulation dans un `Mutex`
/// garantit que [`GitRepo`] et [`crate::GitVault`] peuvent être partagés dans des
/// futures `Send` (commandes asynchrones Tauri v2, moteur de workflows Phase 2).
pub struct GitRepo {
    repo: Mutex<Repository>,
}

impl GitRepo {
    /// Ouvre un dépôt Git existant à `root`, ou en initialise un nouveau avec la branche `main`.
    pub fn init_or_open(root: &Path) -> Result<Self, VaultError> {
        std::fs::create_dir_all(root)?;
        let repo = if root.join(".git").exists() {
            Repository::open(root)?
        } else {
            let mut opts = RepositoryInitOptions::new();
            opts.initial_head("main");
            Repository::init_opts(root, &opts)?
        };
        Ok(Self {
            repo: Mutex::new(repo),
        })
    }

    pub fn open(root: &Path) -> Result<Self, VaultError> {
        let repo = Repository::open(root)?;
        Ok(Self {
            repo: Mutex::new(repo),
        })
    }

    /// Retourne les fichiers modifiés / non suivis dans le dépôt local.
    pub fn status(&self) -> Result<Vec<VaultStatusEntry>, VaultError> {
        let repo = self.repo.lock().expect("git repo mutex");
        status_with_repo(&repo)
    }

    /// Stage l'ensemble des ajouts, modifications et suppressions puis crée un commit Git.
    ///
    /// Retourne `Ok(None)` s'il n'y a aucun changement à committer.
    pub fn commit_all(
        &self,
        message: &str,
        author: &GitAuthor,
    ) -> Result<Option<GitCommitSummary>, VaultError> {
        let repo = self.repo.lock().expect("git repo mutex");
        if status_with_repo(&repo)?.is_empty() {
            return Ok(None);
        }

        let mut index = repo.index()?;
        index.add_all(["."].iter(), IndexAddOption::DEFAULT, None)?;
        index.update_all(["."].iter(), None)?;
        index.write()?;

        let tree_id = index.write_tree()?;
        let tree = repo.find_tree(tree_id)?;

        let parent_commits: Vec<git2::Commit<'_>> = match repo.head() {
            Ok(head) => match head.peel_to_commit() {
                Ok(commit) => {
                    if commit.tree_id() == tree_id {
                        return Ok(None);
                    }
                    vec![commit]
                }
                Err(_) => Vec::new(),
            },
            Err(_) => Vec::new(),
        };
        let parent_refs: Vec<&git2::Commit<'_>> = parent_commits.iter().collect();

        let sig = Signature::now(&author.name, &author.email)?;
        let oid = repo.commit(Some("HEAD"), &sig, &sig, message, &tree, &parent_refs)?;
        let commit = repo.find_commit(oid)?;
        Ok(Some(commit_to_summary(&commit)))
    }

    /// Retourne l'historique récent des commits (ordre antichronologique).
    pub fn log(&self, limit: usize) -> Result<Vec<GitCommitSummary>, VaultError> {
        let repo = self.repo.lock().expect("git repo mutex");
        let mut revwalk = repo.revwalk()?;
        if revwalk.push_head().is_err() {
            return Ok(Vec::new());
        }
        revwalk.set_sorting(Sort::TIME)?;

        let mut commits = Vec::new();
        for oid_res in revwalk.take(limit) {
            let oid = oid_res?;
            let commit = repo.find_commit(oid)?;
            commits.push(commit_to_summary(&commit));
        }
        Ok(commits)
    }

    /// Retourne les commits ayant créé, modifié ou supprimé le fichier `rel_path`.
    pub fn file_history(
        &self,
        rel_path: &Path,
        limit: usize,
    ) -> Result<Vec<GitCommitSummary>, VaultError> {
        let repo = self.repo.lock().expect("git repo mutex");
        let mut revwalk = repo.revwalk()?;
        if revwalk.push_head().is_err() {
            return Ok(Vec::new());
        }
        revwalk.set_sorting(Sort::TIME)?;

        // libgit2 attend des séparateurs POSIX `/` même sous Windows.
        let posix_path = crate::markdown::rel_path_to_string(rel_path);
        let git_path = Path::new(&posix_path);

        let mut history = Vec::new();
        for oid_res in revwalk {
            if history.len() >= limit {
                break;
            }
            let oid = oid_res?;
            let commit = repo.find_commit(oid)?;
            let commit_tree = commit.tree()?;
            let current_blob = commit_tree.get_path(git_path).ok().map(|e| e.id());

            let changed = if commit.parent_count() == 0 {
                current_blob.is_some()
            } else {
                let parent_tree = commit.parent(0)?.tree()?;
                let parent_blob = parent_tree.get_path(git_path).ok().map(|e| e.id());
                current_blob != parent_blob
            };

            if changed {
                history.push(commit_to_summary(&commit));
            }
        }
        Ok(history)
    }

    /// Génère le diff unifié d'un commit par rapport à son premier parent.
    pub fn commit_diff(&self, oid_str: &str) -> Result<String, VaultError> {
        let repo = self.repo.lock().expect("git repo mutex");
        let oid = Oid::from_str(oid_str)?;
        let commit = repo.find_commit(oid)?;
        let commit_tree = commit.tree()?;
        let parent_tree = if commit.parent_count() > 0 {
            Some(commit.parent(0)?.tree()?)
        } else {
            None
        };

        let mut diff_opts = DiffOptions::new();
        let diff = repo.diff_tree_to_tree(
            parent_tree.as_ref(),
            Some(&commit_tree),
            Some(&mut diff_opts),
        )?;

        let mut patch = String::new();
        diff.print(DiffFormat::Patch, |_delta, _hunk, line| {
            let origin = line.origin();
            if matches!(origin, '+' | '-' | ' ') {
                patch.push(origin);
            }
            if let Ok(text) = std::str::from_utf8(line.content()) {
                patch.push_str(text);
            }
            true
        })?;
        Ok(patch)
    }

    /// Lit le contenu UTF-8 d'un fichier tel qu'il existait dans un commit donné.
    pub fn read_file_at_commit(
        &self,
        rel_path: &Path,
        oid_str: &str,
    ) -> Result<String, VaultError> {
        let repo = self.repo.lock().expect("git repo mutex");
        let oid = Oid::from_str(oid_str)?;
        let commit = repo.find_commit(oid)?;
        let tree = commit.tree()?;
        let posix_path = crate::markdown::rel_path_to_string(rel_path);
        let entry = tree
            .get_path(Path::new(&posix_path))
            .map_err(|_| VaultError::NotFound(posix_path.clone()))?;
        let blob = repo.find_blob(entry.id())?;
        let text = std::str::from_utf8(blob.content())
            .map_err(|e| VaultError::InvalidUtf8(e.to_string()))?;
        Ok(text.to_string())
    }
}

fn status_with_repo(repo: &Repository) -> Result<Vec<VaultStatusEntry>, VaultError> {
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .renames_head_to_index(true);

    let statuses = repo.statuses(Some(&mut opts))?;
    let mut entries = Vec::with_capacity(statuses.len());

    for entry in statuses.iter() {
        let Some(path) = entry.path() else {
            continue;
        };
        let st = entry.status();
        let state = if st.contains(Status::WT_NEW) {
            FileChangeState::Untracked
        } else if st.contains(Status::WT_DELETED) || st.contains(Status::INDEX_DELETED) {
            FileChangeState::Deleted
        } else if st.contains(Status::INDEX_NEW) {
            FileChangeState::Added
        } else {
            FileChangeState::Modified
        };
        entries.push(VaultStatusEntry {
            relative_path: path.to_string(),
            state,
        });
    }

    Ok(entries)
}

fn commit_to_summary(commit: &git2::Commit<'_>) -> GitCommitSummary {
    let oid = commit.id().to_string();
    let short_oid = oid.chars().take(7).collect();
    let message = commit.summary().unwrap_or_default().to_string();
    let author = commit.author().name().unwrap_or("unknown").to_string();
    let secs = commit.time().seconds();
    let timestamp = DateTime::<Utc>::from_timestamp(secs, 0).unwrap_or_else(Utc::now);
    GitCommitSummary {
        oid,
        short_oid,
        message,
        author,
        timestamp,
    }
}
