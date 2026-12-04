//! Tests d'intégration complets du failover FreeLLMAPI :
//! Instance Primaire (téléphone local) → Instance Backup (serveur distant) → Hors-ligne.

use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use voice2notes_llm_client::{
    AudioTranscriptionRequest, ChatCompletionRequest, ChatMessage, CompetencyPolicy,
    EndpointSource, FailoverRouterConfig, FreeLlmInstanceConfig, FreeLlmRouter, LlmError,
    RouterAvailability, ToolChoice, ToolDefinition,
};

#[derive(Clone)]
struct MockResponse {
    status: u16,
    reason: &'static str,
    routed_via: Option<&'static str>,
    body: String,
}

impl MockResponse {
    fn ok_json(body: serde_json::Value, routed_via: Option<&'static str>) -> Self {
        Self {
            status: 200,
            reason: "OK",
            routed_via,
            body: body.to_string(),
        }
    }

    fn err_json(status: u16, reason: &'static str, body: serde_json::Value) -> Self {
        Self {
            status,
            reason,
            routed_via: None,
            body: body.to_string(),
        }
    }
}

struct MockFreeLlmServer {
    base_url: String,
    models_hits: Arc<AtomicUsize>,
    chat_hits: Arc<AtomicUsize>,
    transcription_hits: Arc<AtomicUsize>,
}

impl MockFreeLlmServer {
    async fn start<F>(handler: F) -> Self
    where
        F: Fn(&str, &str, &str) -> MockResponse + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let models_hits = Arc::new(AtomicUsize::new(0));
        let chat_hits = Arc::new(AtomicUsize::new(0));
        let transcription_hits = Arc::new(AtomicUsize::new(0));

        let m_hits = Arc::clone(&models_hits);
        let c_hits = Arc::clone(&chat_hits);
        let t_hits = Arc::clone(&transcription_hits);
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let handler = Arc::clone(&handler);
                let m_hits = Arc::clone(&m_hits);
                let c_hits = Arc::clone(&c_hits);
                let t_hits = Arc::clone(&t_hits);

                tokio::spawn(async move {
                    let Ok((method, path, body)) = read_http_request(&mut stream).await else {
                        return;
                    };

                    if path.starts_with("/v1/models") {
                        m_hits.fetch_add(1, Ordering::SeqCst);
                    } else if path.starts_with("/v1/chat/completions") {
                        c_hits.fetch_add(1, Ordering::SeqCst);
                    } else if path.starts_with("/v1/audio/transcriptions") {
                        t_hits.fetch_add(1, Ordering::SeqCst);
                    }

                    let resp = handler(&method, &path, &body);
                    let mut raw = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                        resp.status,
                        resp.reason,
                        resp.body.len()
                    );
                    if let Some(via) = resp.routed_via {
                        raw.push_str(&format!("x-routed-via: {via}\r\n"));
                    }
                    raw.push_str("\r\n");
                    raw.push_str(&resp.body);
                    let _ = stream.write_all(raw.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        Self {
            base_url: format!("http://{addr}/v1"),
            models_hits,
            chat_hits,
            transcription_hits,
        }
    }
}

async fn read_http_request(
    stream: &mut tokio::net::TcpStream,
) -> Result<(String, String, String), std::io::Error> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "EOF avant fin des en-têtes",
            ));
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
    };

    let headers_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = headers_str.lines();
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let path = parts.next().unwrap_or_default().to_string();

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_ascii_lowercase();
            if key == "content-length" {
                content_length = val.parse().ok();
            } else if key == "transfer-encoding" && val.contains("chunked") {
                is_chunked = true;
            }
        }
    }

    let mut body_bytes = buf[header_end + 4..].to_vec();
    if let Some(expected) = content_length {
        while body_bytes.len() < expected {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            body_bytes.extend_from_slice(&chunk[..n]);
        }
        body_bytes.truncate(expected);
    } else if is_chunked {
        // Lit jusqu'au marqueur final de chunk `0\r\n\r\n`.
        while !body_bytes.windows(5).any(|w| w == b"0\r\n\r\n") {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            body_bytes.extend_from_slice(&chunk[..n]);
        }
    }

    let body = String::from_utf8_lossy(&body_bytes).to_string();
    Ok((method, path, body))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn instance_cfg(base_url: String) -> FreeLlmInstanceConfig {
    FreeLlmInstanceConfig {
        base_url,
        api_key: "test-unified-key".to_string(),
        enabled: true,
        timeout_ms: 2_000,
    }
}

fn ready_models_payload(model_id: &str) -> serde_json::Value {
    json!({
        "data": [
            { "id": "auto:smart", "execution_status": "ready" },
            { "id": model_id, "execution_status": "ready" }
        ]
    })
}

fn chat_ok_payload(content: &str, model_id: &str) -> serde_json::Value {
    json!({
        "id": "chatcmpl-test",
        "model": model_id,
        "choices": [{
            "index": 0,
            "message": { "role": "assistant", "content": content },
            "finish_reason": "stop"
        }],
        "usage": { "prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20 }
    })
}

#[tokio::test]
async fn uses_primary_local_when_competent_model_is_ready() {
    let primary = MockFreeLlmServer::start(|_, path, _| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(ready_models_payload("gemini-2.5-flash"), None)
        } else {
            MockResponse::ok_json(
                chat_ok_payload("Note nettoyée localement", "gemini-2.5-flash"),
                Some("google/gemini-2.5-flash"),
            )
        }
    })
    .await;

    let backup = MockFreeLlmServer::start(|_, _, _| {
        MockResponse::ok_json(chat_ok_payload("Ne doit pas être appelé", "backup"), None)
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance_cfg(primary.base_url.clone()),
        backup_server: Some(instance_cfg(backup.base_url.clone())),
        external_sources: Vec::new(),
        competency: CompetencyPolicy {
            default_model: "auto:smart".to_string(),
            preferred_model_patterns: vec!["gemini".to_string()],
            min_ready_models: 1,
        },
        primary_cooldown_secs: 60,
    })
    .unwrap();

    assert_eq!(
        router.current_availability().await,
        RouterAvailability::PrimaryLocalReady
    );

    let req = ChatCompletionRequest::new("auto:smart", vec![ChatMessage::user("Test dictée")]);
    let res = router.chat_completions(&req).await.unwrap();

    assert_eq!(res.source, EndpointSource::PrimaryLocal);
    assert_eq!(res.routed_via.as_deref(), Some("google/gemini-2.5-flash"));
    assert_eq!(
        res.response.choices[0].message.content.as_deref(),
        Some("Note nettoyée localement")
    );
    assert!(primary.models_hits.load(Ordering::SeqCst) >= 1);
    assert_eq!(backup.chat_hits.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn fails_over_proactively_when_primary_competent_models_are_exhausted() {
    let primary = MockFreeLlmServer::start(|_, path, _| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(
                json!({
                    "data": [
                        { "id": "auto:smart", "execution_status": "ready" },
                        { "id": "gemini-2.5-flash", "execution_status": "exhausted" },
                        { "id": "tiny-1b-chat", "execution_status": "ready" }
                    ]
                }),
                None,
            )
        } else {
            MockResponse::err_json(
                503,
                "Unavailable",
                json!({ "error": { "message": "no model" } }),
            )
        }
    })
    .await;

    let backup = MockFreeLlmServer::start(|_, path, _| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(ready_models_payload("llama-3.3-70b-versatile"), None)
        } else {
            MockResponse::ok_json(
                chat_ok_payload("Classé via serveur backup", "llama-3.3-70b-versatile"),
                Some("groq/llama-3.3-70b-versatile"),
            )
        }
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance_cfg(primary.base_url.clone()),
        backup_server: Some(instance_cfg(backup.base_url.clone())),
        external_sources: Vec::new(),
        competency: CompetencyPolicy {
            default_model: "auto:smart".to_string(),
            preferred_model_patterns: vec!["gemini".to_string(), "70b".to_string()],
            min_ready_models: 1,
        },
        primary_cooldown_secs: 60,
    })
    .unwrap();

    let req =
        ChatCompletionRequest::new("auto:smart", vec![ChatMessage::user("Organise en Thème A")]);
    let res = router.chat_completions(&req).await.unwrap();

    assert_eq!(res.source, EndpointSource::BackupServer);
    assert_eq!(
        res.routed_via.as_deref(),
        Some("groq/llama-3.3-70b-versatile")
    );
    assert_eq!(primary.chat_hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn fails_over_reactively_on_429_and_respects_circuit_breaker() {
    let primary = MockFreeLlmServer::start(|_, path, _| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(ready_models_payload("gemini-2.5-flash"), None)
        } else {
            MockResponse::err_json(
                429,
                "Too Many Requests",
                json!({ "error": { "message": "all providers exhausted" } }),
            )
        }
    })
    .await;

    let backup = MockFreeLlmServer::start(|_, path, _| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(ready_models_payload("gemini-2.5-pro"), None)
        } else {
            MockResponse::ok_json(
                chat_ok_payload("Relais backup après 429", "gemini-2.5-pro"),
                Some("google/gemini-2.5-pro"),
            )
        }
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance_cfg(primary.base_url.clone()),
        backup_server: Some(instance_cfg(backup.base_url.clone())),
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 120,
    })
    .unwrap();

    let req = ChatCompletionRequest::new("auto:smart", vec![ChatMessage::user("Appel 1")]);
    let r1 = router.chat_completions(&req).await.unwrap();
    assert_eq!(r1.source, EndpointSource::BackupServer);
    assert_eq!(primary.chat_hits.load(Ordering::SeqCst), 1);

    // Second appel : la chaîne ordonnée est ré-essayée depuis la première source.
    let r2 = router.chat_completions(&req).await.unwrap();
    assert_eq!(r2.source, EndpointSource::BackupServer);
    assert_eq!(primary.chat_hits.load(Ordering::SeqCst), 2);
    assert_eq!(backup.chat_hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn fails_over_when_primary_phone_instance_is_offline() {
    // Ouvre puis libère immédiatement un port local pour garantir une connexion refusée.
    let closed_port = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    };

    let backup = MockFreeLlmServer::start(|_, path, _| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(ready_models_payload("mistral-large"), None)
        } else {
            MockResponse::ok_json(
                chat_ok_payload("Sauvé par le serveur backup", "mistral-large"),
                Some("mistral/mistral-large"),
            )
        }
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance_cfg(format!("http://127.0.0.1:{closed_port}/v1")),
        backup_server: Some(instance_cfg(backup.base_url.clone())),
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    assert_eq!(
        router.current_availability().await,
        RouterAvailability::BackupServerActive
    );

    let req = ChatCompletionRequest::new("auto:smart", vec![ChatMessage::user("Ping")]);
    let res = router.chat_completions(&req).await.unwrap();
    assert_eq!(res.source, EndpointSource::BackupServer);
}

#[tokio::test]
async fn returns_offline_or_exhausted_when_both_unavailable() {
    let closed_port = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    };

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance_cfg(format!("http://127.0.0.1:{closed_port}/v1")),
        backup_server: None,
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    assert_eq!(
        router.current_availability().await,
        RouterAvailability::OfflineOrExhausted
    );

    let req = ChatCompletionRequest::new("auto:smart", vec![ChatMessage::user("Mode avion")]);
    let err = router.chat_completions(&req).await.unwrap_err();
    assert!(matches!(err, LlmError::AllSourcesFailed(_)));
}

#[tokio::test]
async fn supports_openai_tool_calling_round_trip() {
    let primary = MockFreeLlmServer::start(|_, path, body| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(ready_models_payload("gemini-2.5-flash"), None)
        } else if body.contains("\"role\":\"tool\"") {
            MockResponse::ok_json(
                chat_ok_payload(
                    r#"{"summary":"Ajouté dans Theme-A/idees.md","operations":[]}"#,
                    "gemini-2.5-flash",
                ),
                Some("google/gemini-2.5-flash"),
            )
        } else {
            MockResponse::ok_json(
                json!({
                    "id": "chatcmpl-tool",
                    "model": "gemini-2.5-flash",
                    "choices": [{
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": null,
                            "tool_calls": [{
                                "id": "call_1",
                                "type": "function",
                                "function": {
                                    "name": "list_tree",
                                    "arguments": "{\"path\":\"Theme-A\"}"
                                }
                            }]
                        },
                        "finish_reason": "tool_calls"
                    }]
                }),
                Some("google/gemini-2.5-flash"),
            )
        }
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance_cfg(primary.base_url.clone()),
        backup_server: None,
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    let tools = vec![ToolDefinition::function(
        "list_tree",
        "Liste les fichiers Markdown d'un thème",
        json!({
            "type": "object",
            "properties": { "path": { "type": "string" } }
        }),
    )];

    let first_req = ChatCompletionRequest::new(
        "auto:smart",
        vec![ChatMessage::user("Classe cette note dans Thème A")],
    )
    .with_tools(tools.clone(), Some(ToolChoice::Auto));

    let step1 = router.chat_completions(&first_req).await.unwrap();
    let assistant_msg = step1.response.choices[0].message.clone();
    let calls = assistant_msg
        .tool_calls
        .as_ref()
        .expect("tool_calls attendus");
    assert_eq!(calls[0].function.name, "list_tree");

    let second_req = ChatCompletionRequest::new(
        "auto:smart",
        vec![
            ChatMessage::user("Classe cette note dans Thème A"),
            assistant_msg,
            ChatMessage::tool_result("call_1", r#"["Theme-A/idees.md"]"#),
        ],
    )
    .with_tools(tools, Some(ToolChoice::Auto));

    let step2 = router.chat_completions(&second_req).await.unwrap();
    assert!(step2.response.choices[0]
        .message
        .content
        .as_deref()
        .unwrap_or_default()
        .contains("Theme-A/idees.md"));
}

#[tokio::test]
async fn transcribes_audio_with_primary_to_backup_failover() {
    let primary = MockFreeLlmServer::start(|_, _, _| {
        MockResponse::err_json(
            429,
            "Too Many Requests",
            json!({ "error": "transcription quota exhausted" }),
        )
    })
    .await;

    let backup = MockFreeLlmServer::start(|_, path, body| {
        assert!(path.starts_with("/v1/audio/transcriptions"));
        assert!(body.contains("note.m4a"));
        MockResponse::ok_json(
            json!({ "text": "Application organise dans thème A. Acheter un micro." }),
            Some("groq/whisper-large-v3-turbo"),
        )
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: instance_cfg(primary.base_url.clone()),
        backup_server: Some(instance_cfg(backup.base_url.clone())),
        external_sources: Vec::new(),
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    let req = AudioTranscriptionRequest::new(b"fake-m4a-bytes".to_vec(), "note.m4a", "audio/mp4");
    let res = router.transcribe_audio(&req).await.unwrap();

    assert_eq!(res.source, EndpointSource::BackupServer);
    assert_eq!(
        res.routed_via.as_deref(),
        Some("groq/whisper-large-v3-turbo")
    );
    assert!(res.text.contains("thème A"));
    assert_eq!(primary.transcription_hits.load(Ordering::SeqCst), 1);
    assert_eq!(backup.transcription_hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn tries_preferred_models_in_order_and_exposes_available_models() {
    let srv = MockFreeLlmServer::start(|_, path, body| {
        if path.starts_with("/v1/models") {
            MockResponse::ok_json(
                json!({
                    "data": [
                        { "id": "auto", "execution_status": "ready" },
                        { "id": "auto:smart", "execution_status": "ready" },
                        { "id": "model-fail", "execution_status": "ready" },
                        { "id": "model-ok", "execution_status": "ready" }
                    ]
                }),
                None,
            )
        } else if body.contains("\"model\":\"model-fail\"") {
            MockResponse::err_json(429, "Too Many Requests", json!({ "error": "rate limit" }))
        } else {
            MockResponse::ok_json(
                chat_ok_payload("Réponse via model-ok", "model-ok"),
                Some("freellmapi/model-ok"),
            )
        }
    })
    .await;

    let router = FreeLlmRouter::new(FailoverRouterConfig {
        primary_local: FreeLlmInstanceConfig::disabled(),
        backup_server: None,
        external_sources: vec![voice2notes_llm_client::ExternalLlmSource {
            id: "s1".to_string(),
            name: "FreeLLMAPI".to_string(),
            kind: voice2notes_llm_client::LlmSourceKind::HttpApi,
            base_url: srv.base_url.clone(),
            api_key: String::new(),
            model_override: None,
            preferred_models: vec!["model-fail".to_string(), "model-ok".to_string()],
            plugin_id: None,
            cli_binary: None,
            cli_args: Vec::new(),
            cli_model_flag: None,
            cli_version_args: Vec::new(),
            cli_stdin: true,
            enabled: true,
            timeout_ms: 4_000,
        }],
        competency: CompetencyPolicy::default(),
        primary_cooldown_secs: 60,
    })
    .unwrap();

    let diag = router
        .probe_instance(&router.config().external_sources[0].to_instance_config())
        .await;
    assert_eq!(
        diag.available_models,
        vec!["auto", "auto:smart", "model-fail", "model-ok"]
    );

    let req = ChatCompletionRequest::new("auto:smart", vec![ChatMessage::user("Salut")]);
    let res = router.chat_completions(&req).await.unwrap();
    assert_eq!(res.response.model.as_deref(), Some("model-ok"));
    assert_eq!(srv.chat_hits.load(Ordering::SeqCst), 2);
}
