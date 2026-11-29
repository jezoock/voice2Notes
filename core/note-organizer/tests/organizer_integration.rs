//! Tests d'intégration bout-en-bout :
//! DictationSession -> NoteOrganizerAgent (Tool Calling sur GitVault + Failover FreeLLMAPI)
//! -> preview_proposal (Diff) -> apply_proposal (commits Git) -> _inbox hors-ligne.

use serde_json::json;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use voice2notes_git_vault::{GitAuthor, GitVault, NoteFrontmatter, NoteSource};
use voice2notes_llm_client::{
    CompetencyPolicy, EndpointSource, FailoverRouterConfig, FreeLlmInstanceConfig, FreeLlmRouter,
};
use voice2notes_note_organizer::{
    apply_proposal, preview_proposal, AgentConfig, ClassificationProposal, DictationSession,
    DiffLineKind, NoteOrganizerAgent, OrganizeOutcome, OrganizerError, VaultOperation,
    VoiceCommandConfig,
};

async fn start_mock_llm<F>(handler: F) -> String
where
    F: Fn(&str, &str) -> (u16, String, Option<&'static str>) + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut chunk = [0u8; 2048];
                let header_end = loop {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                };

                let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let path = headers
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or_default()
                    .to_string();

                let content_length: usize = headers
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            v.trim().parse().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);

                let mut body_bytes = buf[header_end + 4..].to_vec();
                while body_bytes.len() < content_length {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    body_bytes.extend_from_slice(&chunk[..n]);
                }
                body_bytes.truncate(content_length);
                let body = String::from_utf8_lossy(&body_bytes).to_string();

                let (status, resp_body, routed_via) = handler(&path, &body);
                let reason = if status == 200 { "OK" } else { "Error" };
                let mut raw = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp_body.len()
                );
                if let Some(via) = routed_via {
                    raw.push_str(&format!("x-routed-via: {via}\r\n"));
                }
                raw.push_str("\r\n");
                raw.push_str(&resp_body);
                let _ = stream.write_all(raw.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    format!("http://{addr}/v1")
}

fn instance(url: String) -> FreeLlmInstanceConfig {
    FreeLlmInstanceConfig {
        base_url: url,
        api_key: "test-key".to_string(),
        enabled: true,
        timeout_ms: 2_000,
    }
}

fn models_ready_json() -> String {
    json!({
        "data": [{ "id": "gemini-2.5-flash", "execution_status": "ready" }]
    })
    .to_string()
}

#[tokio::test]
async fn multi_turn_tool_calling_inspects_vault_previews_diff_and_applies_commit() {
    let tmp = TempDir::new().unwrap();
    let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();

    // Prépare un dépôt existant avec un dossier Theme-A et une note contenant une section "Budget".
    let fm = NoteFrontmatter::new(
        "Projet Alpha",
        Some("Theme-A".to_string()),
        NoteSource::Manual,
    );
    vault
        .create_note(
            "Theme-A/projet-alpha.md",
            Some(&fm),
            "# Projet Alpha\n\n## Budget\n\n- Hébergement : 10 EUR/mois\n\n## Jalons\n\n- MVP",
            None,
        )
        .unwrap();

    // Mock FreeLLMAPI simulant 3 tours :
    // Tour 1 -> appelle `list_tree`
    // Tour 2 -> appelle `read_note_outline` sur `Theme-A/projet-alpha.md`
    // Tour 3 -> retourne la proposition JSON finale (insertion sous `Budget` + tag)
    let llm_url = start_mock_llm(|path, body| {
        if path.starts_with("/v1/models") {
            return (200, models_ready_json(), None);
        }

        if body.contains("\"tool_call_id\":\"call_outline\"") {
            let proposal = json!({
                "summary": "Ajout du poste nom de domaine dans le budget de Projet Alpha",
                "target_theme": "Theme-A",
                "cleaned_markdown": "- Nom de domaine : 12 EUR/an",
                "operations": [
                    {
                        "op": "insert_under_heading",
                        "relative_path": "Theme-A/projet-alpha.md",
                        "heading": "Budget",
                        "markdown_chunk": "- Nom de domaine : 12 EUR/an"
                    },
                    {
                        "op": "update_frontmatter_tags",
                        "relative_path": "Theme-A/projet-alpha.md",
                        "add_tags": ["finance"]
                    }
                ]
            });
            let resp = json!({
                "choices": [{
                    "index": 0,
                    "message": { "role": "assistant", "content": format!("```json\n{proposal}\n```") },
                    "finish_reason": "stop"
                }]
            });
            return (200, resp.to_string(), Some("google/gemini-2.5-flash"));
        }

        if body.contains("\"tool_call_id\":\"call_tree\"") {
            assert!(body.contains("Theme-A/projet-alpha.md"));
            let resp = json!({
                "choices": [{
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": null,
                        "tool_calls": [{
                            "id": "call_outline",
                            "type": "function",
                            "function": {
                                "name": "read_note_outline",
                                "arguments": "{\"relative_path\":\"Theme-A/projet-alpha.md\"}"
                            }
                        }]
                    },
                    "finish_reason": "tool_calls"
                }]
            });
            return (200, resp.to_string(), Some("google/gemini-2.5-flash"));
        }

        let resp = json!({
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [{
                        "id": "call_tree",
                        "type": "function",
                        "function": {
                            "name": "list_tree",
                            "arguments": "{\"prefix\":\"Theme-A\"}"
                        }
                    }]
                },
                "finish_reason": "tool_calls"
            }]
        });
        (200, resp.to_string(), Some("google/gemini-2.5-flash"))
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance(llm_url),
        backup_server: None,
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    let mut session = DictationSession::new(VoiceCommandConfig::default());
    session.feed_utterance("Application organise dans Theme-A");
    session.feed_utterance(
        "Pour le budget de projet alpha, prévoir 12 euros par an pour le nom de domaine.",
    );
    session.feed_utterance("Application termine");

    let agent = NoteOrganizerAgent::new(&router, AgentConfig::default());
    let proposal = agent.organize_session(&vault, &session).await.unwrap();

    assert_eq!(proposal.source_endpoint, Some(EndpointSource::PrimaryLocal));
    assert_eq!(proposal.operations.len(), 2);

    // Vérifie la prévisualisation diff avant validation (le vault n'est pas encore modifié)
    let preview = preview_proposal(&vault, &proposal).unwrap();
    assert_eq!(preview.operations.len(), 2);
    assert!(preview.operations[0]
        .diff_lines
        .iter()
        .any(|l| l.kind == DiffLineKind::Added && l.text.contains("Nom de domaine")));
    assert!(!vault
        .read_note("Theme-A/projet-alpha.md")
        .unwrap()
        .body
        .contains("Nom de domaine"));

    // Validation utilisateur -> écriture + commits Git
    let report = apply_proposal(&vault, &proposal).unwrap();
    assert_eq!(report.applied_paths.len(), 2);
    assert!(!report.commits.is_empty());

    let updated = vault.read_note("Theme-A/projet-alpha.md").unwrap();
    let idx_domain = updated.body.find("Nom de domaine").unwrap();
    let idx_jalons = updated.body.find("## Jalons").unwrap();
    assert!(idx_domain < idx_jalons);
    assert!(updated
        .frontmatter
        .unwrap()
        .tags
        .contains(&"finance".to_string()));
}

#[tokio::test]
async fn fails_over_to_backup_server_when_primary_phone_exhausted() {
    let tmp = TempDir::new().unwrap();
    let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();

    let primary_url = start_mock_llm(|_, _| {
        (
            200,
            json!({ "data": [{ "id": "gemini-2.5-flash", "execution_status": "exhausted" }] })
                .to_string(),
            None,
        )
    })
    .await;

    let backup_url = start_mock_llm(|path, _| {
        if path.starts_with("/v1/models") {
            return (200, models_ready_json(), None);
        }
        let proposal = json!({
            "summary": "Nouvelle note dans Theme-A",
            "target_theme": "Theme-A",
            "cleaned_markdown": "# Courses\n\n- Café en grains",
            "operations": [
                { "op": "create_dir", "relative_path": "Theme-A" },
                {
                    "op": "create_doc",
                    "relative_path": "Theme-A/courses.md",
                    "title": "Courses",
                    "content_markdown": "# Courses\n\n- Café en grains",
                    "tags": ["courses"]
                }
            ]
        });
        let resp = json!({
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": proposal.to_string() },
                "finish_reason": "stop"
            }]
        });
        (200, resp.to_string(), Some("backup/gemini-2.5-flash"))
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance(primary_url),
        backup_server: Some(instance(backup_url)),
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    let mut session = DictationSession::new(VoiceCommandConfig::default());
    session.feed_utterance("Application organise dans Theme-A");
    session.feed_utterance("Acheter du café en grains");
    session.feed_utterance("Application termine");

    let agent = NoteOrganizerAgent::new(&router, AgentConfig::default());
    let outcome = agent.organize_or_enqueue(&vault, &session).await.unwrap();

    let OrganizeOutcome::ProposalReady { proposal } = outcome else {
        panic!("proposition attendue via serveur backup");
    };
    assert_eq!(proposal.source_endpoint, Some(EndpointSource::BackupServer));
    apply_proposal(&vault, &proposal).unwrap();
    assert!(vault
        .read_note("Theme-A/courses.md")
        .unwrap()
        .body
        .contains("Café en grains"));
}

#[tokio::test]
async fn queues_in_inbox_when_offline_then_processes_and_cleans_inbox_on_reconnect() {
    let tmp = TempDir::new().unwrap();
    let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();

    let closed_port = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    };

    // 1. Hors-ligne complet -> enregistrement automatique en _inbox/
    let offline_router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance(format!("http://127.0.0.1:{closed_port}/v1")),
        backup_server: None,
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    let mut session = DictationSession::new(VoiceCommandConfig::default());
    session.feed_utterance("Application organise dans Perso");
    session.feed_utterance("Appeler le dentiste lundi matin");
    session.feed_utterance("Application termine");

    let offline_agent = NoteOrganizerAgent::new(&offline_router, AgentConfig::default());
    let outcome = offline_agent
        .organize_or_enqueue(&vault, &session)
        .await
        .unwrap();

    let OrganizeOutcome::QueuedInInbox { relative_path, .. } = outcome else {
        panic!("mise en file _inbox attendue hors-ligne");
    };
    assert!(relative_path.starts_with("_inbox/"));
    assert!(vault.read_note(&relative_path).is_ok());

    // 2. Retour en ligne -> process_inbox() propose le classement et apply_proposal supprime le brouillon _inbox/
    let online_url = start_mock_llm(|path, _| {
        if path.starts_with("/v1/models") {
            return (200, models_ready_json(), None);
        }
        let proposal = json!({
            "summary": "Rappel dentiste lundi matin",
            "target_theme": "Perso",
            "cleaned_markdown": "- [ ] Appeler le dentiste lundi matin",
            "operations": [{
                "op": "create_doc",
                "relative_path": "Perso/rappels.md",
                "title": "Rappels",
                "content_markdown": "- [ ] Appeler le dentiste lundi matin",
                "tags": ["rappel"]
            }]
        });
        let resp = json!({
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": proposal.to_string() },
                "finish_reason": "stop"
            }]
        });
        (200, resp.to_string(), Some("local/gemini"))
    })
    .await;

    let online_router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance(online_url),
        backup_server: None,
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();
    let online_agent = NoteOrganizerAgent::new(&online_router, AgentConfig::default());
    let pending = online_agent.process_inbox(&vault).await.unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(
        pending[0].inbox_source_path.as_deref(),
        Some(relative_path.as_str())
    );

    let report = apply_proposal(&vault, &pending[0]).unwrap();
    assert_eq!(
        report.deleted_inbox_path.as_deref(),
        Some(relative_path.as_str())
    );
    assert!(vault.read_note(&relative_path).is_err());
    assert!(vault
        .read_note("Perso/rappels.md")
        .unwrap()
        .body
        .contains("dentiste"));
}

#[test]
fn rejects_unsafe_llm_proposal_paths() {
    let tmp = TempDir::new().unwrap();
    let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();

    let malicious = ClassificationProposal {
        proposal_id: "bad-1".to_string(),
        summary: "Tentative hors vault".to_string(),
        target_theme: None,
        cleaned_markdown: "hack".to_string(),
        operations: vec![VaultOperation::CreateDoc {
            relative_path: "../outside.md".to_string(),
            title: "Hack".to_string(),
            content_markdown: "hack".to_string(),
            tags: vec![],
        }],
        source_endpoint: None,
        routed_via: None,
        inbox_source_path: None,
    };

    assert!(matches!(
        preview_proposal(&vault, &malicious),
        Err(OrganizerError::Vault(_))
    ));
    assert!(matches!(
        apply_proposal(&vault, &malicious),
        Err(OrganizerError::Vault(_))
    ));
}
