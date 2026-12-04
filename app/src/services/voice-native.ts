import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { isTauriRuntime } from './tauri-bridge';

export interface NativeRecorderStatus {
  listening: boolean;
  audioFilePath: string | null;
  permissionGranted: boolean;
  platformSupported: boolean;
}

export interface NativeStopResponse {
  audioFilePath: string | null;
  durationMs: number;
}

export interface NativeUtteranceEvent {
  text: string;
  isFinal: boolean;
}

export interface NativeStateEvent {
  listening: boolean;
  audioFilePath: string | null;
}

export interface NativeAudioLevelEvent {
  level: number;
}

export type AndroidShortcutTarget = 'assistant' | 'app_details';

export async function getNativeRecorderStatus(): Promise<NativeRecorderStatus> {
  if (!isTauriRuntime()) {
    return {
      listening: false,
      audioFilePath: null,
      permissionGranted: false,
      platformSupported: false,
    };
  }
  return invoke<NativeRecorderStatus>('plugin:voice|get_recorder_status');
}

export async function startNativeListening(
  language: string,
  wakeWord: string,
  recordAudioBackup = true,
  enableLiveStt = false,
): Promise<NativeRecorderStatus> {
  if (!isTauriRuntime()) {
    return {
      listening: false,
      audioFilePath: null,
      permissionGranted: false,
      platformSupported: false,
    };
  }
  return invoke<NativeRecorderStatus>('plugin:voice|start_listening', {
    payload: { language, wakeWord, recordAudioBackup, enableLiveStt },
  });
}

export async function stopNativeListening(): Promise<NativeStopResponse> {
  if (!isTauriRuntime()) {
    return { audioFilePath: null, durationMs: 0 };
  }
  return invoke<NativeStopResponse>('plugin:voice|stop_listening');
}

export async function triggerNativeHaptic(cue: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('plugin:voice|trigger_haptic', { payload: { cue } });
  } catch {
    // Silencieux sur desktop ou appareil sans vibreur
  }
}

export async function openAndroidShortcutSettings(target: AndroidShortcutTarget): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const res = await invoke<{ ok: boolean }>('plugin:voice|open_shortcut_settings', {
    payload: { target },
  });
  return res.ok;
}

export async function installNativeApk(apkPath: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const res = await invoke<{ ok: boolean }>('plugin:voice|install_apk', {
    payload: { apkPath },
  });
  return res.ok;
}

export async function subscribeNativeVoiceEvents(handlers: {
  onUtterance: (event: NativeUtteranceEvent) => void;
  onStateChanged: (event: NativeStateEvent) => void;
  onAudioLevel?: (event: NativeAudioLevelEvent) => void;
}): Promise<PluginListener[]> {
  if (!isTauriRuntime()) return [];
  try {
    const l1 = await addPluginListener<NativeUtteranceEvent>(
      'voice',
      'utterance',
      handlers.onUtterance,
    );
    const l2 = await addPluginListener<NativeStateEvent>(
      'voice',
      'recordingStateChanged',
      handlers.onStateChanged,
    );
    const list: PluginListener[] = [l1, l2];
    if (handlers.onAudioLevel) {
      const l3 = await addPluginListener<NativeAudioLevelEvent>(
        'voice',
        'audioLevel',
        handlers.onAudioLevel,
      );
      list.push(l3);
    }
    return list;
  } catch (err) {
    console.warn('Écouteurs plugin voice natif indisponibles sur cette plateforme :', err);
    return [];
  }
}

export async function speakText(text: string, language = 'fr'): Promise<void> {
  const clean = text.trim();
  if (!clean) return;

  if (isTauriRuntime()) {
    try {
      const res = await invoke<{ ok: boolean }>('plugin:voice|speak_text', {
        payload: { text: clean, language },
      });
      if (res.ok) return;
    } catch {
      // Fallback Web SpeechSynthesis (Desktop WebView)
    }
  }

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = language.toLowerCase().startsWith('en') ? 'en-US' : 'fr-FR';
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  }
}
