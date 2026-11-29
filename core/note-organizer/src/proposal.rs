//! Modèles de proposition de classement, prévisualisation diff avant validation
//! utilisateur et application sécurisée sur [`GitVault`].

use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;
use voice2notes_git_vault::{
    append_markdown_chunk, insert_under_heading, validate_vault_rel_path, GitCommitSummary,
    GitVault, NoteFrontmatter, NoteSource, VaultError,
};
use voice2notes_llm_client::EndpointSource;

#[derive(Debug, Error)]
pub enum OrganizerError {
    #[error("proposition IA invalide : {0}")]
    InvalidProposal(String),

    #[error("erreur du dépôt Git Markdown : {0}")]
    Vault(#[from] VaultError),

    #[error("erreur LLM FreeLLMAPI : {0}")]
    Llm(#[from] voice2notes_llm_client::LlmError),

    #[error("l'agent a dépassé la limite d'appels d'outils ({0}) sans produire de proposition")]
    MaxToolTurnsExceeded(usize),
}

/// Opération élémentaire proposée par l'agent classeur avant validation humaine.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum VaultOperation {
    CreateDir {
        relative_path: String,
    },
    CreateDoc {
        relative_path: String,
        title: String,
        content_markdown: String,
        #[serde(default)]
        tags: Vec<String>,
    },
    AppendToDoc {
        relative_path: String,
        markdown_chunk: String,
    },
    InsertUnderHeading {
        relative_path: String,
        heading: String,
        markdown_chunk: String,
    },
    UpdateFrontmatterTags {
        relative_path: String,
        add_tags: Vec<String>,
    },
}

impl VaultOperation {
    pub fn relative_path(&self) -> &str {
        match self {
            Self::CreateDir { relative_path }
            | Self::CreateDoc { relative_path, .. }
            | Self::AppendToDoc { relative_path, .. }
            | Self::InsertUnderHeading { relative_path, .. }
            | Self::UpdateFrontmatterTags { relative_path, .. } => relative_path,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClassificationProposal {
    #[serde(default = "default_proposal_id")]
    pub proposal_id: String,
    pub summary: String,
    pub target_theme: Option<String>,
    pub cleaned_markdown: String,
    pub operations: Vec<VaultOperation>,
    #[serde(default)]
    pub source_endpoint: Option<EndpointSource>,
    #[serde(default)]
    pub routed_via: Option<String>,
    /// Chemin d'une note `_inbox/*.md` d'origine, supprimée après validation.
    #[serde(default)]
    pub inbox_source_path: Option<String>,
}

fn default_proposal_id() -> String {
    Uuid::new_v4().to_string()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OperationPreview {
    pub relative_path: String,
    pub action_label: String,
    pub existed_before: bool,
    pub diff_lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProposalPreview {
    pub proposal_id: String,
    pub summary: String,
    pub target_theme: Option<String>,
    pub operations: Vec<OperationPreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplyProposalReport {
    pub proposal_id: String,
    pub applied_paths: Vec<String>,
    pub commits: Vec<GitCommitSummary>,
    pub deleted_inbox_path: Option<String>,
}

/// Vérifie qu'une proposition respecte toutes les règles de sécurité (chemins valides,
/// pas de traversée `..`, pas d'accès à `.git/`, opérations non vides).
pub fn validate_proposal(proposal: &ClassificationProposal) -> Result<(), OrganizerError> {
    if proposal.summary.trim().is_empty() {
        return Err(OrganizerError::InvalidProposal(
            "le résumé (`summary`) ne peut pas être vide".to_string(),
        ));
    }
    if proposal.operations.is_empty() {
        return Err(OrganizerError::InvalidProposal(
            "la proposition doit contenir au moins une opération".to_string(),
        ));
    }

    for op in &proposal.operations {
        validate_vault_rel_path(op.relative_path())?;
        if let VaultOperation::CreateDoc {
            relative_path,
            title,
            ..
        } = op
        {
            if !relative_path.to_lowercase().ends_with(".md") {
                return Err(OrganizerError::InvalidProposal(format!(
                    "un document doit avoir l'extension .md : {relative_path}"
                )));
            }
            if title.trim().is_empty() {
                return Err(OrganizerError::InvalidProposal(format!(
                    "titre vide pour {relative_path}"
                )));
            }
        }
    }

    if let Some(inbox_path) = &proposal.inbox_source_path {
        validate_vault_rel_path(inbox_path)?;
    }

    Ok(())
}

/// Génère une prévisualisation détaillée (lignes de diff) pour l'écran de validation
/// avant toute écriture dans le dépôt Git.
pub fn preview_proposal(
    vault: &GitVault,
    proposal: &ClassificationProposal,
) -> Result<ProposalPreview, OrganizerError> {
    validate_proposal(proposal)?;

    let mut op_previews = Vec::with_capacity(proposal.operations.len());

    for op in &proposal.operations {
        match op {
            VaultOperation::CreateDir { relative_path } => {
                let existed = vault
                    .root()
                    .join(validate_vault_rel_path(relative_path)?)
                    .is_dir();
                op_previews.push(OperationPreview {
                    relative_path: relative_path.clone(),
                    action_label: if existed {
                        "Dossier déjà existant".to_string()
                    } else {
                        "Créer le dossier".to_string()
                    },
                    existed_before: existed,
                    diff_lines: vec![DiffLine {
                        kind: DiffLineKind::Added,
                        text: format!("{relative_path}/"),
                    }],
                });
            }
            VaultOperation::CreateDoc {
                relative_path,
                title,
                content_markdown,
                ..
            } => {
                let existing = vault.read_note(relative_path).ok();
                let existed_before = existing.is_some();
                let action_label = if existed_before {
                    format!("Ajouter au document existant « {title} »")
                } else {
                    format!("Créer le document « {title} »")
                };
                let before = existing.map(|d| d.body).unwrap_or_default();
                let after = if existed_before {
                    append_markdown_chunk(&before, content_markdown)
                } else {
                    content_markdown.clone()
                };
                op_previews.push(OperationPreview {
                    relative_path: relative_path.clone(),
                    action_label,
                    existed_before,
                    diff_lines: compute_simple_diff(&before, &after),
                });
            }
            VaultOperation::AppendToDoc {
                relative_path,
                markdown_chunk,
            } => {
                let existing = vault.read_note(relative_path).ok();
                let existed_before = existing.is_some();
                let before = existing.map(|d| d.body).unwrap_or_default();
                let after = append_markdown_chunk(&before, markdown_chunk);
                op_previews.push(OperationPreview {
                    relative_path: relative_path.clone(),
                    action_label: if existed_before {
                        "Ajouter à la fin du document".to_string()
                    } else {
                        "Créer le document et ajouter le contenu".to_string()
                    },
                    existed_before,
                    diff_lines: compute_simple_diff(&before, &after),
                });
            }
            VaultOperation::InsertUnderHeading {
                relative_path,
                heading,
                markdown_chunk,
            } => {
                let existing = vault.read_note(relative_path).ok();
                let existed_before = existing.is_some();
                let before = existing.map(|d| d.body).unwrap_or_default();
                let (after, heading_existed) =
                    insert_under_heading(&before, heading, markdown_chunk);
                let action_label = if heading_existed {
                    format!("Insérer sous la section « {heading} »")
                } else {
                    format!("Créer la section « {heading} » et insérer")
                };
                op_previews.push(OperationPreview {
                    relative_path: relative_path.clone(),
                    action_label,
                    existed_before,
                    diff_lines: compute_simple_diff(&before, &after),
                });
            }
            VaultOperation::UpdateFrontmatterTags {
                relative_path,
                add_tags,
            } => {
                let existed_before = vault.read_note(relative_path).is_ok();
                op_previews.push(OperationPreview {
                    relative_path: relative_path.clone(),
                    action_label: format!("Ajouter les tags : {}", add_tags.join(", ")),
                    existed_before,
                    diff_lines: add_tags
                        .iter()
                        .map(|t| DiffLine {
                            kind: DiffLineKind::Added,
                            text: format!("+tag: {t}"),
                        })
                        .collect(),
                });
            }
        }
    }

    Ok(ProposalPreview {
        proposal_id: proposal.proposal_id.clone(),
        summary: proposal.summary.clone(),
        target_theme: proposal.target_theme.clone(),
        operations: op_previews,
    })
}

/// Applique une proposition validée par l'utilisateur sur le [`GitVault`] et crée
/// les commits Git correspondants.
pub fn apply_proposal(
    vault: &GitVault,
    proposal: &ClassificationProposal,
) -> Result<ApplyProposalReport, OrganizerError> {
    validate_proposal(proposal)?;

    let mut applied_paths = Vec::new();
    let mut commits = Vec::new();
    let theme_slug = proposal
        .target_theme
        .as_deref()
        .unwrap_or("general")
        .to_lowercase();

    for op in &proposal.operations {
        let maybe_commit = match op {
            VaultOperation::CreateDir { relative_path } => vault.create_dir(relative_path)?,
            VaultOperation::CreateDoc {
                relative_path,
                title,
                content_markdown,
                tags,
            } => {
                let commit_msg = format!("note({theme_slug}): {}", proposal.summary);
                if vault.read_note(relative_path).is_ok() {
                    vault.append_to_note(relative_path, content_markdown, Some(&commit_msg))?
                } else {
                    let mut fm = NoteFrontmatter::new(
                        title.clone(),
                        proposal.target_theme.clone(),
                        NoteSource::Voice,
                    );
                    fm.tags = tags.clone();
                    vault.create_note(
                        relative_path,
                        Some(&fm),
                        content_markdown,
                        Some(&commit_msg),
                    )?
                }
            }
            VaultOperation::AppendToDoc {
                relative_path,
                markdown_chunk,
            } => {
                let commit_msg = format!("note({theme_slug}): complète {relative_path}");
                if vault.read_note(relative_path).is_ok() {
                    vault.append_to_note(relative_path, markdown_chunk, Some(&commit_msg))?
                } else {
                    let title = relative_path
                        .rsplit('/')
                        .next()
                        .unwrap_or(relative_path)
                        .trim_end_matches(".md");
                    let fm = NoteFrontmatter::new(
                        title,
                        proposal.target_theme.clone(),
                        NoteSource::Voice,
                    );
                    vault.create_note(
                        relative_path,
                        Some(&fm),
                        markdown_chunk,
                        Some(&commit_msg),
                    )?
                }
            }
            VaultOperation::InsertUnderHeading {
                relative_path,
                heading,
                markdown_chunk,
            } => {
                let commit_msg =
                    format!("note({theme_slug}): section '{heading}' dans {relative_path}");
                if vault.read_note(relative_path).is_ok() {
                    let (_, commit) = vault.insert_under_heading(
                        relative_path,
                        heading,
                        markdown_chunk,
                        Some(&commit_msg),
                    )?;
                    commit
                } else {
                    let title = relative_path
                        .rsplit('/')
                        .next()
                        .unwrap_or(relative_path)
                        .trim_end_matches(".md");
                    let fm = NoteFrontmatter::new(
                        title,
                        proposal.target_theme.clone(),
                        NoteSource::Voice,
                    );
                    let body = format!("## {heading}\n\n{markdown_chunk}");
                    vault.create_note(relative_path, Some(&fm), &body, Some(&commit_msg))?
                }
            }
            VaultOperation::UpdateFrontmatterTags {
                relative_path,
                add_tags,
            } => {
                let doc = vault.read_note(relative_path)?;
                let mut fm = doc.frontmatter.unwrap_or_else(|| {
                    NoteFrontmatter::new(
                        relative_path.clone(),
                        proposal.target_theme.clone(),
                        NoteSource::Voice,
                    )
                });
                for tag in add_tags {
                    if !fm
                        .tags
                        .iter()
                        .any(|existing| existing.eq_ignore_ascii_case(tag))
                    {
                        fm.tags.push(tag.clone());
                    }
                }
                let commit_msg = format!("tag({theme_slug}): met à jour tags de {relative_path}");
                vault.update_note(relative_path, Some(&fm), &doc.body, Some(&commit_msg))?
            }
        };

        applied_paths.push(op.relative_path().to_string());
        if let Some(commit) = maybe_commit {
            commits.push(commit);
        }
    }

    let mut deleted_inbox_path = None;
    if let Some(inbox_path) = &proposal.inbox_source_path {
        if vault.read_note(inbox_path).is_ok() {
            if let Some(commit) = vault.delete_entry(
                inbox_path,
                Some(&format!("inbox: archive brouillon traité {inbox_path}")),
            )? {
                commits.push(commit);
            }
            deleted_inbox_path = Some(inbox_path.clone());
        }
    }

    Ok(ApplyProposalReport {
        proposal_id: proposal.proposal_id.clone(),
        applied_paths,
        commits,
        deleted_inbox_path,
    })
}

/// Diff ligne-à-ligne simple et compact pour l'aperçu UI avant validation.
fn compute_simple_diff(before: &str, after: &str) -> Vec<DiffLine> {
    let before_lines: Vec<&str> = before.lines().collect();
    let after_lines: Vec<&str> = after.lines().collect();

    if before_lines.is_empty() {
        return after_lines
            .into_iter()
            .map(|l| DiffLine {
                kind: DiffLineKind::Added,
                text: l.to_string(),
            })
            .collect();
    }

    let mut common_prefix = 0usize;
    while common_prefix < before_lines.len()
        && common_prefix < after_lines.len()
        && before_lines[common_prefix] == after_lines[common_prefix]
    {
        common_prefix += 1;
    }

    let mut common_suffix = 0usize;
    while common_suffix < (before_lines.len() - common_prefix)
        && common_suffix < (after_lines.len() - common_prefix)
        && before_lines[before_lines.len() - 1 - common_suffix]
            == after_lines[after_lines.len() - 1 - common_suffix]
    {
        common_suffix += 1;
    }

    let mut diff = Vec::new();
    let ctx_start = common_prefix.saturating_sub(2);
    for line in &before_lines[ctx_start..common_prefix] {
        diff.push(DiffLine {
            kind: DiffLineKind::Context,
            text: (*line).to_string(),
        });
    }
    for line in &before_lines[common_prefix..before_lines.len() - common_suffix] {
        diff.push(DiffLine {
            kind: DiffLineKind::Removed,
            text: (*line).to_string(),
        });
    }
    for line in &after_lines[common_prefix..after_lines.len() - common_suffix] {
        diff.push(DiffLine {
            kind: DiffLineKind::Added,
            text: (*line).to_string(),
        });
    }
    let suffix_start = after_lines.len() - common_suffix;
    let suffix_end = (suffix_start + 2).min(after_lines.len());
    for line in &after_lines[suffix_start..suffix_end] {
        diff.push(DiffLine {
            kind: DiffLineKind::Context,
            text: (*line).to_string(),
        });
    }
    diff
}
