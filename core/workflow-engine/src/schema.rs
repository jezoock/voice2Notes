use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum WorkflowError {
    #[error("identifiant d'étape dupliqué : {0}")]
    DuplicateStepId(String),

    #[error("dépendance vers une étape inconnue : {0}")]
    UnknownDependency(String),

    #[error("cycle détecté dans le graphe de workflow impliquant l'étape : {0}")]
    CycleDetected(String),

    #[error("le workflow doit contenir au moins une étape")]
    EmptyWorkflow,

    #[error("identifiant de workflow invalide : {0}")]
    InvalidId(String),

    #[error("erreur lors de l'étape `{step_id}` : {message}")]
    ExecutionFailed { step_id: String, message: String },

    #[error("erreur vault : {0}")]
    Vault(#[from] voice2notes_git_vault::VaultError),

    #[error("erreur LLM : {0}")]
    Llm(#[from] voice2notes_llm_client::LlmError),

    #[error("erreur I/O : {0}")]
    Io(#[from] std::io::Error),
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
        #[serde(default)]
        theme_filter: Option<String>,
    },
    ListPendingTasks {
        #[serde(default)]
        theme_filter: Option<String>,
    },
    AppendNote {
        relative_path: String,
        template: String,
    },
    LlmPrompt {
        model: String,
        #[serde(default)]
        system_prompt: Option<String>,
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
        #[serde(default)]
        body_template: Option<String>,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkflowStep {
    pub id: String,
    #[serde(default)]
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

/// Modèles de workflows prêts à l'emploi proposés dans l'UI Phase 2.
pub fn builtin_workflow_templates() -> Vec<WorkflowDefinition> {
    vec![
        WorkflowDefinition {
            id: "briefing-tasks".to_string(),
            name: "Synthèse vocale des tâches en cours".to_string(),
            enabled: true,
            trigger: WorkflowTrigger::VoiceCommand {
                phrase_pattern: "résume mes tâches".to_string(),
            },
            steps: vec![
                WorkflowStep {
                    id: "tasks".to_string(),
                    depends_on: vec![],
                    action: ActionKind::ListPendingTasks { theme_filter: None },
                },
                WorkflowStep {
                    id: "summary".to_string(),
                    depends_on: vec!["tasks".to_string()],
                    action: ActionKind::LlmPrompt {
                        model: "auto:fast".to_string(),
                        system_prompt: Some(
                            "Tu es un assistant vocal concis. Résume ces tâches en 2-3 phrases naturelles en français."
                                .to_string(),
                        ),
                        prompt_template: "Tâches ouvertes :\n{{tasks.output}}".to_string(),
                    },
                },
                WorkflowStep {
                    id: "speak".to_string(),
                    depends_on: vec!["summary".to_string()],
                    action: ActionKind::SpeakTts {
                        text_template: "{{summary.output}}".to_string(),
                    },
                },
            ],
        },
        WorkflowDefinition {
            id: "theme-briefing".to_string(),
            name: "Briefing vocal d'un thème".to_string(),
            enabled: true,
            trigger: WorkflowTrigger::VoiceCommand {
                phrase_pattern: "briefing thème A".to_string(),
            },
            steps: vec![
                WorkflowStep {
                    id: "find".to_string(),
                    depends_on: vec![],
                    action: ActionKind::SearchVault {
                        query_template: "{{trigger.input}}".to_string(),
                        theme_filter: Some("Theme-A".to_string()),
                    },
                },
                WorkflowStep {
                    id: "digest".to_string(),
                    depends_on: vec!["find".to_string()],
                    action: ActionKind::LlmPrompt {
                        model: "auto:smart".to_string(),
                        system_prompt: Some(
                            "Résume les points clés des notes trouvées en français.".to_string(),
                        ),
                        prompt_template: "Notes trouvées :\n{{find.output}}".to_string(),
                    },
                },
                WorkflowStep {
                    id: "speak".to_string(),
                    depends_on: vec!["digest".to_string()],
                    action: ActionKind::SpeakTts {
                        text_template: "{{digest.output}}".to_string(),
                    },
                },
            ],
        },
        WorkflowDefinition {
            id: "webhook-relay".to_string(),
            name: "Relais Webhook externe (Home Assistant / serveur)".to_string(),
            enabled: false,
            trigger: WorkflowTrigger::Manual,
            steps: vec![
                WorkflowStep {
                    id: "tasks".to_string(),
                    depends_on: vec![],
                    action: ActionKind::ListPendingTasks { theme_filter: None },
                },
                WorkflowStep {
                    id: "post".to_string(),
                    depends_on: vec!["tasks".to_string()],
                    action: ActionKind::HttpWebhook {
                        url: "https://example.invalid/webhook/voice2notes".to_string(),
                        method: "POST".to_string(),
                        body_template: Some(r#"{"tasks":"{{tasks.output}}"}"#.to_string()),
                        headers: BTreeMap::new(),
                    },
                },
            ],
        },
    ]
}
