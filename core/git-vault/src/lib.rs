//! Stockage Local-First basé sur un dépôt Git contenant des documents Markdown.
//!
//! Fournit la façade [`GitVault`] (initialisation, CRUD dossiers/notes `.md`,
//! frontmatter YAML, insertion par section, historique/diff/restauration Git,
//! capture hors-ligne `_inbox/` et recherche plein texte).

pub mod error;
pub mod git_ops;
pub mod markdown;
pub mod search;
pub mod vault;

pub use error::VaultError;
pub use git_ops::{FileChangeState, GitAuthor, GitCommitSummary, GitRepo, VaultStatusEntry};
pub use markdown::{
    append_markdown_chunk, extract_headings, insert_under_heading, parse_frontmatter,
    rel_path_to_string, render_frontmatter, render_markdown_note, split_frontmatter,
    validate_vault_rel_path, MarkdownHeading, NoteDocument, NoteFrontmatter, NoteOutline,
    NoteSource, VaultEntry, VaultEntryKind,
};
pub use search::{SearchHit, SearchQuery};
pub use vault::GitVault;
