use thiserror::Error;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("chemin invalide dans le vault : {0}")]
    InvalidPath(String),

    #[error("accès interdit aux métadonnées Git : {0}")]
    ForbiddenGitPath(String),

    #[error("élément introuvable dans le vault : {0}")]
    NotFound(String),

    #[error("l'élément existe déjà dans le vault : {0}")]
    AlreadyExists(String),

    #[error("erreur d'entrée/sortie : {0}")]
    Io(#[from] std::io::Error),

    #[error("erreur Git : {0}")]
    Git(#[from] git2::Error),

    #[error("frontmatter YAML malformé : {0}")]
    MalformedFrontmatter(String),

    #[error("encodage UTF-8 invalide : {0}")]
    InvalidUtf8(String),
}
