//! Moteur de traitement vocal, d'analyse IA et d'organisation automatique des
//! notes Markdown dans [`voice2notes_git_vault::GitVault`].

pub mod agent;
pub mod proposal;
pub mod voice_session;

pub use agent::{extract_json_object, AgentConfig, NoteOrganizerAgent, OrganizeOutcome};
pub use proposal::{
    apply_proposal, preview_proposal, validate_proposal, ApplyProposalReport,
    ClassificationProposal, DiffLine, DiffLineKind, OperationPreview, OrganizerError,
    ProposalPreview, VaultOperation,
};
pub use voice_session::{
    parse_voice_utterance, DictationSegment, DictationSession, HapticCue, SessionEvent,
    SessionStatus, UtteranceParseResult, VoiceCommand, VoiceCommandConfig,
};
