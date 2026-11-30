use serde::{Deserialize, Serialize};
use std::time::Duration;

const MAX_DOCUMENT_BYTES: usize = 5 * 1024 * 1024; // 5 MiB

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportedDocument {
    pub title: String,
    pub source_label: String,
    pub detected_kind: String,
    pub raw_content: String,
    pub cleaned_content: String,
    pub removed_chrome_blocks: usize,
    pub summary: String,
}

#[tauri::command]
pub async fn fetch_document_from_url(url: String) -> Result<ImportedDocument, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("Merci de renseigner une URL.".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("L'URL doit commencer par http:// ou https://".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(
            "Mozilla/5.0 (compatible; voice2Notes/1.0; +https://github.com/jezoock/voice2Notes)",
        )
        .build()
        .map_err(|e| format!("Client HTTP indisponible : {e}"))?;

    let resp = client
        .get(trimmed)
        .header(
            reqwest::header::ACCEPT,
            "text/html,text/markdown,text/plain,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.5",
        )
        .send()
        .await
        .map_err(|e| format!("Impossible de récupérer l'URL : {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!(
            "Le serveur a répondu HTTP {} pour {}",
            status.as_u16(),
            trimmed
        ));
    }

    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.starts_with("image/")
        || content_type.starts_with("video/")
        || content_type.starts_with("audio/")
        || content_type.contains("application/pdf")
        || content_type.contains("application/zip")
        || content_type.contains("application/octet-stream")
    {
        return Err(format!(
            "Format binaire non pris en charge directement ({content_type}). Privilégie une page web HTML, un fichier Markdown, texte, JSON, CSV ou XML."
        ));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Erreur de lecture de la réponse HTTP : {e}"))?;
    if bytes.is_empty() {
        return Err("La page ou le document récupéré est vide.".to_string());
    }
    if bytes.len() > MAX_DOCUMENT_BYTES {
        return Err(format!(
            "Document trop volumineux ({:.1} Mo, maximum 5 Mo).",
            bytes.len() as f64 / (1024.0 * 1024.0)
        ));
    }

    let body = String::from_utf8_lossy(&bytes).into_owned();
    let kind = detect_kind_from_headers_and_body(&content_type, &final_url, &body);
    let fallback_title = title_from_url(&final_url);

    Ok(build_imported_document(
        &fallback_title,
        &final_url,
        kind,
        &body,
    ))
}

#[tauri::command]
pub fn parse_uploaded_document(
    filename: String,
    content: String,
) -> Result<ImportedDocument, String> {
    let trimmed_name = filename.trim();
    if trimmed_name.is_empty() {
        return Err("Nom de fichier manquant.".to_string());
    }
    if content.trim().is_empty() {
        return Err("Le fichier importé est vide.".to_string());
    }
    if content.len() > MAX_DOCUMENT_BYTES {
        return Err("Le document dépasse la taille maximale autorisée (5 Mo).".to_string());
    }

    let kind = detect_kind_from_filename(trimmed_name, &content);
    let fallback_title = title_from_filename(trimmed_name);

    Ok(build_imported_document(
        &fallback_title,
        trimmed_name,
        kind,
        &content,
    ))
}

fn build_imported_document(
    fallback_title: &str,
    source_label: &str,
    kind: &str,
    body: &str,
) -> ImportedDocument {
    match kind {
        "html" => {
            let title = extract_html_title(body).unwrap_or_else(|| fallback_title.to_string());
            let (raw_text, cleaned_text, removed) = process_html_document(body);
            let final_cleaned = if cleaned_text.trim().is_empty() {
                raw_text.clone()
            } else {
                cleaned_text
            };
            let summary = if removed > 0 {
                format!(
                    "Habillage web retiré ({removed} bloc(s) : entêtes, menus, footers, scripts…) — {} → {} car.",
                    raw_text.chars().count(),
                    final_cleaned.chars().count()
                )
            } else {
                format!(
                    "Contenu HTML extrait ({} car.)",
                    final_cleaned.chars().count()
                )
            };
            ImportedDocument {
                title,
                source_label: source_label.to_string(),
                detected_kind: "html".to_string(),
                raw_content: raw_text,
                cleaned_content: final_cleaned,
                removed_chrome_blocks: removed,
                summary,
            }
        }
        "json" => {
            let formatted = serde_json::from_str::<serde_json::Value>(body)
                .and_then(|v| serde_json::to_string_pretty(&v))
                .unwrap_or_else(|_| body.trim().to_string());
            let fenced = format!("```json\n{formatted}\n```");
            ImportedDocument {
                title: fallback_title.to_string(),
                source_label: source_label.to_string(),
                detected_kind: "json".to_string(),
                raw_content: body.trim().to_string(),
                cleaned_content: fenced,
                removed_chrome_blocks: 0,
                summary: format!("JSON formaté ({} car.)", formatted.chars().count()),
            }
        }
        _ => {
            let normalized_raw = normalize_line_endings(body).trim().to_string();
            let (cleaned, removed) = strip_text_document_chrome(&normalized_raw);
            let final_cleaned = if cleaned.trim().is_empty() {
                normalized_raw.clone()
            } else {
                cleaned
            };
            let title = extract_markdown_title(&final_cleaned)
                .unwrap_or_else(|| fallback_title.to_string());
            let summary = if removed > 0 {
                format!(
                    "Habillage document retiré ({removed} bloc(s) : entêtes, menus, mentions légales…) — {} → {} car.",
                    normalized_raw.chars().count(),
                    final_cleaned.chars().count()
                )
            } else {
                format!(
                    "Document {kind} importé ({} car.)",
                    final_cleaned.chars().count()
                )
            };
            ImportedDocument {
                title,
                source_label: source_label.to_string(),
                detected_kind: kind.to_string(),
                raw_content: normalized_raw,
                cleaned_content: final_cleaned,
                removed_chrome_blocks: removed,
                summary,
            }
        }
    }
}

fn detect_kind_from_headers_and_body(content_type: &str, url: &str, body: &str) -> &'static str {
    if content_type.contains("html") || content_type.contains("xhtml") {
        return "html";
    }
    if content_type.contains("markdown") {
        return "markdown";
    }
    if content_type.contains("json") {
        return "json";
    }
    if content_type.contains("csv") {
        return "csv";
    }
    if content_type.contains("xml") {
        return "xml";
    }
    let path_part = url.split('?').next().unwrap_or(url);
    detect_kind_from_filename(path_part, body)
}

fn detect_kind_from_filename(name: &str, body: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".html") || lower.ends_with(".htm") || lower.ends_with(".xhtml") {
        return "html";
    }
    if lower.ends_with(".md") || lower.ends_with(".markdown") {
        return "markdown";
    }
    if lower.ends_with(".json") {
        return "json";
    }
    if lower.ends_with(".csv") {
        return "csv";
    }
    if lower.ends_with(".xml") {
        return "xml";
    }
    let sample = body
        .trim_start()
        .get(..512)
        .unwrap_or(body.trim_start())
        .to_ascii_lowercase();
    if sample.contains("<!doctype html") || sample.contains("<html") || sample.contains("<body") {
        return "html";
    }
    "text"
}

fn title_from_filename(filename: &str) -> String {
    let base = filename.rsplit(['/', '\\']).next().unwrap_or(filename);
    let stem = base
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(base)
        .replace(['_', '-'], " ");
    let clean = stem.trim();
    if clean.is_empty() {
        "Document importé".to_string()
    } else {
        clean.to_string()
    }
}

fn title_from_url(url: &str) -> String {
    let without_scheme = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    let without_query = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let segments: Vec<&str> = without_query
        .split('/')
        .filter(|s| !s.trim().is_empty())
        .collect();
    if let Some(last) = segments.last() {
        if segments.len() > 1 {
            let stem = last.rsplit_once('.').map(|(s, _)| s).unwrap_or(last);
            let clean = stem.replace(['-', '_'], " ");
            let trimmed = clean.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        return (*last).to_string();
    }
    "Page importée".to_string()
}

fn extract_markdown_title(text: &str) -> Option<String> {
    for line in text.lines().take(15) {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("# ") {
            let t = rest.trim();
            if !t.is_empty() {
                return Some(t.chars().take(120).collect());
            }
        }
    }
    None
}

fn extract_html_title(html: &str) -> Option<String> {
    if let Some(inner) = extract_first_tag_inner(html, "title") {
        let decoded = decode_html_entities(&strip_all_tags(&inner));
        let clean = collapse_inline_whitespace(&decoded);
        if !clean.is_empty() {
            return Some(clean.chars().take(140).collect());
        }
    }
    if let Some(inner) = extract_first_tag_inner(html, "h1") {
        let decoded = decode_html_entities(&strip_all_tags(&inner));
        let clean = collapse_inline_whitespace(&decoded);
        if !clean.is_empty() {
            return Some(clean.chars().take(140).collect());
        }
    }
    None
}

fn process_html_document(html: &str) -> (String, String, usize) {
    // 1. Version brute lisible : on retire uniquement commentaires + scripts/styles non textuels
    let no_comments = strip_html_comments(html);
    let mut base = no_comments;
    let mut non_text_removed = 0usize;
    for tag in [
        "script", "style", "noscript", "template", "svg", "iframe", "canvas",
    ] {
        let (next, count) = strip_paired_tag(&base, tag);
        base = next;
        non_text_removed += count;
    }

    let raw_body = extract_first_tag_inner(&base, "body").unwrap_or_else(|| base.clone());
    let raw_markdown = html_to_markdown(&raw_body);

    // 2. Version sans habillage : on supprime nav, header, footer, aside, menus, bannières, pubs...
    let (without_chrome, chrome_removed) = strip_html_chrome(&raw_body);

    // 3. On privilégie <article> ou <main> si substantiel (>= 180 caractères)
    let focused = extract_best_main_fragment(&without_chrome).unwrap_or(without_chrome);
    let cleaned_from_html = html_to_markdown(&focused);
    let (cleaned_final, extra_text_removed) = strip_text_document_chrome(&cleaned_from_html);

    let total_removed = non_text_removed + chrome_removed + extra_text_removed;
    (raw_markdown, cleaned_final, total_removed)
}

fn strip_html_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn find_tag_end(s: &str, start: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = start;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn parse_tag_name(tag_inner: &str) -> (bool, String) {
    let trimmed = tag_inner.trim_start();
    let is_closing = trimmed.starts_with('/');
    let after_slash = if is_closing {
        trimmed[1..].trim_start()
    } else {
        trimmed
    };
    let name: String = after_slash
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    (is_closing, name)
}

fn is_self_closing_tag(tag_inner: &str, tag_name: &str) -> bool {
    tag_inner.trim_end().ends_with('/')
        || matches!(
            tag_name,
            "area"
                | "base"
                | "br"
                | "col"
                | "embed"
                | "hr"
                | "img"
                | "input"
                | "link"
                | "meta"
                | "param"
                | "source"
                | "track"
                | "wbr"
        )
}

fn strip_paired_tag(html: &str, target_tag: &str) -> (String, usize) {
    let mut out = String::with_capacity(html.len());
    let mut i = 0usize;
    let mut removed = 0usize;

    while let Some(rel_lt) = html[i..].find('<') {
        let lt = i + rel_lt;
        let Some(gt) = find_tag_end(html, lt + 1) else {
            out.push_str(&html[i..]);
            return (out, removed);
        };
        let inner = &html[lt + 1..gt];
        let (is_closing, name) = parse_tag_name(inner);
        if !is_closing && name == target_tag {
            out.push_str(&html[i..lt]);
            removed += 1;
            if is_self_closing_tag(inner, &name) {
                i = gt + 1;
                continue;
            }
            i = skip_until_matching_close(html, gt + 1, target_tag);
        } else {
            out.push_str(&html[i..=gt]);
            i = gt + 1;
        }
    }
    out.push_str(&html[i..]);
    (out, removed)
}

fn skip_until_matching_close(html: &str, start: usize, target_tag: &str) -> usize {
    let mut depth = 1usize;
    let mut pos = start;
    while let Some(rel_lt) = html[pos..].find('<') {
        let lt = pos + rel_lt;
        let Some(gt) = find_tag_end(html, lt + 1) else {
            return html.len();
        };
        let inner = &html[lt + 1..gt];
        let (is_closing, name) = parse_tag_name(inner);
        if name == target_tag {
            if is_closing {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return gt + 1;
                }
            } else if !is_self_closing_tag(inner, &name) {
                depth += 1;
            }
        }
        pos = gt + 1;
    }
    html.len()
}

fn extract_first_tag_inner(html: &str, target_tag: &str) -> Option<String> {
    let mut pos = 0usize;
    while let Some(rel_lt) = html[pos..].find('<') {
        let lt = pos + rel_lt;
        let gt = find_tag_end(html, lt + 1)?;
        let inner = &html[lt + 1..gt];
        let (is_closing, name) = parse_tag_name(inner);
        if !is_closing && name == target_tag && !is_self_closing_tag(inner, &name) {
            let content_start = gt + 1;
            let end_after_close = skip_until_matching_close(html, content_start, target_tag);
            let slice = &html[content_start..end_after_close];
            let close_needle = format!("</{target_tag}");
            if let Some(last_close) = slice.to_ascii_lowercase().rfind(&close_needle) {
                return Some(slice[..last_close].to_string());
            }
            return Some(slice.to_string());
        }
        pos = gt + 1;
    }
    None
}

fn extract_attr_value(tag_inner: &str, attr_name: &str) -> Option<String> {
    let lower = tag_inner.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let needle = attr_name.as_bytes();
    let mut i = 0usize;

    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let before_ok = i == 0
                || bytes[i - 1].is_ascii_whitespace()
                || bytes[i - 1] == b'"'
                || bytes[i - 1] == b'\'';
            let mut j = i + needle.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if before_ok && j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j >= bytes.len() {
                    return None;
                }
                let orig = tag_inner.as_bytes();
                if orig[j] == b'"' || orig[j] == b'\'' {
                    let q = orig[j];
                    let val_start = j + 1;
                    let mut val_end = val_start;
                    while val_end < orig.len() && orig[val_end] != q {
                        val_end += 1;
                    }
                    return Some(tag_inner[val_start..val_end].to_string());
                } else {
                    let val_start = j;
                    let mut val_end = val_start;
                    while val_end < orig.len()
                        && !orig[val_end].is_ascii_whitespace()
                        && orig[val_end] != b'/'
                    {
                        val_end += 1;
                    }
                    return Some(tag_inner[val_start..val_end].to_string());
                }
            }
        }
        i += 1;
    }
    None
}

fn is_chrome_element(tag_name: &str, tag_inner: &str) -> bool {
    if matches!(
        tag_name,
        "header" | "nav" | "footer" | "aside" | "menu" | "form" | "dialog" | "button"
    ) {
        return true;
    }
    if matches!(tag_name, "html" | "body" | "main" | "article") {
        return false;
    }

    if let Some(aria_hidden) = extract_attr_value(tag_inner, "aria-hidden") {
        if aria_hidden.eq_ignore_ascii_case("true") {
            return true;
        }
    }

    if let Some(role) = extract_attr_value(tag_inner, "role") {
        let r = role.trim().to_ascii_lowercase();
        if matches!(
            r.as_str(),
            "navigation"
                | "banner"
                | "contentinfo"
                | "complementary"
                | "search"
                | "menu"
                | "menubar"
                | "toolbar"
                | "dialog"
                | "alertdialog"
        ) {
            return true;
        }
    }

    let mut combined = String::new();
    if let Some(cls) = extract_attr_value(tag_inner, "class") {
        combined.push_str(&cls);
        combined.push(' ');
    }
    if let Some(id) = extract_attr_value(tag_inner, "id") {
        combined.push_str(&id);
    }

    if combined.trim().is_empty() {
        return false;
    }

    let lower = combined.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();

    const CHROME_EXACT_TOKENS: &[&str] = &[
        "nav",
        "navbar",
        "navigation",
        "topnav",
        "sidenav",
        "subnav",
        "menu",
        "menubar",
        "megamenu",
        "topbar",
        "masthead",
        "header",
        "siteheader",
        "footer",
        "sitefooter",
        "sidebar",
        "aside",
        "breadcrumb",
        "breadcrumbs",
        "pagination",
        "pager",
        "cookie",
        "cookies",
        "consent",
        "gdpr",
        "rgpd",
        "banner",
        "advert",
        "advertisement",
        "ads",
        "adsense",
        "sponsored",
        "promo",
        "newsletter",
        "subscribe",
        "social",
        "share",
        "sharing",
        "comments",
        "comment",
        "disqus",
        "related",
        "recommended",
        "popup",
        "modal",
        "overlay",
        "drawer",
        "toolbar",
        "skiplink",
        "paywall",
        "widget",
    ];

    // Ne supprime pas un conteneur clairement marqué comme contenu principal
    if tokens.iter().any(|t| {
        matches!(
            *t,
            "article" | "post" | "entry" | "story" | "prose" | "markdown"
        )
    }) && !tokens.iter().any(|t| {
        matches!(
            *t,
            "footer" | "nav" | "menu" | "sidebar" | "cookie" | "share" | "related" | "comments"
        )
    }) {
        return false;
    }

    tokens.iter().any(|t| CHROME_EXACT_TOKENS.contains(t))
}

fn strip_html_chrome(html: &str) -> (String, usize) {
    let mut out = String::with_capacity(html.len());
    let mut i = 0usize;
    let mut removed = 0usize;

    while let Some(rel_lt) = html[i..].find('<') {
        let lt = i + rel_lt;
        let Some(gt) = find_tag_end(html, lt + 1) else {
            out.push_str(&html[i..]);
            return (out, removed);
        };
        let inner = &html[lt + 1..gt];
        let (is_closing, name) = parse_tag_name(inner);
        if !is_closing && !name.is_empty() && is_chrome_element(&name, inner) {
            out.push_str(&html[i..lt]);
            removed += 1;
            if is_self_closing_tag(inner, &name) {
                i = gt + 1;
            } else {
                i = skip_until_matching_close(html, gt + 1, &name);
            }
        } else {
            out.push_str(&html[i..=gt]);
            i = gt + 1;
        }
    }
    out.push_str(&html[i..]);
    (out, removed)
}

fn extract_best_main_fragment(html: &str) -> Option<String> {
    for tag in ["article", "main"] {
        if let Some(frag) = extract_first_tag_inner(html, tag) {
            let text_len = strip_all_tags(&frag).trim().chars().count();
            if text_len >= 180 {
                return Some(frag);
            }
        }
    }
    None
}

fn strip_all_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut i = 0usize;
    while let Some(rel_lt) = html[i..].find('<') {
        let lt = i + rel_lt;
        out.push_str(&html[i..lt]);
        if let Some(gt) = find_tag_end(html, lt + 1) {
            i = gt + 1;
        } else {
            return out;
        }
    }
    out.push_str(&html[i..]);
    out
}

fn html_to_markdown(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut i = 0usize;
    let mut in_pre = false;
    let mut pending_link_href: Option<String> = None;
    let mut link_text_buf = String::new();

    while let Some(rel_lt) = html[i..].find('<') {
        let lt = i + rel_lt;
        let text_chunk = &html[i..lt];
        if !text_chunk.is_empty() {
            let decoded = decode_html_entities(text_chunk);
            if pending_link_href.is_some() {
                link_text_buf.push_str(&decoded);
            } else if in_pre {
                out.push_str(&decoded);
            } else {
                let collapsed = collapse_inline_whitespace_preserving_edges(&decoded);
                out.push_str(&collapsed);
            }
        }

        let Some(gt) = find_tag_end(html, lt + 1) else {
            break;
        };
        let inner = &html[lt + 1..gt];
        let (is_closing, name) = parse_tag_name(inner);

        match name.as_str() {
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                if !is_closing {
                    let level = name[1..].parse::<usize>().unwrap_or(2).clamp(1, 6);
                    out.push_str("\n\n");
                    for _ in 0..level {
                        out.push('#');
                    }
                    out.push(' ');
                } else {
                    out.push_str("\n\n");
                }
            }
            "p" | "div" | "section" | "article" | "main" | "tr" | "figure" | "figcaption" => {
                out.push_str("\n\n");
            }
            "br" => out.push('\n'),
            "hr" => out.push_str("\n\n---\n\n"),
            "li" => {
                if !is_closing {
                    out.push_str("\n- ");
                } else {
                    out.push('\n');
                }
            }
            "ul" | "ol" => {
                out.push('\n');
            }
            "blockquote" => {
                if !is_closing {
                    out.push_str("\n\n> ");
                } else {
                    out.push_str("\n\n");
                }
            }
            "pre" => {
                if !is_closing {
                    in_pre = true;
                    out.push_str("\n\n```\n");
                } else {
                    in_pre = false;
                    out.push_str("\n```\n\n");
                }
            }
            "code" => {
                if !in_pre {
                    out.push('`');
                }
            }
            "strong" | "b" => {
                if pending_link_href.is_none() {
                    out.push_str("**");
                }
            }
            "em" | "i" => {
                if pending_link_href.is_none() {
                    out.push('*');
                }
            }
            "td" | "th" => {
                if is_closing {
                    out.push_str(" | ");
                }
            }
            "a" => {
                if !is_closing {
                    if let Some(href) = extract_attr_value(inner, "href") {
                        let href_trim = href.trim();
                        if href_trim.starts_with("http://") || href_trim.starts_with("https://") {
                            pending_link_href = Some(href_trim.to_string());
                            link_text_buf.clear();
                        }
                    }
                } else if let Some(href) = pending_link_href.take() {
                    let lbl = collapse_inline_whitespace(&link_text_buf);
                    if !lbl.is_empty() {
                        if lbl == href {
                            out.push_str(&href);
                        } else {
                            out.push_str(&format!("[{lbl}]({href})"));
                        }
                    }
                    link_text_buf.clear();
                }
            }
            _ => {}
        }

        i = gt + 1;
    }

    if i < html.len() {
        let decoded = decode_html_entities(&html[i..]);
        if in_pre {
            out.push_str(&decoded);
        } else {
            out.push_str(&collapse_inline_whitespace_preserving_edges(&decoded));
        }
    }

    clean_markdown_spacing(&out)
}

fn strip_text_document_chrome(text: &str) -> (String, usize) {
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return (String::new(), 0);
    }

    let mut kept: Vec<String> = Vec::with_capacity(lines.len());
    let mut removed = 0usize;
    let mut i = 0usize;

    while i < lines.len() {
        let line = lines[i].trim();

        // Supprime les marqueurs de pagination de documents (ex. "Page 2 / 14", "- 3 -")
        if is_page_marker_line(line) {
            removed += 1;
            i += 1;
            continue;
        }

        // Supprime un bloc de footer légal / copyright / cookies / partage en fin de document
        if i * 2 >= lines.len() && is_footer_start_line(line) {
            removed += 1;
            break;
        }

        // Supprime les blocs de menu de navigation (4+ lignes courtes consécutives de liens/items)
        if is_nav_like_line(line) {
            let mut j = i;
            let mut nav_count = 0usize;
            while j < lines.len() {
                let candidate = lines[j].trim();
                if candidate.is_empty() {
                    j += 1;
                    continue;
                }
                if is_nav_like_line(candidate) {
                    nav_count += 1;
                    j += 1;
                } else {
                    break;
                }
            }
            if nav_count >= 4 {
                removed += 1;
                i = j;
                continue;
            }
        }

        // Supprime les bannières cookies/newsletter isolées
        if is_cookie_or_promo_line(line) {
            removed += 1;
            i += 1;
            continue;
        }

        kept.push(lines[i].to_string());
        i += 1;
    }

    (clean_markdown_spacing(&kept.join("\n")), removed)
}

fn is_page_marker_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    if lower.is_empty() || lower.len() > 36 {
        return false;
    }
    if lower.starts_with("page ")
        && lower.chars().any(|c| c.is_ascii_digit())
        && (lower.contains('/')
            || lower.contains(" sur ")
            || lower.contains(" of ")
            || lower.split_whitespace().count() <= 3)
    {
        return true;
    }
    if lower.starts_with("- ") && lower.ends_with(" -") {
        let mid = lower.trim_matches(['-', ' ']);
        return !mid.is_empty() && mid.chars().all(|c| c.is_ascii_digit());
    }
    false
}

fn is_footer_start_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    if lower.len() > 140 {
        return false;
    }
    const FOOTER_MARKERS: &[&str] = &[
        "©",
        "copyright",
        "tous droits réservés",
        "tous droits reserves",
        "all rights reserved",
        "mentions légales",
        "mentions legales",
        "politique de confidentialité",
        "politique de confidentialite",
        "privacy policy",
        "terms of service",
        "conditions générales",
        "conditions generales",
        "suivez-nous",
        "follow us",
        "partager cet article",
        "share this article",
        "inscrivez-vous à notre newsletter",
        "subscribe to our newsletter",
    ];
    FOOTER_MARKERS.iter().any(|m| lower.contains(m))
}

fn is_cookie_or_promo_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    if lower.is_empty() || lower.len() > 180 {
        return false;
    }
    const MARKERS: &[&str] = &[
        "accepter les cookies",
        "gérer mes cookies",
        "accept all cookies",
        "manage cookies",
        "cookie preferences",
        "aller au contenu principal",
        "skip to main content",
        "skip to content",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

fn is_nav_like_line(line: &str) -> bool {
    if line.is_empty() || line.len() > 95 {
        return false;
    }
    let clean = line.trim_start_matches(['-', '*', '•', ' ']);
    if clean.starts_with('[') && clean.contains("](") && clean.ends_with(')') {
        return true;
    }
    let sep_count = clean.matches('|').count()
        + clean.matches('·').count()
        + clean.matches('›').count()
        + clean.matches('»').count();
    if sep_count >= 2 && clean.len() < 90 {
        return true;
    }
    false
}

fn normalize_line_endings(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n")
}

fn collapse_inline_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn collapse_inline_whitespace_preserving_edges(s: &str) -> String {
    let leading_ws = s.chars().next().is_some_and(char::is_whitespace);
    let trailing_ws = s.chars().last().is_some_and(char::is_whitespace);
    let core = collapse_inline_whitespace(s);
    if core.is_empty() {
        return if leading_ws || trailing_ws {
            " ".to_string()
        } else {
            String::new()
        };
    }
    let mut out = String::with_capacity(core.len() + 2);
    if leading_ws {
        out.push(' ');
    }
    out.push_str(&core);
    if trailing_ws {
        out.push(' ');
    }
    out
}

fn clean_markdown_spacing(input: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut blank_run = 0usize;

    for raw_line in normalize_line_endings(input).lines() {
        let trimmed = raw_line.trim_end();
        if trimmed.trim().is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank_run = 0;
            lines.push(trimmed.trim_start_matches(' ').to_string());
        }
    }

    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }

    lines.join("\n")
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            if semi <= 12 {
                let entity = &after[..semi];
                if let Some(decoded) = decode_single_entity(entity) {
                    out.push_str(&decoded);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn decode_single_entity(entity: &str) -> Option<String> {
    if let Some(hex) = entity
        .strip_prefix("#x")
        .or_else(|| entity.strip_prefix("#X"))
    {
        let code = u32::from_str_radix(hex, 16).ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    if let Some(dec) = entity.strip_prefix('#') {
        let code = dec.parse::<u32>().ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    let s = match entity {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "rsquo" | "lsquo" => "'",
        "rdquo" | "ldquo" => "\"",
        "laquo" => "«",
        "raquo" => "»",
        "mdash" => "—",
        "ndash" => "–",
        "hellip" => "…",
        "euro" => "€",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "bull" => "•",
        "middot" => "·",
        "eacute" => "é",
        "egrave" => "è",
        "ecirc" => "ê",
        "euml" => "ë",
        "agrave" => "à",
        "acirc" => "â",
        "ccedil" => "ç",
        "icirc" => "î",
        "iuml" => "ï",
        "ocirc" => "ô",
        "ugrave" => "ù",
        "ucirc" => "û",
        "oelig" => "œ",
        "Eacute" => "É",
        "Egrave" => "È",
        "Agrave" => "À",
        "Ccedil" => "Ç",
        _ => return None,
    };
    Some(s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_html_chrome_and_keeps_article_content() {
        let sample = r#"<!doctype html>
        <html>
          <head>
            <title>Guide Rust &amp; Tauri</title>
            <style>.nav { color: red; }</style>
            <script>console.log("tracker");</script>
          </head>
          <body>
            <header class="site-header">
              <nav><a href="https://example.com">Accueil</a><a href="https://example.com/blog">Blog</a></nav>
            </header>
            <div class="cookie-banner"><p>Accepter les cookies</p></div>
            <main>
              <article>
                <h1>Guide Rust &amp; Tauri</h1>
                <p>Voice2Notes transforme vos idées en notes Markdown versionnées avec Git. Ce paragraphe contient suffisamment de texte pour être reconnu comme le contenu principal de l&rsquo;article et conservé intégralement.</p>
                <h2>Points clés</h2>
                <ul>
                  <li>Stockage local Git</li>
                  <li>Interface <strong>dot-stash</strong></li>
                </ul>
              </article>
            </main>
            <aside class="sidebar">Articles similaires</aside>
            <footer>© 2026 Exemple - Tous droits réservés</footer>
          </body>
        </html>"#;

        let doc = parse_uploaded_document("guide.html".into(), sample.into()).unwrap();
        assert_eq!(doc.title, "Guide Rust & Tauri");
        assert_eq!(doc.detected_kind, "html");
        assert!(doc.removed_chrome_blocks >= 4);
        assert!(doc.cleaned_content.contains("Guide Rust & Tauri"));
        assert!(doc.cleaned_content.contains("Stockage local Git"));
        assert!(!doc.cleaned_content.contains("Accepter les cookies"));
        assert!(!doc.cleaned_content.contains("Articles similaires"));
        assert!(!doc.cleaned_content.contains("Tous droits réservés"));
        assert!(!doc.cleaned_content.contains("tracker"));
        // La version brute conserve les sections hors article (mais sans script/style)
        assert!(doc.raw_content.contains("Articles similaires"));
        assert!(!doc.raw_content.contains("tracker"));
    }

    #[test]
    fn strips_text_document_headers_menus_and_footers() {
        let sample = "\
- [Accueil](https://site.test)
- [Produits](https://site.test/p)
- [Tarifs](https://site.test/t)
- [Contact](https://site.test/c)

Page 1 / 4

# Compte-rendu réunion

Voici le contenu utile de la réunion avec les actions à mener.

Page 2 / 4

Deuxième paragraphe important à conserver.

© 2026 Société Exemple - Tous droits réservés
Mentions légales | Politique de confidentialité
";

        let doc = parse_uploaded_document("reunion.md".into(), sample.into()).unwrap();
        assert_eq!(doc.title, "Compte-rendu réunion");
        assert!(doc.removed_chrome_blocks >= 3);
        assert!(doc.cleaned_content.contains("Voici le contenu utile"));
        assert!(doc
            .cleaned_content
            .contains("Deuxième paragraphe important"));
        assert!(!doc.cleaned_content.contains("Page 1 / 4"));
        assert!(!doc.cleaned_content.contains("Tarifs"));
        assert!(!doc.cleaned_content.contains("Tous droits réservés"));
        assert!(doc.raw_content.contains("Tous droits réservés"));
    }
}
