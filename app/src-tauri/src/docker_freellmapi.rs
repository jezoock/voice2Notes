use crate::state::{AppConfig, AppState};
use serde::Serialize;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use tauri::State;
use uuid::Uuid;

pub const FREELLMAPI_IMAGE: &str = "ghcr.io/tashfeenahmed/freellmapi:latest";
pub const FREELLMAPI_CONTAINER_NAME: &str = "voice2notes-freellmapi";
pub const DEFAULT_FREELLMAPI_PORT: u16 = 3001;

#[derive(Debug, Clone, Serialize)]
pub struct DockerFreeLlmStatus {
    pub supported: bool,
    pub docker_installed: bool,
    pub docker_version: Option<String>,
    pub docker_running: bool,
    pub compose_available: bool,
    pub compose_dir: String,
    pub compose_exists: bool,
    pub container_exists: bool,
    pub container_running: bool,
    pub container_status: String,
    pub image: String,
    pub port: u16,
    pub host_bind: String,
    pub api_base_url: String,
    pub dashboard_url: String,
    pub api_healthy: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DockerActionReport {
    pub status: DockerFreeLlmStatus,
    pub output: String,
    pub updated_config: Option<AppConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct EnvValues {
    encryption_key: Option<String>,
    port: u16,
    host_bind: String,
}

impl Default for EnvValues {
    fn default() -> Self {
        Self {
            encryption_key: None,
            port: DEFAULT_FREELLMAPI_PORT,
            host_bind: "127.0.0.1".to_string(),
        }
    }
}

fn generate_encryption_key_hex() -> String {
    format!(
        "{:032x}{:032x}",
        Uuid::new_v4().as_u128(),
        Uuid::new_v4().as_u128()
    )
}

fn parse_env_content(raw: &str) -> EnvValues {
    let mut vals = EnvValues::default();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            let val = v.trim().trim_matches('"').trim_matches('\'');
            match key {
                "ENCRYPTION_KEY" if !val.is_empty() => {
                    vals.encryption_key = Some(val.to_string());
                }
                "PORT" => {
                    if let Ok(p) = val.parse::<u16>() {
                        if p >= 1024 {
                            vals.port = p;
                        }
                    }
                }
                "HOST_BIND" if !val.is_empty() => {
                    vals.host_bind = val.to_string();
                }
                _ => {}
            }
        }
    }
    vals
}

fn read_env_values(dir: &Path) -> EnvValues {
    let env_path = dir.join(".env");
    fs::read_to_string(&env_path)
        .map(|raw| parse_env_content(&raw))
        .unwrap_or_default()
}

fn build_compose_yaml() -> &'static str {
    r#"services:
  freellmapi:
    image: ghcr.io/tashfeenahmed/freellmapi:latest
    container_name: voice2notes-freellmapi
    env_file:
      - .env
    environment:
      NODE_ENV: production
      PORT: "3001"
    ports:
      - "${HOST_BIND:-127.0.0.1}:${PORT:-3001}:3001"
    volumes:
      - freellmapi-data:/app/server/data
    extra_hosts:
      - "host.docker.internal:host-gateway"
    restart: unless-stopped
    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('http://127.0.0.1:3001/api/ping').then((res) => { if (!res.ok) process.exit(1); }).catch(() => process.exit(1));",
        ]
      interval: 30s
      timeout: 5s
      start_period: 15s
      retries: 3

volumes:
  freellmapi-data:
"#
}

fn ensure_compose_files(dir: &Path, port: u16, expose_lan: bool) -> Result<EnvValues, String> {
    fs::create_dir_all(dir).map_err(|e| {
        format!(
            "impossible de créer le dossier FreeLLMAPI ({}) : {e}",
            dir.display()
        )
    })?;

    let existing = read_env_values(dir);
    let encryption_key = existing
        .encryption_key
        .unwrap_or_else(generate_encryption_key_hex);
    let host_bind = if expose_lan {
        "0.0.0.0".to_string()
    } else {
        "127.0.0.1".to_string()
    };

    let env_content = format!(
        "# Généré automatiquement par voice2Notes — ne supprimez pas ENCRYPTION_KEY.\nENCRYPTION_KEY={encryption_key}\nPORT={port}\nHOST_BIND={host_bind}\n"
    );
    fs::write(dir.join(".env"), env_content)
        .map_err(|e| format!("écriture .env FreeLLMAPI impossible : {e}"))?;

    fs::write(dir.join("docker-compose.yml"), build_compose_yaml())
        .map_err(|e| format!("écriture docker-compose.yml impossible : {e}"))?;

    Ok(EnvValues {
        encryption_key: Some(encryption_key),
        port,
        host_bind,
    })
}

fn docker_cmd() -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new("docker");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW : évite l'apparition de fenêtres console noires sous Windows.
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn run_docker_output(args: &[&str], cwd: Option<&Path>) -> Result<(bool, String), String> {
    let mut cmd = docker_cmd();
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("impossible d'exécuter `docker {}` : {e}", args.join(" ")))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = match (stdout.trim(), stderr.trim()) {
        ("", "") => String::new(),
        (o, "") => o.to_string(),
        ("", e) => e.to_string(),
        (o, e) => format!("{o}\n{e}"),
    };
    Ok((output.status.success(), combined))
}

fn ping_freellmapi_http(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(800)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));

    let req =
        format!("GET /api/ping HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn collect_status_sync(dir: &Path) -> DockerFreeLlmStatus {
    let env_vals = read_env_values(dir);
    let port = env_vals.port;
    let host_bind = env_vals.host_bind;
    let compose_exists = dir.join("docker-compose.yml").is_file();
    let api_base_url = format!("http://127.0.0.1:{port}/v1");
    let dashboard_url = format!("http://127.0.0.1:{port}");

    #[cfg(not(desktop))]
    {
        return DockerFreeLlmStatus {
            supported: false,
            docker_installed: false,
            docker_version: None,
            docker_running: false,
            compose_available: false,
            compose_dir: dir.to_string_lossy().to_string(),
            compose_exists,
            container_exists: false,
            container_running: false,
            container_status: "Non disponible sur mobile".to_string(),
            image: FREELLMAPI_IMAGE.to_string(),
            port,
            host_bind,
            api_base_url,
            dashboard_url,
            api_healthy: false,
            error: Some(
                "Docker est disponible uniquement sur Desktop (Windows/Linux/macOS).".to_string(),
            ),
        };
    }

    #[cfg(desktop)]
    {
        let (docker_installed, docker_version) = match run_docker_output(&["--version"], None) {
            Ok((true, out)) => (
                true,
                Some(out.lines().next().unwrap_or("").trim().to_string()),
            ),
            _ => (false, None),
        };

        if !docker_installed {
            return DockerFreeLlmStatus {
                supported: true,
                docker_installed: false,
                docker_version: None,
                docker_running: false,
                compose_available: false,
                compose_dir: dir.to_string_lossy().to_string(),
                compose_exists,
                container_exists: false,
                container_running: false,
                container_status: "Docker non installé".to_string(),
                image: FREELLMAPI_IMAGE.to_string(),
                port,
                host_bind,
                api_base_url,
                dashboard_url,
                api_healthy: ping_freellmapi_http(port),
                error: Some(
                    "Docker n'est pas détecté dans le PATH. Installe Docker Desktop pour Windows puis relance la vérification."
                        .to_string(),
                ),
            };
        }

        let compose_available = matches!(
            run_docker_output(&["compose", "version"], None),
            Ok((true, _))
        );

        let (docker_running, daemon_err) =
            match run_docker_output(&["info", "--format", "{{.ServerVersion}}"], None) {
                Ok((true, _)) => (true, None),
                Ok((false, msg)) => (false, Some(msg)),
                Err(e) => (false, Some(e)),
            };

        if !docker_running {
            return DockerFreeLlmStatus {
                supported: true,
                docker_installed: true,
                docker_version,
                docker_running: false,
                compose_available,
                compose_dir: dir.to_string_lossy().to_string(),
                compose_exists,
                container_exists: false,
                container_running: false,
                container_status: "Docker arrêté".to_string(),
                image: FREELLMAPI_IMAGE.to_string(),
                port,
                host_bind,
                api_base_url,
                dashboard_url,
                api_healthy: ping_freellmapi_http(port),
                error: Some(format!(
                    "Docker Desktop semble arrêté. Démarre Docker Desktop puis réessaie.{}",
                    daemon_err
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .map(|s| format!(" ({s})"))
                        .unwrap_or_default()
                )),
            };
        }

        let inspect = run_docker_output(
            &[
                "ps",
                "-a",
                "--filter",
                &format!("name=^{FREELLMAPI_CONTAINER_NAME}$"),
                "--format",
                "{{.State}}|{{.Status}}",
            ],
            None,
        );

        let (container_exists, container_running, container_status) = match inspect {
            Ok((true, out)) if !out.trim().is_empty() => {
                let first = out.lines().next().unwrap_or("").trim();
                let mut parts = first.splitn(2, '|');
                let state = parts.next().unwrap_or("").trim();
                let status_text = parts.next().unwrap_or(state).trim();
                (
                    true,
                    state.eq_ignore_ascii_case("running"),
                    status_text.to_string(),
                )
            }
            _ => (false, false, "Non installé".to_string()),
        };

        let api_healthy = ping_freellmapi_http(port);

        DockerFreeLlmStatus {
            supported: true,
            docker_installed: true,
            docker_version,
            docker_running: true,
            compose_available,
            compose_dir: dir.to_string_lossy().to_string(),
            compose_exists,
            container_exists,
            container_running,
            container_status,
            image: FREELLMAPI_IMAGE.to_string(),
            port,
            host_bind,
            api_base_url,
            dashboard_url,
            api_healthy,
            error: if !compose_available {
                Some(
                    "Le plugin `docker compose` est introuvable. Mets à jour Docker Desktop."
                        .to_string(),
                )
            } else {
                None
            },
        }
    }
}

fn validate_external_http_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("seules les URLs http:// ou https:// sont autorisées".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("URL invalide (caractères de contrôle ou espaces interdits)".to_string());
    }
    Ok(trimmed)
}

#[tauri::command]
pub async fn docker_freellmapi_status(
    state: State<'_, AppState>,
) -> Result<DockerFreeLlmStatus, String> {
    let dir: PathBuf = state.freellmapi_dir();
    tauri::async_runtime::spawn_blocking(move || collect_status_sync(&dir))
        .await
        .map_err(|e| format!("échec tâche diagnostic Docker : {e}"))
}

#[tauri::command]
pub async fn docker_freellmapi_install(
    state: State<'_, AppState>,
    port: Option<u16>,
    expose_lan: Option<bool>,
    auto_configure_app: Option<bool>,
) -> Result<DockerActionReport, String> {
    let dir = state.freellmapi_dir();
    let target_port = port.unwrap_or(DEFAULT_FREELLMAPI_PORT);
    if target_port < 1024 {
        return Err("choisis un port supérieur ou égal à 1024 (par défaut 3001)".to_string());
    }
    let lan = expose_lan.unwrap_or(false);
    let configure_app = auto_configure_app.unwrap_or(true);

    let (status, output) = tauri::async_runtime::spawn_blocking(move || -> Result<(DockerFreeLlmStatus, String), String> {
        let initial = collect_status_sync(&dir);
        if !initial.supported {
            return Err("Installation Docker non disponible sur cette plateforme.".to_string());
        }
        if !initial.docker_installed {
            return Err("Docker n'est pas installé. Installe Docker Desktop pour Windows puis réessaie.".to_string());
        }
        if !initial.docker_running {
            return Err("Docker Desktop n'est pas démarré. Lance Docker Desktop puis réessaie.".to_string());
        }
        if !initial.compose_available {
            return Err("`docker compose` est introuvable. Mets à jour Docker Desktop.".to_string());
        }

        ensure_compose_files(&dir, target_port, lan)?;

        let mut logs = Vec::new();
        let (pull_ok, pull_out) = run_docker_output(&["compose", "pull"], Some(&dir))?;
        if !pull_out.is_empty() {
            logs.push(pull_out);
        }
        if !pull_ok {
            return Err(format!(
                "Échec du téléchargement de l'image FreeLLMAPI ({FREELLMAPI_IMAGE}) :\n{}",
                logs.join("\n")
            ));
        }

        let (up_ok, up_out) =
            run_docker_output(&["compose", "up", "-d", "--remove-orphans"], Some(&dir))?;
        if !up_out.is_empty() {
            logs.push(up_out);
        }
        if !up_ok {
            return Err(format!(
                "Échec du démarrage du conteneur FreeLLMAPI :\n{}",
                logs.join("\n")
            ));
        }

        // Attend jusqu'à 20 secondes que FreeLLMAPI réponde sur /api/ping.
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if ping_freellmapi_http(target_port) {
                break;
            }
            std::thread::sleep(Duration::from_millis(600));
        }

        let status = collect_status_sync(&dir);
        Ok((status, logs.join("\n")))
    })
    .await
    .map_err(|e| format!("échec tâche installation Docker : {e}"))??;

    let updated_config = if configure_app {
        let mut cfg = state.current_config();
        cfg.llm.primary_local.base_url = status.api_base_url.clone();
        cfg.llm.primary_local.enabled = true;
        Some(state.update_config(cfg)?)
    } else {
        None
    };

    Ok(DockerActionReport {
        status,
        output,
        updated_config,
    })
}

#[tauri::command]
pub async fn docker_freellmapi_control(
    state: State<'_, AppState>,
    action: String,
    remove_volume: Option<bool>,
) -> Result<DockerActionReport, String> {
    let dir = state.freellmapi_dir();
    let drop_volume = remove_volume.unwrap_or(false);

    let (status, output) = tauri::async_runtime::spawn_blocking(move || -> Result<(DockerFreeLlmStatus, String), String> {
        let initial = collect_status_sync(&dir);
        if !initial.docker_running {
            return Err("Docker Desktop n'est pas démarré.".to_string());
        }
        if !dir.join("docker-compose.yml").is_file() {
            return Err("Aucun fichier docker-compose.yml FreeLLMAPI trouvé. Lance d'abord l'installation.".to_string());
        }

        let mut logs = Vec::new();
        let ok = match action.as_str() {
            "start" => {
                let (ok, out) = run_docker_output(&["compose", "up", "-d"], Some(&dir))?;
                if !out.is_empty() {
                    logs.push(out);
                }
                ok
            }
            "stop" => {
                let (ok, out) = run_docker_output(&["compose", "stop"], Some(&dir))?;
                if !out.is_empty() {
                    logs.push(out);
                }
                ok
            }
            "restart" => {
                let (ok, out) = run_docker_output(&["compose", "restart"], Some(&dir))?;
                if !out.is_empty() {
                    logs.push(out);
                }
                ok
            }
            "update" => {
                let (p_ok, p_out) = run_docker_output(&["compose", "pull"], Some(&dir))?;
                if !p_out.is_empty() {
                    logs.push(p_out);
                }
                if !p_ok {
                    return Err(format!("Échec `docker compose pull` :\n{}", logs.join("\n")));
                }
                let (u_ok, u_out) =
                    run_docker_output(&["compose", "up", "-d", "--remove-orphans"], Some(&dir))?;
                if !u_out.is_empty() {
                    logs.push(u_out);
                }
                u_ok
            }
            "remove" => {
                let args: &[&str] = if drop_volume {
                    &["compose", "down", "-v"]
                } else {
                    &["compose", "down"]
                };
                let (ok, out) = run_docker_output(args, Some(&dir))?;
                if !out.is_empty() {
                    logs.push(out);
                }
                ok
            }
            other => {
                return Err(format!("action Docker inconnue : {other}"));
            }
        };

        if !ok {
            return Err(format!(
                "La commande Docker `{action}` a échoué :\n{}",
                logs.join("\n")
            ));
        }

        if matches!(action.as_str(), "start" | "restart" | "update") {
            let env_vals = read_env_values(&dir);
            let deadline = Instant::now() + Duration::from_secs(12);
            while Instant::now() < deadline {
                if ping_freellmapi_http(env_vals.port) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        }

        let status = collect_status_sync(&dir);
        Ok((status, logs.join("\n")))
    })
    .await
    .map_err(|e| format!("échec tâche contrôle Docker : {e}"))??;

    Ok(DockerActionReport {
        status,
        output,
        updated_config: None,
    })
}

#[tauri::command]
pub async fn docker_freellmapi_logs(
    state: State<'_, AppState>,
    tail: Option<u32>,
) -> Result<String, String> {
    let dir = state.freellmapi_dir();
    let count = tail.unwrap_or(80).clamp(10, 400).to_string();
    tauri::async_runtime::spawn_blocking(move || {
        if !dir.join("docker-compose.yml").is_file() {
            return Err("FreeLLMAPI n'est pas encore installé dans Docker.".to_string());
        }
        let (_, out) = run_docker_output(
            &["compose", "logs", "--no-color", "--tail", &count],
            Some(&dir),
        )?;
        Ok(out)
    })
    .await
    .map_err(|e| format!("échec lecture logs Docker : {e}"))?
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let clean = validate_external_http_url(&url)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        Command::new("cmd")
            .args(["/C", "start", "", clean])
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| format!("impossible d'ouvrir le navigateur Windows : {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(clean)
            .spawn()
            .map_err(|e| format!("impossible d'ouvrir le navigateur macOS : {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "android")]
    {
        let _ = clean;
        Err("Ouverture directe de lien externe non prise en charge ici sur Android.".to_string())
    }

    #[cfg(all(unix, not(target_os = "macos"), not(target_os = "android")))]
    {
        Command::new("xdg-open")
            .arg(clean)
            .spawn()
            .map_err(|e| format!("impossible d'ouvrir le navigateur : {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_preserves_existing_encryption_key() {
        let tmp = std::env::temp_dir().join(format!("v2n-docker-test-{}", Uuid::new_v4()));
        let first = ensure_compose_files(&tmp, 3001, false).expect("first write");
        assert!(first.encryption_key.as_ref().is_some_and(|k| k.len() == 64));
        assert_eq!(first.port, 3001);
        assert_eq!(first.host_bind, "127.0.0.1");

        let second = ensure_compose_files(&tmp, 3005, true).expect("second write");
        assert_eq!(second.encryption_key, first.encryption_key);
        assert_eq!(second.port, 3005);
        assert_eq!(second.host_bind, "0.0.0.0");
        assert!(tmp.join("docker-compose.yml").is_file());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn external_url_rejects_non_http_schemes() {
        assert!(validate_external_http_url("http://127.0.0.1:3001").is_ok());
        assert!(
            validate_external_http_url("https://www.docker.com/products/docker-desktop/").is_ok()
        );
        assert!(validate_external_http_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_http_url("http://127.0.0.1:3001 & calc").is_err());
    }
}
