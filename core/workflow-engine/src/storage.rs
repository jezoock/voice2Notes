//! Persistance versionnée des workflows JSON dans `<vault>/.voice2notes/workflows/`.

use crate::schema::{topological_order, WorkflowDefinition, WorkflowError, WorkflowTrigger};
use std::fs;
use voice2notes_git_vault::{GitVault, VaultEntryKind};

pub const WORKFLOWS_DIR: &str = ".voice2notes/workflows";

fn sanitize_workflow_id(id: &str) -> Result<String, WorkflowError> {
    let clean: String = id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if clean.is_empty() {
        Err(WorkflowError::InvalidId(id.to_string()))
    } else {
        Ok(clean)
    }
}

pub fn list_workflows(vault: &GitVault) -> Result<Vec<WorkflowDefinition>, WorkflowError> {
    let entries = match vault.list_dir(Some(WORKFLOWS_DIR)) {
        Ok(entries) => entries,
        Err(_) => return Ok(Vec::new()),
    };

    let mut workflows = Vec::new();
    for entry in entries {
        if entry.kind == VaultEntryKind::Directory || !entry.name.ends_with(".json") {
            continue;
        }
        let abs = vault.root().join(&entry.relative_path);
        if let Ok(raw) = fs::read_to_string(abs) {
            if let Ok(wf) = serde_json::from_str::<WorkflowDefinition>(&raw) {
                workflows.push(wf);
            }
        }
    }
    workflows.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(workflows)
}

pub fn save_workflow(
    vault: &GitVault,
    workflow: &WorkflowDefinition,
) -> Result<String, WorkflowError> {
    topological_order(workflow)?;
    let safe_id = sanitize_workflow_id(&workflow.id)?;
    let rel_path = format!("{WORKFLOWS_DIR}/{safe_id}.json");
    let body = serde_json::to_string_pretty(workflow)
        .map_err(|e| WorkflowError::InvalidId(e.to_string()))?;

    let abs = vault.root().join(&rel_path);
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&abs, format!("{body}\n"))?;
    // Commit via GitRepo / GitVault
    vault.update_note(
        &rel_path,
        None,
        &body,
        Some(&format!("workflow: enregistre {}", workflow.name)),
    )?;
    Ok(rel_path)
}

pub fn delete_workflow(vault: &GitVault, id: &str) -> Result<(), WorkflowError> {
    let safe_id = sanitize_workflow_id(id)?;
    let rel_path = format!("{WORKFLOWS_DIR}/{safe_id}.json");
    vault.delete_entry(&rel_path, Some(&format!("workflow: supprime {safe_id}")))?;
    Ok(())
}

/// Trouve le premier workflow vocal actif dont `phrase_pattern` correspond à `utterance`.
pub fn match_voice_trigger<'a>(
    workflows: &'a [WorkflowDefinition],
    utterance: &str,
) -> Option<&'a WorkflowDefinition> {
    let spoken = fold_french(utterance);
    workflows.iter().find(|wf| {
        if !wf.enabled {
            return false;
        }
        match &wf.trigger {
            WorkflowTrigger::VoiceCommand { phrase_pattern } => {
                let pat = fold_french(phrase_pattern);
                !pat.is_empty() && spoken.contains(&pat)
            }
            _ => false,
        }
    })
}

pub(crate) fn fold_french(input: &str) -> String {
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
