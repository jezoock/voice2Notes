use crate::error::VaultError;
use crate::git_ops::{GitAuthor, GitCommitSummary, GitRepo, VaultStatusEntry};
use crate::markdown::{
    append_markdown_chunk, extract_headings, insert_under_heading, parse_frontmatter,
    rel_path_to_string, render_markdown_note, split_frontmatter, validate_vault_rel_path,
    NoteDocument, NoteFrontmatter, NoteOutline, NoteSource, VaultEntry, VaultEntryKind,
};
use crate::search::{score_document, SearchHit, SearchQuery};
use chrono::Utc;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const GITKEEP_FILE: &str = ".gitkeep";
const INBOX_DIR: &str = "_inbox";

/// Façade principale du stockage Local-First Git Markdown.
pub struct GitVault {
    root: PathBuf,
    repo: GitRepo,
    author: GitAuthor,
}

impl GitVault {
    /// Ouvre ou initialise un dépôt Git Markdown à l'emplacement `root`.
    pub fn init_or_open(root: impl AsRef<Path>, author: GitAuthor) -> Result<Self, VaultError> {
        let root_buf = root.as_ref().to_path_buf();
        let repo = GitRepo::init_or_open(&root_buf)?;

        let inbox_keep = root_buf.join(INBOX_DIR).join(GITKEEP_FILE);
        if !inbox_keep.exists() {
            fs::create_dir_all(root_buf.join(INBOX_DIR))?;
            fs::write(&inbox_keep, "")?;
        }

        let vault = Self {
            root: root_buf,
            repo,
            author,
        };
        if vault.repo.log(1)?.is_empty() {
            vault
                .repo
                .commit_all("chore: initialise le vault voice2Notes", &vault.author)?;
        }
        Ok(vault)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Liste les entrées directes d'un dossier (ou de la racine si `None`).
    pub fn list_dir(&self, rel_dir: Option<&str>) -> Result<Vec<VaultEntry>, VaultError> {
        let target = match rel_dir.map(str::trim).filter(|s| !s.is_empty()) {
            Some(rel) => self.root.join(validate_vault_rel_path(rel)?),
            None => self.root.clone(),
        };

        if !target.exists() {
            return Err(VaultError::NotFound(target.display().to_string()));
        }

        let mut entries = Vec::new();
        for dir_entry in fs::read_dir(&target)? {
            let dir_entry = dir_entry?;
            let file_name = dir_entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if is_internal_entry(name) {
                continue;
            }

            let abs_path = dir_entry.path();
            let rel = abs_path
                .strip_prefix(&self.root)
                .map_err(|_| VaultError::InvalidPath(abs_path.display().to_string()))?;
            let kind = classify_path(&abs_path);

            entries.push(VaultEntry {
                relative_path: rel_path_to_string(rel),
                name: name.to_string(),
                kind,
            });
        }

        entries.sort_by(|a, b| {
            let rank = |k: &VaultEntryKind| match k {
                VaultEntryKind::Directory => 0u8,
                VaultEntryKind::MarkdownFile => 1u8,
                VaultEntryKind::OtherFile => 2u8,
            };
            rank(&a.kind)
                .cmp(&rank(&b.kind))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(entries)
    }

    /// Retourne l'arborescence complète du vault (utile pour l'explorateur et le LLM).
    pub fn list_tree(&self) -> Result<Vec<VaultEntry>, VaultError> {
        let mut results = Vec::new();
        self.collect_tree(&self.root, &mut results)?;
        results.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        Ok(results)
    }

    fn collect_tree(&self, dir: &Path, out: &mut Vec<VaultEntry>) -> Result<(), VaultError> {
        for dir_entry in fs::read_dir(dir)? {
            let dir_entry = dir_entry?;
            let file_name = dir_entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if is_internal_entry(name) {
                continue;
            }
            let abs_path = dir_entry.path();
            let rel = abs_path
                .strip_prefix(&self.root)
                .map_err(|_| VaultError::InvalidPath(abs_path.display().to_string()))?;
            let kind = classify_path(&abs_path);

            out.push(VaultEntry {
                relative_path: rel_path_to_string(rel),
                name: name.to_string(),
                kind: kind.clone(),
            });

            if kind == VaultEntryKind::Directory {
                self.collect_tree(&abs_path, out)?;
            }
        }
        Ok(())
    }

    /// Crée un dossier de thème/catégorie dans le vault (avec `.gitkeep` pour le suivi Git).
    pub fn create_dir(&self, rel_dir: &str) -> Result<Option<GitCommitSummary>, VaultError> {
        let clean = validate_vault_rel_path(rel_dir)?;
        let abs_dir = self.root.join(&clean);
        fs::create_dir_all(&abs_dir)?;
        let keep = abs_dir.join(GITKEEP_FILE);
        if !keep.exists() {
            fs::write(keep, "")?;
        }
        let display = rel_path_to_string(&clean);
        self.repo
            .commit_all(&format!("dir: crée {display}"), &self.author)
    }

    /// Lit et parse une note Markdown (frontmatter + corps).
    pub fn read_note(&self, rel_path: &str) -> Result<NoteDocument, VaultError> {
        let clean = validate_vault_rel_path(rel_path)?;
        let abs = self.root.join(&clean);
        if !abs.is_file() {
            return Err(VaultError::NotFound(rel_path.to_string()));
        }
        let raw = fs::read_to_string(&abs)?;
        let fallback_title = clean
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Sans titre");
        let (yaml_opt, body) = split_frontmatter(&raw)?;
        let frontmatter = match yaml_opt {
            Some(yaml) => Some(parse_frontmatter(yaml, fallback_title)?),
            None => None,
        };
        Ok(NoteDocument {
            relative_path: rel_path_to_string(&clean),
            frontmatter,
            body: body.to_string(),
        })
    }

    /// Résout de façon sécurisée le chemin absolu d'un fichier existant dans le vault.
    pub fn resolve_existing_file(&self, rel_path: &str) -> Result<(String, PathBuf), VaultError> {
        let clean = validate_vault_rel_path(rel_path)?;
        let abs = self.root.join(&clean);
        if !abs.is_file() {
            return Err(VaultError::NotFound(rel_path.to_string()));
        }
        Ok((rel_path_to_string(&clean), abs))
    }

    /// Lit les octets bruts d'un fichier du vault (ex. enregistrement audio dans `_recordings/`).
    pub fn read_raw_bytes(&self, rel_path: &str) -> Result<(String, Vec<u8>), VaultError> {
        let (norm, abs) = self.resolve_existing_file(rel_path)?;
        let bytes = fs::read(&abs)?;
        Ok((norm, bytes))
    }

    /// Retourne uniquement le sommaire léger d'une note (métadonnées + titres H1-H6).
    pub fn read_note_outline(&self, rel_path: &str) -> Result<NoteOutline, VaultError> {
        let doc = self.read_note(rel_path)?;
        let title = doc
            .frontmatter
            .as_ref()
            .map(|fm| fm.title.clone())
            .unwrap_or_else(|| doc.relative_path.clone());
        let theme = doc.frontmatter.as_ref().and_then(|fm| fm.theme.clone());
        let tags = doc
            .frontmatter
            .as_ref()
            .map(|fm| fm.tags.clone())
            .unwrap_or_default();
        let headings = extract_headings(&doc.body);

        Ok(NoteOutline {
            relative_path: doc.relative_path,
            title,
            theme,
            tags,
            headings,
        })
    }

    /// Crée une nouvelle note Markdown et committe dans Git.
    pub fn create_note(
        &self,
        rel_path: &str,
        frontmatter: Option<&NoteFrontmatter>,
        body: &str,
        commit_message: Option<&str>,
    ) -> Result<Option<GitCommitSummary>, VaultError> {
        let clean = validate_vault_rel_path(rel_path)?;
        let abs = self.root.join(&clean);
        if abs.exists() {
            return Err(VaultError::AlreadyExists(rel_path.to_string()));
        }
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent)?;
        }
        let rendered = render_markdown_note(frontmatter, body);
        fs::write(&abs, rendered)?;

        let display = rel_path_to_string(&clean);
        let msg = commit_message
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("note: crée {display}"));
        self.repo.commit_all(&msg, &self.author)
    }

    /// Met à jour une note Markdown existante et committe dans Git.
    pub fn update_note(
        &self,
        rel_path: &str,
        frontmatter: Option<&NoteFrontmatter>,
        body: &str,
        commit_message: Option<&str>,
    ) -> Result<Option<GitCommitSummary>, VaultError> {
        let clean = validate_vault_rel_path(rel_path)?;
        let abs = self.root.join(&clean);
        if !abs.is_file() {
            return Err(VaultError::NotFound(rel_path.to_string()));
        }

        let updated_fm = frontmatter.cloned().map(|mut fm| {
            fm.updated_at = Utc::now();
            fm
        });
        let rendered = render_markdown_note(updated_fm.as_ref(), body);
        fs::write(&abs, rendered)?;

        let display = rel_path_to_string(&clean);
        let msg = commit_message
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("note: met à jour {display}"));
        self.repo.commit_all(&msg, &self.author)
    }

    /// Ajoute un bloc Markdown à la fin d'une note existante.
    pub fn append_to_note(
        &self,
        rel_path: &str,
        markdown_chunk: &str,
        commit_message: Option<&str>,
    ) -> Result<Option<GitCommitSummary>, VaultError> {
        let doc = self.read_note(rel_path)?;
        let new_body = append_markdown_chunk(&doc.body, markdown_chunk);
        self.update_note(
            rel_path,
            doc.frontmatter.as_ref(),
            &new_body,
            commit_message,
        )
    }

    /// Insère un bloc Markdown sous un titre de section existant (ou crée la section).
    pub fn insert_under_heading(
        &self,
        rel_path: &str,
        heading: &str,
        markdown_chunk: &str,
        commit_message: Option<&str>,
    ) -> Result<(bool, Option<GitCommitSummary>), VaultError> {
        let doc = self.read_note(rel_path)?;
        let (new_body, existed) = insert_under_heading(&doc.body, heading, markdown_chunk);
        let commit = self.update_note(
            rel_path,
            doc.frontmatter.as_ref(),
            &new_body,
            commit_message,
        )?;
        Ok((existed, commit))
    }

    /// Renomme ou déplace un fichier ou un dossier dans le vault et committe.
    pub fn rename_or_move(
        &self,
        from_rel: &str,
        to_rel: &str,
        commit_message: Option<&str>,
    ) -> Result<Option<GitCommitSummary>, VaultError> {
        let from_clean = validate_vault_rel_path(from_rel)?;
        let to_clean = validate_vault_rel_path(to_rel)?;
        let from_abs = self.root.join(&from_clean);
        let to_abs = self.root.join(&to_clean);

        if !from_abs.exists() {
            return Err(VaultError::NotFound(from_rel.to_string()));
        }
        if to_abs.exists() {
            return Err(VaultError::AlreadyExists(to_rel.to_string()));
        }
        if let Some(parent) = to_abs.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(&from_abs, &to_abs)?;

        let msg = commit_message.map(ToString::to_string).unwrap_or_else(|| {
            format!(
                "move: {} -> {}",
                rel_path_to_string(&from_clean),
                rel_path_to_string(&to_clean)
            )
        });
        self.repo.commit_all(&msg, &self.author)
    }

    /// Supprime un fichier ou un dossier du vault et committe la suppression.
    pub fn delete_entry(
        &self,
        rel_path: &str,
        commit_message: Option<&str>,
    ) -> Result<Option<GitCommitSummary>, VaultError> {
        let clean = validate_vault_rel_path(rel_path)?;
        let abs = self.root.join(&clean);
        if !abs.exists() {
            return Err(VaultError::NotFound(rel_path.to_string()));
        }
        if abs.is_dir() {
            fs::remove_dir_all(&abs)?;
        } else {
            fs::remove_file(&abs)?;
        }
        let display = rel_path_to_string(&clean);
        let msg = commit_message
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("delete: {display}"));
        self.repo.commit_all(&msg, &self.author)
    }

    /// Restaure le contenu d'une note depuis un commit Git antérieur et crée un commit de restauration.
    pub fn restore_note_from_commit(
        &self,
        rel_path: &str,
        commit_oid: &str,
    ) -> Result<Option<GitCommitSummary>, VaultError> {
        let clean = validate_vault_rel_path(rel_path)?;
        let restored_raw = self.repo.read_file_at_commit(&clean, commit_oid)?;
        let abs = self.root.join(&clean);
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&abs, restored_raw)?;
        let short: String = commit_oid.chars().take(7).collect();
        self.repo.commit_all(
            &format!("revert({}): restaure {}", rel_path_to_string(&clean), short),
            &self.author,
        )
    }

    /// Sauvegarde une dictée brute dans `_inbox/` (mode hors-ligne ou en attente de validation).
    pub fn save_inbox_draft(
        &self,
        raw_transcript: &str,
        detected_theme: Option<String>,
    ) -> Result<(String, Option<GitCommitSummary>), VaultError> {
        let now = Utc::now();
        let short_id: String = Uuid::new_v4().to_string().chars().take(8).collect();
        let filename = format!("{}_{}.md", now.format("%Y%m%d_%H%M%S"), short_id);
        let rel_path = format!("{INBOX_DIR}/{filename}");

        let mut fm = NoteFrontmatter::new(
            format!("Note vocale {}", now.format("%Y-%m-%d %H:%M")),
            detected_theme,
            NoteSource::Voice,
        );
        fm.tags.push("inbox".to_string());

        let commit = self.create_note(
            &rel_path,
            Some(&fm),
            raw_transcript,
            Some(&format!("inbox: capture vocale {filename}")),
        )?;
        Ok((rel_path, commit))
    }

    /// Recherche plein texte et par métadonnées (thème / tag) dans toutes les notes Markdown.
    pub fn search(&self, query: &SearchQuery) -> Result<Vec<SearchHit>, VaultError> {
        let entries = self.list_tree()?;
        let mut hits = Vec::new();

        for entry in entries {
            if entry.kind != VaultEntryKind::MarkdownFile {
                continue;
            }
            if let Ok(doc) = self.read_note(&entry.relative_path) {
                if let Some(hit) = score_document(&doc, query) {
                    hits.push(hit);
                }
            }
        }

        hits.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.relative_path.cmp(&b.relative_path))
        });
        hits.truncate(query.limit);
        Ok(hits)
    }

    pub fn status(&self) -> Result<Vec<VaultStatusEntry>, VaultError> {
        self.repo.status()
    }

    pub fn history(&self, limit: usize) -> Result<Vec<GitCommitSummary>, VaultError> {
        self.repo.log(limit)
    }

    pub fn file_history(
        &self,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<GitCommitSummary>, VaultError> {
        let clean = validate_vault_rel_path(rel_path)?;
        self.repo.file_history(&clean, limit)
    }

    pub fn commit_diff(&self, commit_oid: &str) -> Result<String, VaultError> {
        self.repo.commit_diff(commit_oid)
    }
}

fn is_internal_entry(name: &str) -> bool {
    name == ".git" || name == GITKEEP_FILE
}

fn classify_path(path: &Path) -> VaultEntryKind {
    if path.is_dir() {
        VaultEntryKind::Directory
    } else if path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
    {
        VaultEntryKind::MarkdownFile
    } else {
        VaultEntryKind::OtherFile
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn git_vault_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<GitVault>();
    }

    #[test]
    fn full_crud_git_history_restore_and_search_lifecycle() {
        let tmp = TempDir::new().unwrap();
        let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();

        // 1. Création d'un dossier de thème + d'une note Markdown
        vault.create_dir("Theme-A").unwrap();
        let mut fm = NoteFrontmatter::new(
            "Idées Produit",
            Some("Theme-A".to_string()),
            NoteSource::Voice,
        );
        fm.tags = vec!["mobile".to_string(), "ia".to_string()];

        let c1 = vault
            .create_note(
                "Theme-A/idees.md",
                Some(&fm),
                "# Idées Produit\n\n## Dictaphone\n\n- Raccourci rapide",
                None,
            )
            .unwrap()
            .expect("commit attendu");

        // 2. Insertion sous section existante + recherche accent-insensible
        let (existed, c2) = vault
            .insert_under_heading(
                "Theme-A/idees.md",
                "dictaphone",
                "- Retour haptique écran éteint",
                None,
            )
            .unwrap();
        assert!(existed);
        assert!(c2.is_some());

        let outline = vault.read_note_outline("Theme-A/idees.md").unwrap();
        assert_eq!(outline.title, "Idées Produit");
        assert_eq!(outline.headings.len(), 2);

        let hits = vault
            .search(&SearchQuery {
                text: Some("haptique ecran".to_string()),
                theme: Some("theme-a".to_string()),
                tag: Some("mobile".to_string()),
                limit: 10,
            })
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].relative_path, "Theme-A/idees.md");

        // 3. Historique fichier + diff + restauration d'une version antérieure
        let file_log = vault.file_history("Theme-A/idees.md", 10).unwrap();
        assert_eq!(file_log.len(), 2);

        let diff = vault.commit_diff(&c2.unwrap().oid).unwrap();
        assert!(diff.contains('+') && diff.contains("haptique"));

        vault
            .restore_note_from_commit("Theme-A/idees.md", &c1.oid)
            .unwrap();
        let restored = vault.read_note("Theme-A/idees.md").unwrap();
        assert!(!restored.body.contains("haptique"));

        // 4. Déplacement & suppression propres avec commits Git
        vault
            .rename_or_move("Theme-A/idees.md", "Theme-A/idees-v2.md", None)
            .unwrap();
        assert!(vault.read_note("Theme-A/idees.md").is_err());
        assert!(vault.read_note("Theme-A/idees-v2.md").is_ok());

        vault.delete_entry("Theme-A/idees-v2.md", None).unwrap();
        assert!(vault.read_note("Theme-A/idees-v2.md").is_err());
        assert!(vault.status().unwrap().is_empty());

        // 5. Capture hors-ligne en _inbox/
        let (inbox_path, inbox_commit) = vault
            .save_inbox_draft(
                "Note urgente dictée dans le métro",
                Some("Theme-A".to_string()),
            )
            .unwrap();
        assert!(inbox_path.starts_with("_inbox/"));
        assert!(inbox_commit.is_some());
        let inbox_doc = vault.read_note(&inbox_path).unwrap();
        assert!(inbox_doc.body.contains("métro"));
    }
}
