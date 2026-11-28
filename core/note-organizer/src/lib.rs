//! Parseur de commandes vocales temps réel et modèles de propositions de
//! classement automatique pour `voice2Notes`.

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum OrganizerError {
    #[error("proposition IA invalide : {0}")]
    InvalidProposal(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VoiceCommandConfig {
    /// Mot de réveil précédant les commandes (défaut : `"Application"`).
    pub wake_word: String,
    /// Langue principale (ex. `"fr"`).
    pub language: String,
}

impl Default for VoiceCommandConfig {
    fn default() -> Self {
        Self {
            wake_word: "Application".to_string(),
            language: "fr".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum VoiceCommand {
    SetTheme(String),
    NewDocument(String),
    AppendToDocument(String),
    NewSection(String),
    CancelLast,
    Pause,
    Resume,
    StopAndProcess,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UtteranceParseResult {
    Command { command: VoiceCommand, raw: String },
    DictationText { text: String },
}

/// Opération proposée par l'agent classeur avant validation par l'utilisateur.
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
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClassificationProposal {
    pub summary: String,
    pub target_theme: Option<String>,
    pub cleaned_markdown: String,
    pub operations: Vec<VaultOperation>,
}

/// Analyse une phrase captée en mode dictaphone afin de distinguer une commande
/// de contrôle (commençant par le `wake_word`) d'un texte dicté normal.
pub fn parse_voice_utterance(utterance: &str, config: &VoiceCommandConfig) -> UtteranceParseResult {
    let trimmed = utterance.trim();
    if trimmed.is_empty() {
        return UtteranceParseResult::DictationText {
            text: String::new(),
        };
    }

    let wake_norm = normalize_french(&config.wake_word);
    let utterance_norm = normalize_french(trimmed);

    let Some(after_wake_norm) = strip_prefix_word(&utterance_norm, &wake_norm) else {
        return UtteranceParseResult::DictationText {
            text: trimmed.to_string(),
        };
    };

    // On récupère aussi le suffixe original (avec casse/accents préservés) pour
    // conserver le nom exact du thème ou du document dicté par l'utilisateur.
    let original_after_wake = strip_original_prefix(trimmed, config.wake_word.chars().count());

    let cmd_norm = after_wake_norm
        .trim_start_matches([',', ':', ';', '-', ' '])
        .trim();
    let cmd_orig = original_after_wake
        .trim_start_matches([',', ':', ';', '-', ' '])
        .trim();

    if matches!(
        cmd_norm,
        "termine"
            | "terminee"
            | "fin"
            | "fin de note"
            | "stop"
            | "arrete"
            | "arreter"
            | "stop enregistrement"
    ) {
        return UtteranceParseResult::Command {
            command: VoiceCommand::StopAndProcess,
            raw: trimmed.to_string(),
        };
    }

    if matches!(cmd_norm, "pause" | "mets en pause" | "met en pause") {
        return UtteranceParseResult::Command {
            command: VoiceCommand::Pause,
            raw: trimmed.to_string(),
        };
    }

    if matches!(cmd_norm, "reprends" | "reprendre" | "continue") {
        return UtteranceParseResult::Command {
            command: VoiceCommand::Resume,
            raw: trimmed.to_string(),
        };
    }

    if matches!(
        cmd_norm,
        "annule" | "annuler" | "supprime derniere phrase" | "efface derniere phrase"
    ) {
        return UtteranceParseResult::Command {
            command: VoiceCommand::CancelLast,
            raw: trimmed.to_string(),
        };
    }

    for prefix in [
        "organise dans ",
        "classe dans ",
        "range dans ",
        "dossier ",
        "theme ",
    ] {
        if let Some(arg) = extract_argument(cmd_norm, cmd_orig, prefix) {
            return UtteranceParseResult::Command {
                command: VoiceCommand::SetTheme(arg),
                raw: trimmed.to_string(),
            };
        }
    }

    for prefix in [
        "nouveau document ",
        "cree document ",
        "nouvelle note ",
        "cree note ",
    ] {
        if let Some(arg) = extract_argument(cmd_norm, cmd_orig, prefix) {
            return UtteranceParseResult::Command {
                command: VoiceCommand::NewDocument(arg),
                raw: trimmed.to_string(),
            };
        }
    }

    for prefix in ["ajoute dans ", "complete "] {
        if let Some(arg) = extract_argument(cmd_norm, cmd_orig, prefix) {
            return UtteranceParseResult::Command {
                command: VoiceCommand::AppendToDocument(arg),
                raw: trimmed.to_string(),
            };
        }
    }

    for prefix in ["nouvelle section ", "section "] {
        if let Some(arg) = extract_argument(cmd_norm, cmd_orig, prefix) {
            return UtteranceParseResult::Command {
                command: VoiceCommand::NewSection(arg),
                raw: trimmed.to_string(),
            };
        }
    }

    UtteranceParseResult::DictationText {
        text: trimmed.to_string(),
    }
}

fn strip_prefix_word<'a>(text: &'a str, word: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(word)?;
    match rest.chars().next() {
        None => Some(""),
        Some(c) if c.is_whitespace() || matches!(c, ',' | ':' | ';' | '-') => Some(rest),
        Some(_) => None,
    }
}

fn strip_original_prefix(text: &str, char_len: usize) -> &str {
    match text.char_indices().nth(char_len) {
        Some((byte_idx, _)) => &text[byte_idx..],
        None => "",
    }
}

fn extract_argument(norm: &str, orig: &str, prefix: &str) -> Option<String> {
    if !norm.starts_with(prefix) {
        return None;
    }
    let word_count = prefix.split_whitespace().count();
    let arg_tokens: Vec<&str> = orig.split_whitespace().skip(word_count).collect();
    let joined = arg_tokens
        .join(" ")
        .trim_end_matches(['.', '!', '?', ','])
        .trim()
        .to_string();
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn normalize_french(input: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_theme_organization_command() {
        let cfg = VoiceCommandConfig::default();
        let parsed = parse_voice_utterance("Application organise dans thème A.", &cfg);
        assert_eq!(
            parsed,
            UtteranceParseResult::Command {
                command: VoiceCommand::SetTheme("thème A".to_string()),
                raw: "Application organise dans thème A.".to_string(),
            }
        );
    }

    #[test]
    fn parses_stop_and_section_commands() {
        let cfg = VoiceCommandConfig::default();
        assert_eq!(
            parse_voice_utterance("Application, termine", &cfg),
            UtteranceParseResult::Command {
                command: VoiceCommand::StopAndProcess,
                raw: "Application, termine".to_string(),
            }
        );
        assert_eq!(
            parse_voice_utterance("application nouvelle section Budget 2027", &cfg),
            UtteranceParseResult::Command {
                command: VoiceCommand::NewSection("Budget 2027".to_string()),
                raw: "application nouvelle section Budget 2027".to_string(),
            }
        );
    }

    #[test]
    fn keeps_regular_dictation_unchanged() {
        let cfg = VoiceCommandConfig::default();
        let parsed = parse_voice_utterance("Penser à acheter du café demain matin", &cfg);
        assert_eq!(
            parsed,
            UtteranceParseResult::DictationText {
                text: "Penser à acheter du café demain matin".to_string(),
            }
        );
    }
}
