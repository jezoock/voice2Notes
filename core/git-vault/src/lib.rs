//! Stockage Local-First basé sur un dépôt Git contenant des documents Markdown.
//!
//! Ce module fournit les types de domaine, la validation sécurisée des chemins
//! relatifs du vault, ainsi que la sérialisation/désérialisation du frontmatter
//! YAML léger et l'extraction de sommaires Markdown.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("chemin invalide dans le vault : {0}")]
    InvalidPath(String),

    #[error("accès interdit aux métadonnées Git : {0}")]
    ForbiddenGitPath(String),

    #[error("erreur d'entrée/sortie : {0}")]
    Io(#[from] std::io::Error),

    #[error("frontmatter YAML malformé : {0}")]
    MalformedFrontmatter(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NoteSource {
    Voice,
    Manual,
    Imported,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteFrontmatter {
    pub id: String,
    pub title: String,
    pub theme: Option<String>,
    pub tags: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub source: NoteSource,
}

impl NoteFrontmatter {
    pub fn new(title: impl Into<String>, theme: Option<String>, source: NoteSource) -> Self {
        let now = Utc::now();
        Self {
            id: Uuid::new_v4().to_string(),
            title: title.into(),
            theme,
            tags: Vec::new(),
            created_at: now,
            updated_at: now,
            source,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteDocument {
    pub relative_path: String,
    pub frontmatter: Option<NoteFrontmatter>,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MarkdownHeading {
    pub level: u8,
    pub text: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteOutline {
    pub relative_path: String,
    pub title: String,
    pub theme: Option<String>,
    pub tags: Vec<String>,
    pub headings: Vec<MarkdownHeading>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VaultEntryKind {
    Directory,
    MarkdownFile,
    OtherFile,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultEntry {
    pub relative_path: String,
    pub name: String,
    pub kind: VaultEntryKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitCommitSummary {
    pub oid: String,
    pub message: String,
    pub author: String,
    pub timestamp: DateTime<Utc>,
}

/// Valide et normalise un chemin relatif à l'intérieur du vault Markdown.
///
/// Refuse les chemins absolus, la traversée `..` et tout accès au dossier `.git`.
pub fn validate_vault_rel_path(rel_path: &str) -> Result<PathBuf, VaultError> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return Err(VaultError::InvalidPath("chemin vide".to_string()));
    }

    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(VaultError::InvalidPath(trimmed.to_string()));
    }

    let mut clean = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                if part == ".git" {
                    return Err(VaultError::ForbiddenGitPath(trimmed.to_string()));
                }
                clean.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(VaultError::InvalidPath(trimmed.to_string()));
            }
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(VaultError::InvalidPath(trimmed.to_string()));
    }

    Ok(clean)
}

/// Extrait les titres Markdown (`#` à `######`) d'un corps de note en ignorant
/// les blocs de code clôturés (``` ou ~~~).
pub fn extract_headings(markdown: &str) -> Vec<MarkdownHeading> {
    let mut headings = Vec::new();
    let mut in_fence = false;

    for (idx, raw_line) in markdown.lines().enumerate() {
        let trimmed = raw_line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }

        let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hashes) {
            let rest = &trimmed[hashes..];
            if rest.starts_with(' ') || rest.starts_with('\t') {
                let text = rest.trim().trim_end_matches('#').trim();
                if !text.is_empty() {
                    headings.push(MarkdownHeading {
                        level: hashes as u8,
                        text: text.to_string(),
                        line: idx + 1,
                    });
                }
            }
        }
    }

    headings
}

/// Sérialise un `NoteFrontmatter` en bloc YAML délimité par `---`.
pub fn render_frontmatter(fm: &NoteFrontmatter) -> String {
    let mut lines = Vec::with_capacity(9);
    lines.push("---".to_string());
    lines.push(format!("id: {}", quote_yaml(&fm.id)));
    lines.push(format!("title: {}", quote_yaml(&fm.title)));
    if let Some(theme) = &fm.theme {
        lines.push(format!("theme: {}", quote_yaml(theme)));
    }
    let tags_rendered = fm
        .tags
        .iter()
        .map(|tag| quote_yaml(tag))
        .collect::<Vec<_>>()
        .join(", ");
    lines.push(format!("tags: [{tags_rendered}]"));
    lines.push(format!(
        "created_at: {}",
        quote_yaml(&fm.created_at.to_rfc3339())
    ));
    lines.push(format!(
        "updated_at: {}",
        quote_yaml(&fm.updated_at.to_rfc3339())
    ));
    let source = match fm.source {
        NoteSource::Voice => "voice",
        NoteSource::Manual => "manual",
        NoteSource::Imported => "imported",
    };
    lines.push(format!("source: {}", quote_yaml(source)));
    lines.push("---".to_string());
    lines.join("\n")
}

/// Rend un document Markdown complet (frontmatter optionnel + corps).
pub fn render_markdown_note(frontmatter: Option<&NoteFrontmatter>, body: &str) -> String {
    match frontmatter {
        Some(fm) => format!("{}\n\n{}\n", render_frontmatter(fm), body.trim_end()),
        None => format!("{}\n", body.trim_end()),
    }
}

/// Sépare un éventuel bloc frontmatter YAML (`--- ... ---`) du corps Markdown.
pub fn split_frontmatter(raw: &str) -> Result<(Option<&str>, &str), VaultError> {
    let normalized = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let Some(after_open) = normalized
        .strip_prefix("---\n")
        .or_else(|| normalized.strip_prefix("---\r\n"))
    else {
        return Ok((None, normalized));
    };

    if let Some(end_idx) = after_open.find("\n---") {
        let yaml = &after_open[..end_idx];
        let remainder = &after_open[end_idx + 4..];
        let body = remainder
            .strip_prefix("\r\n")
            .or_else(|| remainder.strip_prefix('\n'))
            .unwrap_or(remainder)
            .trim_start_matches(['\r', '\n']);
        Ok((Some(yaml), body))
    } else {
        Err(VaultError::MalformedFrontmatter(
            "délimiteur de fermeture `---` introuvable".to_string(),
        ))
    }
}

fn quote_yaml(value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_safe_vault_paths() {
        assert_eq!(
            validate_vault_rel_path("Theme-A/idees.md").unwrap(),
            PathBuf::from("Theme-A/idees.md")
        );
        assert_eq!(
            validate_vault_rel_path("./Theme-A/note.md").unwrap(),
            PathBuf::from("Theme-A/note.md")
        );
    }

    #[test]
    fn rejects_traversal_absolute_and_git_paths() {
        assert!(matches!(
            validate_vault_rel_path("../secret.md"),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            validate_vault_rel_path("/etc/passwd"),
            Err(VaultError::InvalidPath(_))
        ));
        assert!(matches!(
            validate_vault_rel_path(".git/config"),
            Err(VaultError::ForbiddenGitPath(_))
        ));
        assert!(matches!(
            validate_vault_rel_path("Theme-A/.git/HEAD"),
            Err(VaultError::ForbiddenGitPath(_))
        ));
    }

    #[test]
    fn extracts_markdown_headings_ignoring_code_blocks() {
        let md = "# Titre principal\n\nTexte.\n\n```bash\n# commentaire ignore\n```\n\n## Section 1\n### Sous-section ##\n";
        let headings = extract_headings(md);
        assert_eq!(headings.len(), 3);
        assert_eq!(headings[0].level, 1);
        assert_eq!(headings[0].text, "Titre principal");
        assert_eq!(headings[1].level, 2);
        assert_eq!(headings[1].text, "Section 1");
        assert_eq!(headings[2].level, 3);
        assert_eq!(headings[2].text, "Sous-section");
    }

    #[test]
    fn renders_and_splits_frontmatter_roundtrip() {
        let mut fm = NoteFrontmatter::new(
            "Idées \"V1\"",
            Some("Theme-A".to_string()),
            NoteSource::Voice,
        );
        fm.tags = vec!["mobile".to_string(), "voix".to_string()];

        let rendered = render_markdown_note(Some(&fm), "# Idées\n\n- Premier point");
        let (yaml, body) = split_frontmatter(&rendered).unwrap();
        let yaml = yaml.expect("frontmatter attendu");
        assert!(yaml.contains("title: \"Idées \\\"V1\\\"\""));
        assert!(yaml.contains("theme: \"Theme-A\""));
        assert!(yaml.contains("source: \"voice\""));
        assert_eq!(body.trim(), "# Idées\n\n- Premier point");
    }
}
