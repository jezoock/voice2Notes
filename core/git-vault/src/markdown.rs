use crate::error::VaultError;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;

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

/// Convertit un chemin relatif en chaîne POSIX avec `/`.
pub fn rel_path_to_string(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(os) => os.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Normalise une chaîne française (minuscules + suppression des accents courants).
pub(crate) fn normalize_fold(input: &str) -> String {
    input
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'à' | 'â' | 'ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'î' | 'ï' => 'i',
            'ô' | 'ö' => 'o',
            'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            other => other,
        })
        .collect()
}

/// Extrait les titres Markdown (`#` à `######`) en ignorant les blocs de code clôturés.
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
    let clean_body = body.trim_end();
    match frontmatter {
        Some(fm) if clean_body.is_empty() => format!("{}\n", render_frontmatter(fm)),
        Some(fm) => format!("{}\n\n{}\n", render_frontmatter(fm), clean_body),
        None if clean_body.is_empty() => String::new(),
        None => format!("{clean_body}\n"),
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

/// Parse un bloc frontmatter YAML léger en `NoteFrontmatter`.
pub fn parse_frontmatter(yaml: &str, fallback_title: &str) -> Result<NoteFrontmatter, VaultError> {
    let now = Utc::now();
    let mut id: Option<String> = None;
    let mut title: Option<String> = None;
    let mut theme: Option<String> = None;
    let mut tags: Vec<String> = Vec::new();
    let mut created_at: Option<DateTime<Utc>> = None;
    let mut updated_at: Option<DateTime<Utc>> = None;
    let mut source = NoteSource::Manual;
    let mut in_tags_list = false;

    for raw_line in yaml.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        if in_tags_list {
            if let Some(item) = trimmed.strip_prefix("- ") {
                let tag = unquote_yaml(item.trim());
                if !tag.is_empty() {
                    tags.push(tag);
                }
                continue;
            }
            in_tags_list = false;
        }

        let Some((key, raw_val)) = trimmed.split_once(':') else {
            return Err(VaultError::MalformedFrontmatter(format!(
                "ligne YAML invalide : {trimmed}"
            )));
        };
        let key = key.trim();
        let val = raw_val.trim();

        match key {
            "id" => id = Some(unquote_yaml(val)),
            "title" => title = Some(unquote_yaml(val)),
            "theme" => {
                let parsed = unquote_yaml(val);
                theme = if parsed.is_empty() || parsed == "null" {
                    None
                } else {
                    Some(parsed)
                };
            }
            "tags" => {
                if val.is_empty() {
                    in_tags_list = true;
                } else {
                    tags = parse_inline_yaml_list(val);
                }
            }
            "created_at" => {
                let ts = unquote_yaml(val);
                created_at = DateTime::parse_from_rfc3339(&ts)
                    .ok()
                    .map(|dt| dt.with_timezone(&Utc));
            }
            "updated_at" => {
                let ts = unquote_yaml(val);
                updated_at = DateTime::parse_from_rfc3339(&ts)
                    .ok()
                    .map(|dt| dt.with_timezone(&Utc));
            }
            "source" => {
                source = match unquote_yaml(val).to_lowercase().as_str() {
                    "voice" => NoteSource::Voice,
                    "imported" => NoteSource::Imported,
                    _ => NoteSource::Manual,
                };
            }
            _ => {}
        }
    }

    Ok(NoteFrontmatter {
        id: id
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string()),
        title: title
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| fallback_title.to_string()),
        theme,
        tags,
        created_at: created_at.unwrap_or(now),
        updated_at: updated_at.unwrap_or(now),
        source,
    })
}

/// Ajoute un bloc Markdown proprement en fin de document.
pub fn append_markdown_chunk(body: &str, chunk: &str) -> String {
    let trimmed_chunk = chunk.trim();
    if trimmed_chunk.is_empty() {
        return body.to_string();
    }
    let trimmed_body = body.trim_end();
    if trimmed_body.is_empty() {
        trimmed_chunk.to_string()
    } else {
        format!("{trimmed_body}\n\n{trimmed_chunk}")
    }
}

/// Insère un bloc Markdown à la fin de la section correspondant à `target_heading`
/// (comparaison insensible à la casse et aux accents). Si la section n'existe pas,
/// crée une nouvelle section `## <target_heading>` en fin de document.
///
/// Retourne `(nouveau_corps, section_existait)`.
pub fn insert_under_heading(body: &str, target_heading: &str, chunk: &str) -> (String, bool) {
    let trimmed_chunk = chunk.trim();
    if trimmed_chunk.is_empty() {
        return (body.to_string(), false);
    }

    let wanted = normalize_fold(target_heading.trim());
    let headings = extract_headings(body);
    let lines: Vec<&str> = body.lines().collect();

    if let Some((idx, matched)) = headings
        .iter()
        .enumerate()
        .find(|(_, h)| normalize_fold(&h.text) == wanted)
    {
        // Trouve la prochaine section de niveau supérieur ou égal.
        let insert_before_line = headings[idx + 1..]
            .iter()
            .find(|h| h.level <= matched.level)
            .map(|h| h.line - 1)
            .unwrap_or(lines.len());

        let before = lines[..insert_before_line].join("\n");
        let after = lines[insert_before_line..].join("\n");

        let merged = if after.trim().is_empty() {
            format!("{}\n\n{}", before.trim_end(), trimmed_chunk)
        } else {
            format!(
                "{}\n\n{}\n\n{}",
                before.trim_end(),
                trimmed_chunk,
                after.trim_start_matches('\n')
            )
        };
        return (merged, true);
    }

    let section_block = format!("## {}\n\n{}", target_heading.trim(), trimmed_chunk);
    (append_markdown_chunk(body, &section_block), false)
}

fn parse_inline_yaml_list(val: &str) -> Vec<String> {
    let inner = val
        .trim()
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(val);

    let mut items = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut escaped = false;

    for ch in inner.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && in_quotes {
            escaped = true;
            current.push(ch);
            continue;
        }
        if ch == '"' {
            in_quotes = !in_quotes;
            current.push(ch);
            continue;
        }
        if ch == ',' && !in_quotes {
            let item = unquote_yaml(current.trim());
            if !item.is_empty() {
                items.push(item);
            }
            current.clear();
        } else {
            current.push(ch);
        }
    }

    let last = unquote_yaml(current.trim());
    if !last.is_empty() {
        items.push(last);
    }
    items
}

fn quote_yaml(value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

fn unquote_yaml(value: &str) -> String {
    let trimmed = value.trim();
    if let Some(inner) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    if let Some(inner) = trimmed
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
    {
        return inner.replace("''", "'");
    }
    trimmed.to_string()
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
    fn frontmatter_render_and_parse_roundtrip() {
        let mut fm = NoteFrontmatter::new(
            "Idées \"V1\"",
            Some("Theme-A".to_string()),
            NoteSource::Voice,
        );
        fm.tags = vec!["mobile".to_string(), "voix".to_string()];

        let rendered = render_markdown_note(Some(&fm), "# Idées\n\n- Premier point");
        let (yaml, body) = split_frontmatter(&rendered).unwrap();
        let parsed = parse_frontmatter(yaml.expect("frontmatter"), "fallback").unwrap();

        assert_eq!(parsed.id, fm.id);
        assert_eq!(parsed.title, "Idées \"V1\"");
        assert_eq!(parsed.theme.as_deref(), Some("Theme-A"));
        assert_eq!(parsed.tags, vec!["mobile", "voix"]);
        assert_eq!(parsed.source, NoteSource::Voice);
        assert_eq!(body.trim(), "# Idées\n\n- Premier point");
    }

    #[test]
    fn parses_multiline_yaml_tags() {
        let yaml = "title: Courses\ntags:\n  - maison\n  - urgent\nsource: manual";
        let parsed = parse_frontmatter(yaml, "fallback").unwrap();
        assert_eq!(parsed.title, "Courses");
        assert_eq!(parsed.tags, vec!["maison", "urgent"]);
        assert_eq!(parsed.source, NoteSource::Manual);
    }

    #[test]
    fn inserts_chunk_under_existing_heading_or_creates_section() {
        let md = "# Projet\n\n## Idées\n\n- Idée 1\n\n## Budget\n\n- 100 EUR";
        let (updated, found) = insert_under_heading(md, "idees", "- Idée 2");
        assert!(found);
        let idx_idea2 = updated.find("- Idée 2").unwrap();
        let idx_budget = updated.find("## Budget").unwrap();
        assert!(idx_idea2 < idx_budget);

        let (appended, found_new) = insert_under_heading(&updated, "Risques", "- Délai serré");
        assert!(!found_new);
        assert!(appended.contains("## Risques\n\n- Délai serré"));
    }
}
