//! Vérification et installation de mises à jour in-app (Windows & Android) depuis GitHub Releases.
//!
//! - Vérifie `GET https://api.github.com/repos/jezoock/voice2Notes/releases/latest`.
//! - Vérifie l'empreinte SHA-256 via `SHA256SUMS.txt` lorsque présent dans la release.
//! - Windows : télécharge l'installeur NSIS (`setup.exe`) ou `.msi`, lance la mise à jour
//!   silencieuse en place (sans perte de données) puis redémarre l'application.
//! - Android : télécharge l'APK dans le cache privé de l'application ; le plugin natif
//!   `tauri-plugin-voice` (`installApk`) déclenche ensuite l'installeur système Android via
//!   `FileProvider` (mise à jour en place sans désinstallation).

use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::Manager;

const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/jezoock/voice2Notes/releases/latest";

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
    pub release_notes: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InstallUpdateResult {
    /// `"windows_installer_launched"`, `"android_install_apk"`, ou `"downloaded"`.
    pub action: String,
    pub file_path: Option<String>,
    pub message: String,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw.trim().trim_start_matches('v').trim_start_matches('V');
    let main = cleaned.split('-').next().unwrap_or(cleaned);
    let mut parts = main.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn is_newer(latest: &str, current: &str) -> bool {
    match (parse_semver(latest), parse_semver(current)) {
        (Some(l), Some(c)) => l > c,
        _ => latest.trim() != current.trim(),
    }
}

fn pick_windows_asset(
    assets: &[GithubAsset],
    installed_in_program_files: bool,
) -> Option<&GithubAsset> {
    let find_nsis = || {
        assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.ends_with(".exe") && n.contains("setup")
            })
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with(".exe"))
            })
    };
    let find_msi = || {
        assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with(".msi"))
    };

    if installed_in_program_files {
        find_msi().or_else(find_nsis)
    } else {
        find_nsis().or_else(find_msi)
    }
}

fn pick_platform_asset(assets: &[GithubAsset]) -> Option<&GithubAsset> {
    match std::env::consts::OS {
        "windows" => {
            let in_program_files = std::env::current_exe()
                .ok()
                .map(|p| {
                    let lower = p.to_string_lossy().to_ascii_lowercase();
                    lower.contains("\\program files\\") || lower.contains("\\program files (x86)\\")
                })
                .unwrap_or(false);
            pick_windows_asset(assets, in_program_files)
        }
        "android" => assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with(".apk")),
        "linux" => assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with(".appimage"))
            .or_else(|| {
                assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with(".deb"))
            }),
        "macos" => assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with(".dmg")),
        _ => None,
    }
}

fn extract_sha256_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    let target = asset_name.trim().to_ascii_lowercase();
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(name_raw) = parts.next() else {
            continue;
        };
        let fname = name_raw
            .trim_start_matches('*')
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(name_raw)
            .to_ascii_lowercase();
        if fname == target && hash.len() == 64 {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn build_http_client(timeout_secs: u64) -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("voice2Notes/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("client HTTP indisponible : {e}"))
}

pub async fn check_for_update() -> Result<UpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let client = build_http_client(15)?;
    let resp = client
        .get(RELEASES_LATEST_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("impossible de contacter GitHub Releases : {e}"))?;

    if resp.status().as_u16() == 404 {
        return Ok(UpdateInfo {
            current_version: current.clone(),
            latest_version: current,
            update_available: false,
            release_url: "https://github.com/jezoock/voice2Notes/releases".to_string(),
            release_notes: "Aucune release publiée pour le moment.".to_string(),
            asset_name: None,
            asset_url: None,
            asset_size: None,
            sha256: None,
        });
    }

    if !resp.status().is_success() {
        return Err(format!(
            "GitHub Releases a répondu HTTP {}",
            resp.status().as_u16()
        ));
    }

    let raw = resp
        .text()
        .await
        .map_err(|e| format!("lecture réponse GitHub impossible : {e}"))?;
    let release: GithubRelease =
        serde_json::from_str(&raw).map_err(|e| format!("réponse release invalide : {e}"))?;

    let latest = release
        .tag_name
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V')
        .to_string();
    let update_available = is_newer(&latest, &current);
    let picked = pick_platform_asset(&release.assets);

    let mut sha256 = None;
    if let Some(asset) = picked {
        if let Some(sums_asset) = release
            .assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
        {
            if let Ok(sums_resp) = client.get(&sums_asset.browser_download_url).send().await {
                if sums_resp.status().is_success() {
                    if let Ok(sums_body) = sums_resp.text().await {
                        sha256 = extract_sha256_for_asset(&sums_body, &asset.name);
                    }
                }
            }
        }
    }

    Ok(UpdateInfo {
        current_version: current,
        latest_version: latest,
        update_available,
        release_url: release.html_url,
        release_notes: release.body.unwrap_or_default(),
        asset_name: picked.map(|a| a.name.clone()),
        asset_url: picked.map(|a| a.browser_download_url.clone()),
        asset_size: picked.map(|a| a.size),
        sha256,
    })
}

fn sanitize_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("voice2notes-update");
    let clean: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        "voice2notes-update.bin".to_string()
    } else {
        clean
    }
}

pub async fn download_and_install_update(
    app: &tauri::AppHandle,
    asset_url: String,
    asset_name: String,
    expected_sha256: Option<String>,
) -> Result<InstallUpdateResult, String> {
    if !asset_url.starts_with("https://github.com/jezoock/voice2Notes/")
        && !asset_url.starts_with("https://objects.githubusercontent.com/")
    {
        return Err("URL de mise à jour refusée (origine non autorisée)".to_string());
    }

    let client = build_http_client(300)?;
    let resp = client
        .get(&asset_url)
        .send()
        .await
        .map_err(|e| format!("téléchargement impossible : {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "échec du téléchargement (HTTP {})",
            resp.status().as_u16()
        ));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("lecture du fichier de mise à jour impossible : {e}"))?;
    if bytes.is_empty() {
        return Err("fichier de mise à jour vide".to_string());
    }

    if let Some(expected) = expected_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let actual = voice2notes_sync_engine::sha256_hex(&bytes);
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "intégrité SHA-256 invalide (attendu {expected}, reçu {actual})"
            ));
        }
    }

    let updates_dir: PathBuf = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("dossier cache indisponible : {e}"))?
        .join("updates");
    fs::create_dir_all(&updates_dir)
        .map_err(|e| format!("création dossier updates impossible : {e}"))?;

    let safe_name = sanitize_filename(&asset_name);
    let target_path = updates_dir.join(&safe_name);
    fs::write(&target_path, &bytes)
        .map_err(|e| format!("écriture mise à jour impossible : {e}"))?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

        let lower = safe_name.to_ascii_lowercase();
        let is_msi = if lower.ends_with(".exe") {
            false
        } else if lower.ends_with(".msi") {
            true
        } else {
            return Err(format!("format d'installeur Windows inconnu : {safe_name}"));
        };

        let installer_str = strip_win_verbatim_prefix(&target_path.to_string_lossy());
        let current_exe_str = std::env::current_exe()
            .ok()
            .map(|p| strip_win_verbatim_prefix(&p.to_string_lossy()))
            .unwrap_or_default();
        let log_path = updates_dir.join("update.log");
        let log_str = strip_win_verbatim_prefix(&log_path.to_string_lossy());
        let script_path = updates_dir.join("run-update.ps1");

        let ps_script = build_windows_update_script(
            std::process::id(),
            &installer_str,
            &current_exe_str,
            &log_str,
            is_msi,
        );
        // BOM UTF-8 obligatoire pour que Windows PowerShell 5.1 décode correctement les chemins accentués.
        let mut script_bytes = Vec::with_capacity(3 + ps_script.len());
        script_bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        script_bytes.extend_from_slice(ps_script.as_bytes());
        fs::write(&script_path, script_bytes)
            .map_err(|e| format!("écriture du script de mise à jour impossible : {e}"))?;

        let ps_exe = std::env::var_os("SystemRoot")
            .map(|root| {
                PathBuf::from(root)
                    .join("System32")
                    .join("WindowsPowerShell")
                    .join("v1.0")
                    .join("powershell.exe")
            })
            .filter(|p| p.exists())
            .unwrap_or_else(|| PathBuf::from("powershell.exe"));

        Command::new(&ps_exe)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(&script_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
            .spawn()
            .map_err(|e| format!("lancement de la mise à jour Windows impossible : {e}"))?;

        let handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            handle.exit(0);
        });

        Ok(InstallUpdateResult {
            action: "windows_installer_launched".to_string(),
            file_path: Some(installer_str),
            message: "Mise à jour téléchargée. L'application va se fermer, s'installer en place puis redémarrer.".to_string(),
        })
    }

    #[cfg(target_os = "android")]
    {
        Ok(InstallUpdateResult {
            action: "android_install_apk".to_string(),
            file_path: Some(target_path.to_string_lossy().to_string()),
            message: "APK téléchargé. Ouverture de l'installeur Android…".to_string(),
        })
    }

    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        Ok(InstallUpdateResult {
            action: "downloaded".to_string(),
            file_path: Some(target_path.to_string_lossy().to_string()),
            message: format!("Mise à jour téléchargée dans {}", target_path.display()),
        })
    }
}

#[cfg(any(target_os = "windows", test))]
fn strip_win_verbatim_prefix(path: &str) -> String {
    path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
}

#[cfg(any(target_os = "windows", test))]
fn escape_ps_single_quoted(value: &str) -> String {
    value.replace('\'', "''")
}

#[cfg(any(target_os = "windows", test))]
fn build_windows_update_script(
    parent_pid: u32,
    installer_path: &str,
    current_exe_path: &str,
    log_path: &str,
    is_msi: bool,
) -> String {
    let installer_ps = escape_ps_single_quoted(installer_path);
    let current_exe_ps = escape_ps_single_quoted(current_exe_path);
    let log_ps = escape_ps_single_quoted(log_path);
    let is_msi_ps = if is_msi { "$true" } else { "$false" };

    format!(
        r#"$ErrorActionPreference = 'Continue'
$parentPid = {parent_pid}
$installer = '{installer_ps}'
$currentExe = '{current_exe_ps}'
$logFile = '{log_ps}'
$isMsi = {is_msi_ps}

function Write-UpdateLog([string]$msg) {{
  try {{
    $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    Add-Content -LiteralPath $logFile -Value "[$ts] $msg" -Encoding UTF8
  }} catch {{}}
}}

function Get-SafeHash([string]$path) {{
  if ([string]::IsNullOrWhiteSpace($path)) {{ return $null }}
  if (-not (Test-Path -LiteralPath $path)) {{ return $null }}
  try {{
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  }} catch {{
    return $null
  }}
}}

Write-UpdateLog "=== Démarrage mise à jour voice2Notes ==="
Write-UpdateLog "PID parent=$parentPid | isMsi=$isMsi | installer=$installer | currentExe=$currentExe"

try {{
  $procParent = Get-Process -Id $parentPid -ErrorAction SilentlyContinue
  if ($procParent) {{
    Write-UpdateLog "Attente de la fermeture de voice2Notes (PID $parentPid)..."
    $procParent.WaitForExit(15000) | Out-Null
    if (-not $procParent.HasExited) {{
      Write-UpdateLog "Processus encore actif après 15s, arrêt forcé..."
      Stop-Process -Id $parentPid -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 1000
    }}
  }}
}} catch {{
  Write-UpdateLog "Note attente PID : $_"
}}

Start-Sleep -Milliseconds 1000

$beforeHash = Get-SafeHash $currentExe
$exitCode = -1

try {{
  if ($isMsi) {{
    Write-UpdateLog "Exécution silencieuse MSI : msiexec.exe /i `"$installer`" /passive /norestart"
    $inst = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$installer`"", '/passive', '/norestart') -Wait -PassThru
  }} else {{
    Write-UpdateLog "Exécution silencieuse NSIS : $installer /S"
    $inst = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
  }}
  if ($inst) {{
    $exitCode = $inst.ExitCode
  }}
  Write-UpdateLog "Code de sortie installeur silencieux : $exitCode"
}} catch {{
  Write-UpdateLog "Erreur installeur silencieux : $_"
}}

Start-Sleep -Milliseconds 1200

$defaultNsisExe = Join-Path $env:LOCALAPPDATA 'voice2Notes\voice2Notes.exe'
$programFilesExe = Join-Path $env:ProgramFiles 'voice2Notes\voice2Notes.exe'
$candidates = @($currentExe, $defaultNsisExe, $programFilesExe) | Where-Object {{ -not [string]::IsNullOrWhiteSpace($_) }} | Select-Object -Unique

$updatedExe = $null
foreach ($cand in $candidates) {{
  $h = Get-SafeHash $cand
  if ($h -and ($null -eq $beforeHash -or $h -ne $beforeHash)) {{
    $updatedExe = $cand
    break
  }}
}}

if ($exitCode -ne 0 -or ($null -ne $beforeHash -and $null -eq $updatedExe)) {{
  Write-UpdateLog "Installation silencieuse incomplète (exitCode=$exitCode, updatedExe=$updatedExe). Ouverture interactive..."
  try {{
    if ($isMsi) {{
      $inst2 = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$installer`"") -WindowStyle Normal -Wait -PassThru
    }} else {{
      $inst2 = Start-Process -FilePath $installer -WindowStyle Normal -Wait -PassThru
    }}
    if ($inst2) {{
      Write-UpdateLog "Code de sortie installeur interactif : $($inst2.ExitCode)"
    }}
  }} catch {{
    Write-UpdateLog "Erreur installeur interactif : $_"
  }}
  Start-Sleep -Milliseconds 1000
  foreach ($cand in $candidates) {{
    $h = Get-SafeHash $cand
    if ($h -and ($null -eq $beforeHash -or $h -ne $beforeHash)) {{
      $updatedExe = $cand
      break
    }}
  }}
}}

$launchExe = $updatedExe
if (-not $launchExe) {{
  foreach ($cand in $candidates) {{
    if (Test-Path -LiteralPath $cand) {{
      $launchExe = $cand
      break
    }}
  }}
}}

if ($launchExe) {{
  Write-UpdateLog "Relance de voice2Notes : $launchExe"
  try {{
    Start-Process -FilePath $launchExe -WindowStyle Normal
  }} catch {{
    Write-UpdateLog "Erreur relance : $_"
  }}
}} else {{
  Write-UpdateLog "Aucun exécutable voice2Notes.exe trouvé à relancer."
}}

try {{
  Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
}} catch {{}}
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str) -> GithubAsset {
        GithubAsset {
            name: name.to_string(),
            browser_download_url: format!(
                "https://github.com/jezoock/voice2Notes/releases/download/v0.1.18/{name}"
            ),
            size: 1024,
        }
    }

    #[test]
    fn picks_nsis_for_user_install_and_msi_for_program_files() {
        let assets = vec![
            asset("voice2Notes_0.1.18_x64-setup.exe"),
            asset("voice2Notes_0.1.18_x64_en-US.msi"),
            asset("voice2notes-arm64-release-signed.apk"),
        ];
        assert_eq!(
            pick_windows_asset(&assets, false).map(|a| a.name.as_str()),
            Some("voice2Notes_0.1.18_x64-setup.exe")
        );
        assert_eq!(
            pick_windows_asset(&assets, true).map(|a| a.name.as_str()),
            Some("voice2Notes_0.1.18_x64_en-US.msi")
        );
    }

    #[test]
    fn builds_safe_windows_update_script_with_escaped_paths() {
        let script = build_windows_update_script(
            4242,
            r"C:\Users\O'Connor\AppData\Local\cache\updates\voice2Notes_0.1.18_x64-setup.exe",
            r"C:\Users\O'Connor\AppData\Local\voice2Notes\voice2Notes.exe",
            r"C:\Users\O'Connor\AppData\Local\cache\updates\update.log",
            false,
        );
        assert!(script.contains("$parentPid = 4242"));
        assert!(script.contains("O''Connor"));
        assert!(script.contains("WaitForExit(15000)"));
        assert!(script.contains("-ArgumentList '/S' -Wait -PassThru"));
        assert_eq!(
            strip_win_verbatim_prefix(r"\\?\C:\Users\Test\voice2Notes.exe"),
            r"C:\Users\Test\voice2Notes.exe"
        );
    }
}
