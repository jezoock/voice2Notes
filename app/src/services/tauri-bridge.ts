import { invoke } from '@tauri-apps/api/core';

export type RouterAvailability =
  | 'primary_local_ready'
  | 'backup_server_active'
  | 'offline_or_exhausted';

export interface AppStatus {
  version: string;
  platform: string;
  llm_status: RouterAvailability;
  sync_mode: string;
  inbox_count: number;
}

export interface VoiceParsePreview {
  kind: 'command' | 'dictation_text';
  command?: { type: string; value?: string };
  raw?: string;
  text?: string;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getAppStatus(): Promise<AppStatus> {
  if (isTauriRuntime()) {
    return invoke<AppStatus>('get_app_status');
  }
  return {
    version: '0.1.0-preview',
    platform: 'web-preview',
    llm_status: 'primary_local_ready',
    sync_mode: 'git_remote',
    inbox_count: 0,
  };
}

export async function previewVoiceUtterance(
  utterance: string,
  wakeWord: string,
): Promise<VoiceParsePreview> {
  if (isTauriRuntime()) {
    return invoke<VoiceParsePreview>('parse_voice_utterance_preview', {
      utterance,
      wakeWord,
    });
  }

  const trimmed = utterance.trim();
  const lower = trimmed.toLowerCase();
  const wake = wakeWord.trim().toLowerCase();
  if (wake && lower.startsWith(wake)) {
    const rest = trimmed.slice(wakeWord.length).replace(/^[,:;\-\s]+/, '');
    if (/^(termine|stop|fin)/i.test(rest)) {
      return { kind: 'command', command: { type: 'stop_and_process' }, raw: trimmed };
    }
    const themeMatch = rest.match(/^(?:organise|classe|range)\s+dans\s+(.+)$/i);
    if (themeMatch) {
      return {
        kind: 'command',
        command: { type: 'set_theme', value: themeMatch[1].trim() },
        raw: trimmed,
      };
    }
  }
  return { kind: 'dictation_text', text: trimmed };
}
