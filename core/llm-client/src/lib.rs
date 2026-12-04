//! Client OpenAI-compatible pour `tashfeenahmed/freellmapi` avec bascule
//! automatique (failover) de l'instance locale sur téléphone vers une instance
//! serveur de backup lorsque la réserve de tokens des modèles compétents est
//! épuisée ou lorsque l'instance locale est indisponible.

pub mod cli;
pub mod config;
pub mod router;
pub mod types;
pub mod usage;

pub use cli::{probe_cli, run_cli_chat, strip_ansi, CliRuntimeConfig};
pub use config::{
    CompetencyPolicy, EndpointSource, ExternalLlmSource, FailoverRouterConfig,
    FreeLlmInstanceConfig, InstanceDiagnostic, LlmSourceKind, NamedInstanceDiagnostic,
    RouterAvailability,
};
pub use router::{
    filter_competent_ready_models, has_competent_ready_models, should_failover_http, FreeLlmRouter,
    LlmError, PrimaryCircuitBreaker,
};
pub use types::{
    AudioTranscriptionRequest, AudioTranscriptionResponse, CatalogModelEntry, ChatCompletionChoice,
    ChatCompletionRequest, ChatCompletionResponse, ChatMessage, EmbeddingsRequest,
    EmbeddingsResponse, ModelExecutionStatus, ModelListResponse, ResponseFormat, RoutedCompletion,
    TextToSpeechRequest, TextToSpeechResponse, TokenUsage, ToolCall, ToolCallFunction, ToolChoice,
    ToolDefinition, ToolFunctionDefinition,
};
pub use usage::{LlmUsageStore, LlmUsageSummary, ModelUsageStats};
