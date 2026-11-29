use crate::markdown::{extract_headings, normalize_fold, NoteDocument};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SearchQuery {
    pub text: Option<String>,
    pub theme: Option<String>,
    pub tag: Option<String>,
    pub limit: usize,
}

impl Default for SearchQuery {
    fn default() -> Self {
        Self {
            text: None,
            theme: None,
            tag: None,
            limit: 25,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SearchHit {
    pub relative_path: String,
    pub title: String,
    pub theme: Option<String>,
    pub tags: Vec<String>,
    pub snippet: String,
    pub score: u32,
}

/// Évalue la pertinence d'une note vis-à-vis d'une `SearchQuery` (insensible à la
/// casse et aux accents français).
pub fn score_document(doc: &NoteDocument, query: &SearchQuery) -> Option<SearchHit> {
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

    if let Some(wanted_theme) = query
        .theme
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let wanted_fold = normalize_fold(wanted_theme);
        let path_matches = normalize_fold(&doc.relative_path).starts_with(&wanted_fold);
        let fm_matches = theme
            .as_deref()
            .is_some_and(|t| normalize_fold(t) == wanted_fold);
        if !path_matches && !fm_matches {
            return None;
        }
    }

    if let Some(wanted_tag) = query
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let wanted_fold = normalize_fold(wanted_tag);
        if !tags.iter().any(|t| normalize_fold(t) == wanted_fold) {
            return None;
        }
    }

    let tokens: Vec<String> = query
        .text
        .as_deref()
        .unwrap_or_default()
        .split_whitespace()
        .map(normalize_fold)
        .filter(|t| !t.is_empty())
        .collect();

    if tokens.is_empty() {
        return Some(SearchHit {
            relative_path: doc.relative_path.clone(),
            title,
            theme,
            tags,
            snippet: build_snippet(&doc.body, None),
            score: 1,
        });
    }

    let title_fold = normalize_fold(&title);
    let path_fold = normalize_fold(&doc.relative_path);
    let body_fold = normalize_fold(&doc.body);
    let headings_fold: Vec<String> = extract_headings(&doc.body)
        .into_iter()
        .map(|h| normalize_fold(&h.text))
        .collect();
    let tags_fold: Vec<String> = tags.iter().map(|t| normalize_fold(t)).collect();

    let mut score = 0u32;
    let mut first_matched_token: Option<&str> = None;

    for token in &tokens {
        let mut matched_here = false;
        if title_fold.contains(token) {
            score += 10;
            matched_here = true;
        }
        if path_fold.contains(token) {
            score += 4;
            matched_here = true;
        }
        if headings_fold.iter().any(|h| h.contains(token)) {
            score += 6;
            matched_here = true;
        }
        if tags_fold.iter().any(|t| t.contains(token)) {
            score += 5;
            matched_here = true;
        }
        if body_fold.contains(token) {
            score += 2;
            matched_here = true;
            if first_matched_token.is_none() {
                first_matched_token = Some(token.as_str());
            }
        }
        if !matched_here {
            return None;
        }
    }

    Some(SearchHit {
        relative_path: doc.relative_path.clone(),
        title,
        theme,
        tags,
        snippet: build_snippet(&doc.body, first_matched_token),
        score,
    })
}

fn build_snippet(body: &str, matched_fold_token: Option<&str>) -> String {
    let lines: Vec<&str> = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    if let Some(tok) = matched_fold_token {
        if let Some(line) = lines.iter().find(|l| normalize_fold(l).contains(tok)) {
            return truncate_chars(line, 160);
        }
    }

    lines
        .first()
        .map(|line| truncate_chars(line, 160))
        .unwrap_or_default()
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        input.to_string()
    } else {
        let prefix: String = input.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{prefix}…")
    }
}
