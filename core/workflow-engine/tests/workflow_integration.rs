//! Tests d'intégration Phase 2 :
//! 1. Exécution DAG embarqué (ListPendingTasks -> LlmPrompt -> SpeakTts + HttpWebhook)
//! 2. Assistant vocal conversationnel avec Tool Calling sur GitVault
//! 3. Indexation incrémentale & recherche sémantique (/v1/embeddings + cosinus)

use serde_json::json;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use voice2notes_git_vault::{GitAuthor, GitVault, NoteFrontmatter, NoteSource};
use voice2notes_llm_client::{
    CompetencyPolicy, FailoverRouterConfig, FreeLlmInstanceConfig, FreeLlmRouter,
};
use voice2notes_workflow_engine::{
    list_workflows, save_workflow, ActionKind, SemanticIndex, TriggerContext, VoiceAssistant,
    WorkflowDefinition, WorkflowExecutor, WorkflowStep, WorkflowTrigger,
};

async fn start_mock_http<F>(handler: F) -> String
where
    F: Fn(&str, &str) -> String + Send + Sync + 'static,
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
                let content_len: usize = headers
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            v.trim().parse().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);
                let mut body = buf[header_end + 4..].to_vec();
                while body.len() < content_len {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&chunk[..n]);
                }
                body.truncate(content_len);
                let body_str = String::from_utf8_lossy(&body).to_string();

                let resp_body = handler(&path, &body_str);
                let raw = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = stream.write_all(raw.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    format!("http://{addr}")
}

fn router_for(base_url: String) -> FreeLlmRouter {
    FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: FreeLlmInstanceConfig {
            base_url,
            api_key: "test".to_string(),
            enabled: true,
            timeout_ms: 2_000,
        },
        backup_server: None,
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap()
}

#[tokio::test]
async fn executes_persisted_dag_workflow_with_tasks_llm_tts_and_webhook() {
    let tmp = TempDir::new().unwrap();
    let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();
    let fm = NoteFrontmatter::new("Tâches", Some("Theme-A".to_string()), NoteSource::Voice);
    vault
        .create_note(
            "Theme-A/taches.md",
            Some(&fm),
            "# Tâches\n\n- [ ] Finaliser build Android\n- [x] Configurer CI",
            None,
        )
        .unwrap();

    let webhook_received: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let wh_capture = Arc::clone(&webhook_received);
    let webhook_base = start_mock_http(move |_, body| {
        wh_capture.lock().unwrap().push(body.to_string());
        json!({ "ok": true }).to_string()
    })
    .await;

    let llm_base = start_mock_http(|path, _| {
        if path.starts_with("/v1/models") {
            return json!({ "data": [{ "id": "gemini-2.5-flash", "execution_status": "ready" }] })
                .to_string();
        }
        json!({
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": "Il reste une tâche : finaliser le build Android." },
                "finish_reason": "stop"
            }]
        })
        .to_string()
    })
    .await;

    let wf = WorkflowDefinition {
        id: "daily-tasks".to_string(),
        name: "Briefing tâches".to_string(),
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
                    system_prompt: None,
                    prompt_template: "Résume : {{tasks.output}}".to_string(),
                },
            },
            WorkflowStep {
                id: "speak".to_string(),
                depends_on: vec!["summary".to_string()],
                action: ActionKind::SpeakTts {
                    text_template: "{{summary.output}}".to_string(),
                },
            },
            WorkflowStep {
                id: "hook".to_string(),
                depends_on: vec!["summary".to_string()],
                action: ActionKind::HttpWebhook {
                    url: format!("{webhook_base}/hook"),
                    method: "POST".to_string(),
                    body_template: Some(r#"{"summary":"{{summary.output}}"}"#.to_string()),
                    headers: BTreeMap::new(),
                },
            },
        ],
    };

    save_workflow(&vault, &wf).unwrap();
    assert_eq!(list_workflows(&vault).unwrap().len(), 1);

    let router = router_for(format!("{llm_base}/v1"));
    let exec = WorkflowExecutor::new(&vault, &router);
    let report = exec
        .run(
            &wf,
            &TriggerContext {
                input: "résume mes tâches".to_string(),
                theme: None,
                note_path: None,
            },
        )
        .await
        .unwrap();

    assert!(report.succeeded);
    assert_eq!(
        report.spoken_responses,
        vec!["Il reste une tâche : finaliser le build Android."]
    );
    assert_eq!(webhook_received.lock().unwrap().len(), 1);
    assert!(webhook_received.lock().unwrap()[0].contains("build Android"));
}

#[tokio::test]
async fn voice_assistant_answers_questions_using_vault_tools() {
    let tmp = TempDir::new().unwrap();
    let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();
    let fm = NoteFrontmatter::new("Vacances", Some("Perso".to_string()), NoteSource::Manual);
    vault
        .create_note(
            "Perso/vacances.md",
            Some(&fm),
            "# Vacances\n\n- [ ] Réserver billets train Lyon",
            None,
        )
        .unwrap();

    let llm_base = start_mock_http(|path, body| {
        if path.starts_with("/v1/models") {
            return json!({ "data": [{ "id": "gemini-2.5-flash", "execution_status": "ready" }] })
                .to_string();
        }
        if body.contains("\"tool_call_id\":\"tc_tasks\"") {
            assert!(body.contains("train Lyon"));
            return json!({
                "choices": [{
                    "index": 0,
                    "message": { "role": "assistant", "content": "Tu dois réserver tes billets de train pour Lyon." },
                    "finish_reason": "stop"
                }]
            })
            .to_string();
        }
        json!({
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [{
                        "id": "tc_tasks",
                        "type": "function",
                        "function": { "name": "list_pending_tasks", "arguments": "{}" }
                    }]
                },
                "finish_reason": "tool_calls"
            }]
        })
        .to_string()
    })
    .await;

    let router = router_for(format!("{llm_base}/v1"));
    let assistant = VoiceAssistant::new(&vault, &router, "auto:smart");
    let reply = assistant
        .ask("Quelles sont mes tâches vacances ?")
        .await
        .unwrap();
    assert!(reply.answer_text.contains("Lyon"));
    assert!(reply.triggered_workflow_id.is_none());
}

#[tokio::test]
async fn semantic_index_embeds_incrementally_and_ranks_by_cosine() {
    let tmp = TempDir::new().unwrap();
    let vault = GitVault::init_or_open(tmp.path(), GitAuthor::default()).unwrap();
    vault
        .create_note(
            "Theme-A/cuisine.md",
            None,
            "# Recette pâtes carbonara",
            None,
        )
        .unwrap();
    vault
        .create_note(
            "Theme-A/rust.md",
            None,
            "# Compilation Rust Android NDK",
            None,
        )
        .unwrap();

    let llm_base = start_mock_http(|_, body| {
        let parsed: serde_json::Value = serde_json::from_str(body).unwrap();
        let inputs = parsed["input"].as_array().unwrap();
        let rows: Vec<_> = inputs
            .iter()
            .enumerate()
            .map(|(i, text)| {
                let s = text.as_str().unwrap_or_default().to_lowercase();
                let vec = if s.contains("rust") || s.contains("android") || s.contains("code") {
                    vec![1.0, 0.0]
                } else {
                    vec![0.0, 1.0]
                };
                json!({ "index": i, "embedding": vec })
            })
            .collect();
        json!({ "data": rows }).to_string()
    })
    .await;

    let router = router_for(format!("{llm_base}/v1"));
    let mut index = SemanticIndex::load_or_new(&vault);

    let r1 = index.sync_with_vault(&vault, &router).await.unwrap();
    assert_eq!(r1.total_indexed, 2);
    assert_eq!(r1.updated_count, 2);

    // Second sync sans changement : 0 appel d'embedding gaspillé !
    let r2 = index.sync_with_vault(&vault, &router).await.unwrap();
    assert_eq!(r2.updated_count, 0);

    let hits = index
        .search(&router, "développement code android", 2)
        .await
        .unwrap();
    assert_eq!(hits[0].relative_path, "Theme-A/rust.md");
    assert!(hits[0].similarity > 0.99);
}
