//! Exécution de fournisseurs IA en ligne de commande (CLI locaux) sans clé API HTTP.
//!
//! Permet aux plugins (`cli-antigravity`, `cli-gemini`, `cli-claude`, `cli-claude-code`,
//! `cli-opencode`, ou tout CLI personnalisé) d'être utilisés dans la même chaîne ordonnée
//! de sources IA que les endpoints OpenAI-compatibles.

use crate::config::{EndpointSource, InstanceDiagnostic};
use crate::router::LlmError;
use crate::types::{
    ChatCompletionChoice, ChatCompletionRequest, ChatCompletionResponse, ChatMessage,
    RoutedCompletion, TokenUsage,
};
use serde::{Deserialize, Serialize};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CliRuntimeConfig {
    pub binary: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub model_flag: Option<String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default = "default_true")]
    pub pass_prompt_via_stdin: bool,
    #[serde(default = "default_cli_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_true() -> bool {
    true
}

fn default_cli_timeout_ms() -> u64 {
    90_000
}

/// Supprime les séquences d'échappement ANSI (`\x1b[...m`, etc.) produites par certains CLI.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for next_c in chars.by_ref() {
                    if ('@'..='~').contains(&next_c) {
                        break;
                    }
                }
            } else if matches!(chars.peek(), Some(']')) {
                chars.next();
                for next_c in chars.by_ref() {
                    if next_c == '\u{07}' {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Convertit un historique de messages OpenAI en un prompt texte clair pour un CLI.
pub fn format_messages_as_prompt(messages: &[ChatMessage]) -> String {
    let mut sections = Vec::new();
    for msg in messages {
        let Some(content) = msg
            .content
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        match msg.role.as_str() {
            "system" => sections.push(format!("### Instructions système\n{content}")),
            "assistant" => sections.push(format!("### Réponse précédente\n{content}")),
            "tool" => sections.push(format!("### Résultat d'outil\n{content}")),
            _ => sections.push(content.to_string()),
        }
    }
    sections.join("\n\n")
}

fn spawn_cli(
    binary: &str,
    args: &[String],
    pipe_stdin: bool,
) -> std::io::Result<tokio::process::Child> {
    let stdin_cfg = || {
        if pipe_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        }
    };

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // 1. Essai direct (préféré pour les binaires natifs comme `agy.exe` : évite tout
        //    échappement/limite `cmd.exe` lorsque `{{prompt}}` contient des retours à la ligne).
        let mut direct = Command::new(binary);
        direct
            .args(args)
            .stdin(stdin_cfg())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);
        match direct.spawn() {
            Ok(child) => Ok(child),
            Err(first_err) => {
                // 2. Fallback `cmd /C` pour les shims npm `.cmd`/`.bat` (`gemini`, `claude`, `opencode`).
                let mut cmd = Command::new("cmd");
                cmd.arg("/C")
                    .arg(binary)
                    .args(args)
                    .stdin(stdin_cfg())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .creation_flags(CREATE_NO_WINDOW);
                cmd.spawn().or(Err(first_err))
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut cmd = Command::new(binary);
        cmd.args(args)
            .stdin(stdin_cfg())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.spawn()
    }
}

/// Teste la disponibilité d'un binaire CLI (ex. `<binary> --version`).
pub async fn probe_cli(cfg: &CliRuntimeConfig) -> InstanceDiagnostic {
    let bin = cfg.binary.trim();
    if bin.is_empty() {
        return InstanceDiagnostic {
            reachable: false,
            competent_ready: false,
            total_ready_models: 0,
            competent_ready_models: Vec::new(),
            available_models: Vec::new(),
            error: Some("commande CLI vide".to_string()),
        };
    }

    let check_args = if cfg.version_args.is_empty() {
        vec!["--version".to_string()]
    } else {
        cfg.version_args.clone()
    };

    let child = match spawn_cli(bin, &check_args, false) {
        Ok(c) => c,
        Err(err) => {
            return InstanceDiagnostic {
                reachable: false,
                competent_ready: false,
                total_ready_models: 0,
                competent_ready_models: Vec::new(),
                available_models: Vec::new(),
                error: Some(format!(
                    "CLI « {bin} » introuvable dans le PATH ({err}). Installe-le ou renseigne son chemin complet."
                )),
            };
        }
    };

    let res = tokio::time::timeout(Duration::from_secs(8), child.wait_with_output()).await;
    match res {
        Ok(Ok(output)) if output.status.success() => {
            let stdout = strip_ansi(&String::from_utf8_lossy(&output.stdout));
            let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr));
            let first_line = stdout
                .lines()
                .chain(stderr.lines())
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("CLI disponible")
                .to_string();
            InstanceDiagnostic {
                reachable: true,
                competent_ready: true,
                total_ready_models: 1,
                competent_ready_models: vec![format!("cli:{bin} ({first_line})")],
                available_models: vec!["auto".to_string()],
                error: None,
            }
        }
        Ok(Ok(output)) => {
            let err_txt = strip_ansi(&String::from_utf8_lossy(&output.stderr));
            let out_txt = strip_ansi(&String::from_utf8_lossy(&output.stdout));
            let detail = err_txt
                .lines()
                .chain(out_txt.lines())
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("code de sortie non nul");
            InstanceDiagnostic {
                reachable: false,
                competent_ready: false,
                total_ready_models: 0,
                competent_ready_models: Vec::new(),
                available_models: Vec::new(),
                error: Some(format!("CLI « {bin} » en erreur : {detail}")),
            }
        }
        Ok(Err(err)) => InstanceDiagnostic {
            reachable: false,
            competent_ready: false,
            total_ready_models: 0,
            competent_ready_models: Vec::new(),
            available_models: Vec::new(),
            error: Some(format!(
                "CLI « {bin} » introuvable dans le PATH ({err}). Installe-le ou renseigne son chemin complet."
            )),
        },
        Err(_) => InstanceDiagnostic {
            reachable: false,
            competent_ready: false,
            total_ready_models: 0,
            competent_ready_models: Vec::new(),
            available_models: Vec::new(),
            error: Some(format!("timeout lors du test du CLI « {bin} »")),
        },
    }
}

/// Exécute une complétion chat via un CLI local et retourne une réponse au format OpenAI.
pub async fn run_cli_chat(
    cfg: &CliRuntimeConfig,
    request: &ChatCompletionRequest,
    model_override: Option<&str>,
) -> Result<RoutedCompletion, LlmError> {
    let bin = cfg.binary.trim();
    if bin.is_empty() {
        return Err(LlmError::InvalidConfig("commande CLI vide".to_string()));
    }

    let prompt = format_messages_as_prompt(&request.messages);
    let effective_model = model_override
        .map(str::trim)
        .filter(|m| {
            !m.is_empty()
                && !m.eq_ignore_ascii_case("auto")
                && !m.to_ascii_lowercase().starts_with("auto:")
        })
        .map(ToString::to_string);

    let mut prompt_injected = false;
    let mut model_injected = false;
    let mut resolved_args = Vec::with_capacity(cfg.args.len() + 2);
    for arg in &cfg.args {
        let mut expanded = arg.clone();
        if expanded.contains("{{prompt}}") {
            expanded = expanded.replace("{{prompt}}", &prompt);
            prompt_injected = true;
        }
        if expanded.contains("{{model}}") {
            expanded = expanded.replace("{{model}}", effective_model.as_deref().unwrap_or(""));
            model_injected = true;
        }
        resolved_args.push(expanded);
    }

    if !model_injected {
        if let (Some(flag), Some(model)) = (
            cfg.model_flag
                .as_deref()
                .map(str::trim)
                .filter(|f| !f.is_empty()),
            effective_model.as_deref(),
        ) {
            resolved_args.push(flag.to_string());
            resolved_args.push(model.to_string());
        }
    }

    let send_stdin = cfg.pass_prompt_via_stdin || !prompt_injected;
    let mut child = spawn_cli(bin, &resolved_args, send_stdin)
        .map_err(|e| LlmError::CliExecution(format!("impossible de lancer « {bin} » : {e}")))?;

    if send_stdin {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(prompt.as_bytes())
                .await
                .map_err(|e| LlmError::CliExecution(format!("écriture stdin « {bin} » : {e}")))?;
            let _ = stdin.shutdown().await;
        }
    }

    let timeout = Duration::from_millis(cfg.timeout_ms.max(30_000));
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| {
            LlmError::CliExecution(format!(
                "timeout ({}s) sur le CLI « {bin} »",
                timeout.as_secs()
            ))
        })?
        .map_err(|e| LlmError::CliExecution(format!("attente CLI « {bin} » : {e}")))?;

    let stdout = strip_ansi(&String::from_utf8_lossy(&output.stdout))
        .trim()
        .to_string();
    let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr))
        .trim()
        .to_string();

    if !output.status.success() {
        let detail = if !stderr.is_empty() {
            stderr.chars().take(320).collect::<String>()
        } else {
            stdout.chars().take(320).collect::<String>()
        };
        return Err(LlmError::CliExecution(format!(
            "CLI « {bin} » a échoué (code {:?}) : {detail}",
            output.status.code()
        )));
    }

    if stdout.is_empty() {
        return Err(LlmError::CliExecution(format!(
            "CLI « {bin} » n'a retourné aucune sortie texte"
        )));
    }

    let prompt_tokens = ((prompt.len() / 4).max(1)) as u32;
    let completion_tokens = ((stdout.len() / 4).max(1)) as u32;
    let model_label = effective_model
        .map(|m| format!("cli:{bin}/{m}"))
        .unwrap_or_else(|| format!("cli:{bin}"));

    Ok(RoutedCompletion {
        source: EndpointSource::BackupServer,
        routed_via: Some(model_label.clone()),
        response: ChatCompletionResponse {
            id: None,
            model: Some(model_label),
            choices: vec![ChatCompletionChoice {
                index: 0,
                message: ChatMessage::assistant(stdout),
                finish_reason: Some("stop".to_string()),
            }],
            usage: Some(TokenUsage {
                prompt_tokens: Some(prompt_tokens),
                completion_tokens: Some(completion_tokens),
                total_tokens: Some(prompt_tokens + completion_tokens),
            }),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_ansi_escape_sequences() {
        let raw = "\u{1b}[32mBonjour\u{1b}[0m \u{1b}[1;34mmonde\u{1b}[0m";
        assert_eq!(strip_ansi(raw), "Bonjour monde");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn executes_local_cli_via_stdin_and_returns_completion() {
        let cfg = CliRuntimeConfig {
            binary: "cat".to_string(),
            args: Vec::new(),
            model_flag: None,
            version_args: vec!["--version".to_string()],
            pass_prompt_via_stdin: true,
            timeout_ms: 10_000,
        };
        let req = ChatCompletionRequest::new("auto", vec![ChatMessage::user("Test CLI local")]);
        let res = run_cli_chat(&cfg, &req, None).await.unwrap();
        assert_eq!(
            res.response.choices[0].message.content.as_deref(),
            Some("Test CLI local")
        );
        assert_eq!(res.routed_via.as_deref(), Some("cli:cat"));
    }
}
