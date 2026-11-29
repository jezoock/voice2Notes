//! Moteur de workflows DAG embarqué ultra-léger, assistant vocal conversationnel
//! et recherche sémantique sur le dépôt Git Markdown (Phase 2).
//!
//! Remplace `n8n` sur téléphone par un exécuteur natif Rust (< 300 Ko) stockant
//! les définitions JSON dans `.voice2notes/workflows/`.

pub mod assistant;
pub mod executor;
pub mod schema;
pub mod semantic;
pub mod storage;

pub use assistant::{AssistantReply, VoiceAssistant};
pub use executor::{
    extract_pending_tasks, render_template, NotificationEffect, StepExecutionResult,
    TriggerContext, WorkflowExecutor, WorkflowRunReport,
};
pub use schema::{
    builtin_workflow_templates, topological_order, ActionKind, WorkflowDefinition, WorkflowError,
    WorkflowStep, WorkflowTrigger,
};
pub use semantic::{
    cosine_similarity, IndexedNoteVector, SemanticIndex, SemanticIndexReport, SemanticSearchHit,
};
pub use storage::{
    delete_workflow, list_workflows, match_voice_trigger, save_workflow, WORKFLOWS_DIR,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_topological_order_for_valid_dag() {
        let wf = &builtin_workflow_templates()[0];
        let order = topological_order(wf).unwrap();
        assert_eq!(order, vec!["tasks", "summary", "speak"]);
    }

    #[test]
    fn rejects_cycle_in_workflow_dag() {
        let wf = WorkflowDefinition {
            id: "loop".to_string(),
            name: "Cycle".to_string(),
            enabled: true,
            trigger: WorkflowTrigger::Manual,
            steps: vec![
                WorkflowStep {
                    id: "a".to_string(),
                    depends_on: vec!["b".to_string()],
                    action: ActionKind::AndroidNotify {
                        title: "A".to_string(),
                        body_template: "A".to_string(),
                    },
                },
                WorkflowStep {
                    id: "b".to_string(),
                    depends_on: vec!["a".to_string()],
                    action: ActionKind::AndroidNotify {
                        title: "B".to_string(),
                        body_template: "B".to_string(),
                    },
                },
            ],
        };

        assert!(matches!(
            topological_order(&wf),
            Err(WorkflowError::CycleDetected(_))
        ));
    }
}
