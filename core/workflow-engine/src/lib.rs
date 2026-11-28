//! Moteur de workflows DAG embarqué ultra-léger (Phase 2).
//!
//! Remplace l'exécution lourde d'un outil serveur type `n8n` sur téléphone par
//! un moteur déclaratif JSON exécuté nativement en Rust sur l'appareil.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum WorkflowError {
    #[error("identifiant d'étape dupliqué : {0}")]
    DuplicateStepId(String),

    #[error("dépendance vers une étape inconnue : {0}")]
    UnknownDependency(String),

    #[error("cycle détecté dans le graphe de workflow impliquant l'étape : {0}")]
    CycleDetected(String),

    #[error("le workflow doit contenir au moins une étape")]
    EmptyWorkflow,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WorkflowTrigger {
    VoiceCommand { phrase_pattern: String },
    NoteCreated { theme_filter: Option<String> },
    Manual,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ActionKind {
    SearchVault {
        query_template: String,
    },
    AppendNote {
        relative_path: String,
        template: String,
    },
    LlmPrompt {
        model: String,
        prompt_template: String,
    },
    SpeakTts {
        text_template: String,
    },
    AndroidNotify {
        title: String,
        body_template: String,
    },
    HttpWebhook {
        url: String,
        method: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkflowStep {
    pub id: String,
    pub depends_on: Vec<String>,
    pub action: ActionKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkflowDefinition {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub trigger: WorkflowTrigger,
    pub steps: Vec<WorkflowStep>,
}

/// Valide un workflow DAG (unicité des identifiants, existence des dépendances,
/// absence de cycles) et retourne un ordre topologique d'exécution.
pub fn topological_order(workflow: &WorkflowDefinition) -> Result<Vec<String>, WorkflowError> {
    if workflow.steps.is_empty() {
        return Err(WorkflowError::EmptyWorkflow);
    }

    let mut step_map: HashMap<&str, &WorkflowStep> = HashMap::new();
    for step in &workflow.steps {
        if step_map.insert(step.id.as_str(), step).is_some() {
            return Err(WorkflowError::DuplicateStepId(step.id.clone()));
        }
    }

    for step in &workflow.steps {
        for dep in &step.depends_on {
            if !step_map.contains_key(dep.as_str()) {
                return Err(WorkflowError::UnknownDependency(dep.clone()));
            }
        }
    }

    // DFS 3 couleurs : 0 = non visité, 1 = en cours, 2 = terminé.
    let mut state: HashMap<&str, u8> = HashMap::new();
    let mut order: Vec<String> = Vec::with_capacity(workflow.steps.len());

    fn visit<'a>(
        id: &'a str,
        step_map: &HashMap<&'a str, &'a WorkflowStep>,
        state: &mut HashMap<&'a str, u8>,
        order: &mut Vec<String>,
    ) -> Result<(), WorkflowError> {
        match state.get(id).copied().unwrap_or(0) {
            2 => return Ok(()),
            1 => return Err(WorkflowError::CycleDetected(id.to_string())),
            _ => {}
        }

        state.insert(id, 1);
        let step = step_map[id];
        let mut seen_deps = HashSet::new();
        for dep in &step.depends_on {
            if seen_deps.insert(dep.as_str()) {
                visit(dep.as_str(), step_map, state, order)?;
            }
        }
        state.insert(id, 2);
        order.push(id.to_string());
        Ok(())
    }

    for step in &workflow.steps {
        visit(step.id.as_str(), &step_map, &mut state, &mut order)?;
    }

    Ok(order)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_topological_order_for_valid_dag() {
        let wf = WorkflowDefinition {
            id: "briefing".to_string(),
            name: "Synthèse vocale".to_string(),
            enabled: true,
            trigger: WorkflowTrigger::VoiceCommand {
                phrase_pattern: "résume thème A".to_string(),
            },
            steps: vec![
                WorkflowStep {
                    id: "speak".to_string(),
                    depends_on: vec!["summarize".to_string()],
                    action: ActionKind::SpeakTts {
                        text_template: "{{summarize.output}}".to_string(),
                    },
                },
                WorkflowStep {
                    id: "search".to_string(),
                    depends_on: vec![],
                    action: ActionKind::SearchVault {
                        query_template: "Theme-A".to_string(),
                    },
                },
                WorkflowStep {
                    id: "summarize".to_string(),
                    depends_on: vec!["search".to_string()],
                    action: ActionKind::LlmPrompt {
                        model: "auto:fast".to_string(),
                        prompt_template: "Résume : {{search.output}}".to_string(),
                    },
                },
            ],
        };

        let order = topological_order(&wf).unwrap();
        assert_eq!(order, vec!["search", "summarize", "speak"]);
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
