//! Parseur de commandes vocales temps réel et machine à états d'une session de dictée.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VoiceCommandConfig {
    /// Mot de réveil précédant les commandes (défaut : `"Application"`).
    pub wake_word: String,
    /// Langue principale (ex. `"fr"`).
    pub language: String,
    /// Si `true`, utilise un LLM (Whisper via la source IA) pour transcrire l'audio.
    /// Sinon (`false` par défaut), utilise la transcription locale et réserve le LLM
    /// au nettoyage/affinage du texte.
    #[serde(default)]
    pub use_llm_transcription: bool,
}

impl Default for VoiceCommandConfig {
    fn default() -> Self {
        Self {
            wake_word: "Application".to_string(),
            language: "fr".to_string(),
            use_llm_transcription: false,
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

/// Signal haptique renvoyé au plugin natif Android pour confirmer une commande
/// vocale sans regarder l'écran.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HapticCue {
    ShortSingle,
    DoubleShort,
    DoubleMicro,
    MediumSingle,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Recording,
    Paused,
    Finished,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DictationSegment {
    pub text: String,
    pub theme: Option<String>,
    pub target_doc: Option<String>,
    pub section_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum SessionEvent {
    CommandAccepted {
        command: VoiceCommand,
        haptic: HapticCue,
    },
    DictationAppended {
        text: String,
    },
    IgnoredWhilePaused,
    AlreadyFinished,
}

/// Accumulateur temps réel d'une session de dictée pilotée par commandes vocales.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DictationSession {
    pub config: VoiceCommandConfig,
    pub status: SessionStatus,
    pub current_theme: Option<String>,
    pub current_target_doc: Option<String>,
    pub requested_new_doc: Option<String>,
    pub current_section_hint: Option<String>,
    pub segments: Vec<DictationSegment>,
    pub directives_log: Vec<VoiceCommand>,
}

impl DictationSession {
    pub fn new(config: VoiceCommandConfig) -> Self {
        Self {
            config,
            status: SessionStatus::Recording,
            current_theme: None,
            current_target_doc: None,
            requested_new_doc: None,
            current_section_hint: None,
            segments: Vec::new(),
            directives_log: Vec::new(),
        }
    }

    /// Traite un segment issu du STT temps réel (commande de contrôle ou dictée).
    pub fn feed_utterance(&mut self, utterance: &str) -> SessionEvent {
        if self.status == SessionStatus::Finished {
            return SessionEvent::AlreadyFinished;
        }

        match parse_voice_utterance(utterance, &self.config) {
            UtteranceParseResult::Command { command, .. } => {
                let haptic = match &command {
                    VoiceCommand::SetTheme(theme) => {
                        self.current_theme = Some(theme.clone());
                        HapticCue::ShortSingle
                    }
                    VoiceCommand::NewDocument(title) => {
                        self.requested_new_doc = Some(title.clone());
                        self.current_target_doc = None;
                        HapticCue::ShortSingle
                    }
                    VoiceCommand::AppendToDocument(doc) => {
                        self.current_target_doc = Some(doc.clone());
                        self.requested_new_doc = None;
                        HapticCue::ShortSingle
                    }
                    VoiceCommand::NewSection(section) => {
                        self.current_section_hint = Some(section.clone());
                        HapticCue::ShortSingle
                    }
                    VoiceCommand::CancelLast => {
                        self.segments.pop();
                        HapticCue::DoubleMicro
                    }
                    VoiceCommand::Pause => {
                        self.status = SessionStatus::Paused;
                        HapticCue::MediumSingle
                    }
                    VoiceCommand::Resume => {
                        self.status = SessionStatus::Recording;
                        HapticCue::MediumSingle
                    }
                    VoiceCommand::StopAndProcess => {
                        self.status = SessionStatus::Finished;
                        HapticCue::DoubleShort
                    }
                };
                self.directives_log.push(command.clone());
                SessionEvent::CommandAccepted { command, haptic }
            }
            UtteranceParseResult::DictationText { text } => {
                if self.status == SessionStatus::Paused {
                    return SessionEvent::IgnoredWhilePaused;
                }
                if text.is_empty() {
                    return SessionEvent::DictationAppended { text };
                }
                self.segments.push(DictationSegment {
                    text: text.clone(),
                    theme: self.current_theme.clone(),
                    target_doc: self.current_target_doc.clone(),
                    section_hint: self.current_section_hint.clone(),
                });
                SessionEvent::DictationAppended { text }
            }
        }
    }

    /// Reconstruit le texte brut annoté de ses directives (pour l'agent IA ou `_inbox/`).
    pub fn to_raw_transcript(&self) -> String {
        let mut out = String::new();
        let mut last_theme: Option<&str> = None;
        let mut last_section: Option<&str> = None;

        for seg in &self.segments {
            if seg.theme.as_deref() != last_theme {
                if let Some(theme) = &seg.theme {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(&format!("[Thème : {theme}]\n"));
                }
                last_theme = seg.theme.as_deref();
            }
            if seg.section_hint.as_deref() != last_section {
                if let Some(section) = &seg.section_hint {
                    out.push_str(&format!("## {section}\n"));
                }
                last_section = seg.section_hint.as_deref();
            }
            out.push_str(&seg.text);
            out.push('\n');
        }
        out.trim().to_string()
    }

    /// Intègre une transcription haute fidélité (ex. Whisper via `/v1/audio/transcriptions`)
    /// en filtrant les phrases correspondant à des commandes de contrôle vocales.
    pub fn apply_high_accuracy_transcript(&mut self, stt_text: &str) {
        let mut cleaned_session = Self::new(self.config.clone());
        cleaned_session.current_theme = self.current_theme.clone();
        cleaned_session.current_target_doc = self.current_target_doc.clone();
        cleaned_session.requested_new_doc = self.requested_new_doc.clone();

        for sentence in split_sentences(stt_text) {
            let trimmed = sentence.trim();
            if trimmed.is_empty() {
                continue;
            }
            if cleaned_session.status == SessionStatus::Finished {
                break;
            }
            cleaned_session.feed_utterance(trimmed);
        }

        if !cleaned_session.segments.is_empty() {
            self.segments = cleaned_session.segments;
            if cleaned_session.current_theme.is_some() {
                self.current_theme = cleaned_session.current_theme;
            }
            if cleaned_session.requested_new_doc.is_some() {
                self.requested_new_doc = cleaned_session.requested_new_doc;
            }
            if cleaned_session.current_target_doc.is_some() {
                self.current_target_doc = cleaned_session.current_target_doc;
            }
        }
    }

    pub fn primary_theme(&self) -> Option<String> {
        self.current_theme
            .clone()
            .or_else(|| self.segments.iter().find_map(|s| s.theme.clone()))
    }
}

fn split_sentences(input: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    for (idx, ch) in input.char_indices() {
        if matches!(ch, '.' | '!' | '?' | '\n') {
            let slice = input[start..=idx].trim();
            if !slice.is_empty() {
                parts.push(slice);
            }
            start = idx + ch.len_utf8();
        }
    }
    if start < input.len() {
        let tail = input[start..].trim();
        if !tail.is_empty() {
            parts.push(tail);
        }
    }
    parts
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

    let original_after_wake = strip_original_prefix(trimmed, config.wake_word.chars().count());

    let cmd_norm = after_wake_norm
        .trim_start_matches([',', ':', ';', '-', ' '])
        .trim_end_matches(['.', '!', '?', ','])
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
    fn parses_stop_with_punctuation_and_section_commands() {
        let cfg = VoiceCommandConfig::default();
        assert_eq!(
            parse_voice_utterance("Application, termine.", &cfg),
            UtteranceParseResult::Command {
                command: VoiceCommand::StopAndProcess,
                raw: "Application, termine.".to_string(),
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
    fn dictation_session_tracks_theme_cancel_pause_and_finish() {
        let mut session = DictationSession::new(VoiceCommandConfig::default());

        assert_eq!(
            session.feed_utterance("Application organise dans Thème A"),
            SessionEvent::CommandAccepted {
                command: VoiceCommand::SetTheme("Thème A".to_string()),
                haptic: HapticCue::ShortSingle,
            }
        );
        session.feed_utterance("Première idée importante");
        session.feed_utterance("Oups erreur à supprimer");
        session.feed_utterance("Application annule");
        session.feed_utterance("Application pause");
        assert_eq!(
            session.feed_utterance("Bruit ignoré en pause"),
            SessionEvent::IgnoredWhilePaused
        );
        session.feed_utterance("Application reprends");
        session.feed_utterance("Deuxième idée retenue");
        assert_eq!(
            session.feed_utterance("Application termine"),
            SessionEvent::CommandAccepted {
                command: VoiceCommand::StopAndProcess,
                haptic: HapticCue::DoubleShort,
            }
        );

        assert_eq!(session.status, SessionStatus::Finished);
        assert_eq!(session.segments.len(), 2);
        assert_eq!(session.primary_theme().as_deref(), Some("Thème A"));
        let transcript = session.to_raw_transcript();
        assert!(transcript.contains("Première idée importante"));
        assert!(!transcript.contains("Oups"));
        assert!(transcript.contains("Deuxième idée retenue"));
    }

    #[test]
    fn high_accuracy_stt_strips_spoken_control_commands() {
        let mut session = DictationSession::new(VoiceCommandConfig::default());
        session.apply_high_accuracy_transcript(
            "Application organise dans Thème A. Préparer la démo Android. Application termine.",
        );
        assert_eq!(session.primary_theme().as_deref(), Some("Thème A"));
        assert_eq!(session.segments.len(), 1);
        assert_eq!(session.segments[0].text, "Préparer la démo Android.");
    }
}
