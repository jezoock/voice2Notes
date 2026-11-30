import { Component, Method, State, h } from '@stencil/core';
import type { PluginListener } from '@tauri-apps/api/core';
import {
  DesktopAudioRecorder,
  formatMicrophoneError,
  isMediaRecorderSupported,
} from '../../services/audio-recorder';
import {
  discardTempAudioCapture,
  feedDictationUtterance,
  finishAndOrganizeWithAudio,
  processCapturedRecordingWithAi,
  processInboxDrafts,
  saveTempAudioCapture,
  startDictationSession,
  storeCapturedRecording,
} from '../../services/tauri-bridge';
import {
  getNativeRecorderStatus,
  startNativeListening,
  stopNativeListening,
  subscribeNativeVoiceEvents,
  triggerNativeHaptic,
} from '../../services/voice-native';
import {
  confirmAction,
  consumePendingAudioToTranscribe,
  getStoreState,
  isAiOffline,
  notifyVaultMutated,
  openNoteInExplorer,
  refreshLlmUsage,
  refreshProposals,
  refreshStatus,
  refreshThemes,
  setActiveView,
  showToast,
  subscribeStore,
  type SharedAppState,
} from '../../state/app-store';
import type { DictationSession, EndpointSource } from '../../types';
import { formatBytes, formatDuration } from '../../utils/format';

interface CapturedDraft {
  audioFilePath: string | null;
  audioPreviewUrl: string | null;
  sourceVaultRelPath: string | null;
  mimeType: string | null;
  durationMs: number;
  sizeBytes: number;
  rawTranscript: string;
  cleanedMarkdown: string;
  title: string;
  selectedTheme: string;
  newThemeName: string;
  tags: string[];
  mode: 'choose' | 'raw' | 'ai_cleaned';
  keepAudioFile: boolean;
  processingAi: boolean;
  saving: boolean;
  aiModelUsed: string | null;
  aiEndpointUsed: EndpointSource | null;
  error: string | null;
}

function defaultCaptureTitle(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `Note vocale ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}h${pad(now.getMinutes())}`;
}

@Component({
  tag: 'v2n-dictaphone',
  shadow: false,
})
export class V2nDictaphone {
  @State() shared: SharedAppState = getStoreState();
  @State() session: DictationSession | null = null;
  @State() isRecording = false;
  @State() analyzing = false;
  @State() lastError: string | null = null;
  @State() captured: CapturedDraft | null = null;
  @State() utteranceInput = '';

  private recorder = new DesktopAudioRecorder();
  private usingNativeRecorder = false;
  private nativeListeners: PluginListener[] = [];
  private recordingStartedAt = 0;
  private timerId: number | null = null;
  private stopping = false;
  private timerEl?: HTMLElement;
  private meterFillEl?: HTMLElement;
  private unsubscribe?: () => void;

  private onToggleEvent = () => {
    void this.handleToggleRecord();
  };
  private onUtteranceEvent = (ev: Event) => {
    const text = (ev as CustomEvent<string>).detail;
    if (text) void this.handleFeedUtterance(text);
  };

  connectedCallback(): void {
    this.unsubscribe = subscribeStore((s) => {
      this.shared = { ...s };
      const pendingAudio = consumePendingAudioToTranscribe();
      if (pendingAudio) {
        void this.loadVaultAudioIntoWizard(pendingAudio);
      }
    });
    window.addEventListener('v2n:toggle-record', this.onToggleEvent);
    window.addEventListener('v2n:utterance', this.onUtteranceEvent);
    void this.setupNativeVoiceIntegration();
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
    this.stopTimer();
    this.recorder.cancel();
    this.revokePreview(this.captured);
    for (const listener of this.nativeListeners) {
      void listener.unregister();
    }
    this.nativeListeners = [];
    window.removeEventListener('v2n:toggle-record', this.onToggleEvent);
    window.removeEventListener('v2n:utterance', this.onUtteranceEvent);
  }

  private async setupNativeVoiceIntegration(): Promise<void> {
    try {
      const status = await getNativeRecorderStatus();
      if (!status.platformSupported) return;

      if (status.listening && !this.isRecording) {
        this.usingNativeRecorder = true;
        this.isRecording = true;
        this.startTimer();
      }

      this.nativeListeners = await subscribeNativeVoiceEvents({
        onUtterance: (ev) => {
          if (ev.isFinal && ev.text.trim()) {
            void this.handleFeedUtterance(ev.text);
          }
        },
        onStateChanged: (ev) => {
          if (ev.listening && !this.isRecording) {
            this.usingNativeRecorder = true;
            this.isRecording = true;
            this.startTimer();
          } else if (!ev.listening && this.isRecording && this.usingNativeRecorder && !this.stopping) {
            this.usingNativeRecorder = false;
            this.isRecording = false;
            this.stopTimer();
            const elapsed = Math.max(0, Date.now() - this.recordingStartedAt);
            void this.openWizard({
              audioFilePath: ev.audioFilePath,
              audioPreviewUrl: null,
              mimeType: ev.audioFilePath ? 'audio/mp4' : null,
              durationMs: elapsed,
              sizeBytes: 0,
            });
          }
        },
      });
    } catch {
      // Plateforme sans plugin natif Android
    }
  }

  private revokePreview(draft: CapturedDraft | null): void {
    if (draft?.audioPreviewUrl) {
      try {
        URL.revokeObjectURL(draft.audioPreviewUrl);
      } catch {
        // Ignore
      }
    }
  }

  private startTimer(): void {
    this.stopTimer();
    this.recordingStartedAt = Date.now();
    this.timerId = window.setInterval(() => {
      if (!this.isRecording) {
        this.stopTimer();
        return;
      }
      if (this.timerEl) {
        this.timerEl.textContent = formatDuration(
          Math.floor((Date.now() - this.recordingStartedAt) / 1000),
        );
      }
    }, 500);
  }

  private stopTimer(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private updateMeter(level01: number): void {
    if (!this.meterFillEl) return;
    const pct = Math.max(6, Math.min(100, Math.round(level01 * 100)));
    this.meterFillEl.style.width = `${pct}%`;
  }

  private async loadVaultAudioIntoWizard(audio: {
    relativePath: string;
    absolutePath: string;
    mimeType: string;
    sizeBytes: number;
    previewUrl: string | null;
  }): Promise<void> {
    const themes = await refreshThemes();
    const baseName =
      audio.relativePath
        .split('/')
        .pop()
        ?.replace(/\.[^.]+$/, '') ?? 'Note vocale';
    this.revokePreview(this.captured);
    this.captured = {
      audioFilePath: audio.absolutePath,
      audioPreviewUrl: audio.previewUrl,
      sourceVaultRelPath: audio.relativePath,
      mimeType: audio.mimeType,
      durationMs: 0,
      sizeBytes: audio.sizeBytes,
      rawTranscript: '',
      cleanedMarkdown: '',
      title: baseName,
      selectedTheme: themes[0] ?? '__new__',
      newThemeName: '',
      tags: [],
      mode: 'ai_cleaned',
      keepAudioFile: true,
      processingAi: false,
      saving: false,
      aiModelUsed: null,
      aiEndpointUsed: null,
      error: null,
    };
    void this.handleCleanWithAi();
  }

  private async openWizard(opts: {
    audioFilePath: string | null;
    audioPreviewUrl: string | null;
    mimeType: string | null;
    durationMs: number;
    sizeBytes: number;
  }): Promise<void> {
    const themes = await refreshThemes();
    const rawTranscript = (this.session?.segments ?? [])
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join('\n');

    if (!opts.audioFilePath && !rawTranscript) {
      this.session = null;
      showToast('Enregistrement arrêté (aucune donnée capturée)', 'warning');
      return;
    }

    const dictatedTheme = this.session?.current_theme?.trim() ?? '';
    let selectedTheme = themes[0] ?? '__new__';
    let newThemeName = '';
    if (dictatedTheme) {
      const matched = themes.find((t) => t.toLowerCase() === dictatedTheme.toLowerCase());
      if (matched) selectedTheme = matched;
      else {
        selectedTheme = '__new__';
        newThemeName = dictatedTheme;
      }
    }

    this.revokePreview(this.captured);
    this.captured = {
      audioFilePath: opts.audioFilePath,
      audioPreviewUrl: opts.audioPreviewUrl,
      sourceVaultRelPath: null,
      mimeType: opts.mimeType,
      durationMs: opts.durationMs,
      sizeBytes: opts.sizeBytes,
      rawTranscript,
      cleanedMarkdown: rawTranscript,
      title: defaultCaptureTitle(),
      selectedTheme,
      newThemeName,
      tags: [],
      mode: 'choose',
      keepAudioFile: Boolean(opts.audioFilePath),
      processingAi: false,
      saving: false,
      aiModelUsed: null,
      aiEndpointUsed: null,
      error: null,
    };
    showToast('Enregistrement terminé — choisis comment le traiter', 'success');
  }

  private async handleToggleRecord(): Promise<void> {
    if (this.isRecording) {
      if (this.stopping) return;
      this.stopping = true;
      this.isRecording = false;
      this.stopTimer();

      try {
        let audioFilePath: string | null = null;
        let audioPreviewUrl: string | null = null;
        let mimeType: string | null = null;
        let durationMs = Math.max(0, Date.now() - this.recordingStartedAt);
        let sizeBytes = 0;

        if (this.usingNativeRecorder) {
          this.usingNativeRecorder = false;
          try {
            const stopped = await stopNativeListening();
            audioFilePath = stopped.audioFilePath;
            mimeType = stopped.audioFilePath ? 'audio/mp4' : null;
            if (stopped.durationMs > 0) durationMs = stopped.durationMs;
          } catch (err) {
            this.lastError = `Arrêt micro Android : ${String(err)}`;
          }
        } else if (this.recorder.isRecording) {
          const recorded = await this.recorder.stop();
          if (recorded) {
            audioPreviewUrl = recorded.previewUrl;
            mimeType = recorded.mimeType;
            durationMs = recorded.durationMs;
            sizeBytes = recorded.sizeBytes;
            try {
              const saved = await saveTempAudioCapture(recorded.base64, recorded.mimeType);
              audioFilePath = saved.audio_file_path;
              sizeBytes = saved.size_bytes;
            } catch (err) {
              this.lastError = `Sauvegarde audio temporaire : ${String(err)}`;
            }
          }
        }

        await this.openWizard({ audioFilePath, audioPreviewUrl, mimeType, durationMs, sizeBytes });
      } finally {
        this.stopping = false;
      }
      return;
    }

    this.lastError = null;
    this.revokePreview(this.captured);
    this.captured = null;

    try {
      this.session = await startDictationSession();
    } catch (err) {
      this.lastError = `Impossible d'ouvrir la session : ${String(err)}`;
      return;
    }

    if (this.shared.nativeVoiceSupported) {
      try {
        const lang = this.shared.config?.voice.language || 'fr';
        const wakeWord = this.shared.config?.voice.wake_word || 'Application';
        // enableLiveStt = false : enregistrement AAC-M4A continu et silencieux (zéro bip toutes les 3s).
        await startNativeListening(lang, wakeWord, true, false);
        this.usingNativeRecorder = true;
        this.isRecording = true;
        this.startTimer();
        showToast('Enregistrement Android démarré (silencieux)');
        return;
      } catch (err) {
        this.lastError = `Micro Android indisponible : ${String(err)}`;
        this.session = null;
        return;
      }
    }

    if (isMediaRecorderSupported()) {
      try {
        await this.recorder.start({ onLevel: (lvl) => this.updateMeter(lvl) });
        this.usingNativeRecorder = false;
        this.isRecording = true;
        this.startTimer();
        showToast('Enregistrement micro démarré');
        return;
      } catch (err) {
        this.lastError = formatMicrophoneError(err);
        this.session = null;
        return;
      }
    }

    this.lastError =
      'Capture microphone indisponible dans cet environnement. Tu peux saisir une note texte ci-dessous.';
    this.session = null;
  }

  private async handleCleanWithAi(): Promise<void> {
    if (!this.captured) return;
    this.captured = { ...this.captured, mode: 'ai_cleaned', processingAi: true, error: null };

    try {
      const res = await processCapturedRecordingWithAi(
        this.captured.audioFilePath,
        this.captured.mimeType,
        this.captured.rawTranscript || null,
      );
      const themes = await refreshThemes();
      let selectedTheme = this.captured.selectedTheme;
      let newThemeName = this.captured.newThemeName;
      if (res.suggested_theme) {
        const matched = themes.find(
          (t) => t.toLowerCase() === res.suggested_theme!.toLowerCase(),
        );
        if (matched) {
          selectedTheme = matched;
          newThemeName = '';
        } else {
          selectedTheme = '__new__';
          newThemeName = res.suggested_theme;
        }
      }
      this.captured = {
        ...this.captured,
        rawTranscript: res.raw_transcript,
        cleanedMarkdown: res.cleaned_markdown,
        title: res.suggested_title || this.captured.title,
        tags: res.suggested_tags,
        selectedTheme,
        newThemeName,
        aiModelUsed: res.model_used,
        aiEndpointUsed: res.endpoint_used,
        processingAi: false,
      };
      await refreshLlmUsage();
      showToast(`Note nettoyée via ${res.model_used}`, 'success');
    } catch (err) {
      this.captured = { ...this.captured, processingAi: false, error: String(err) };
      await refreshLlmUsage();
    }
  }

  private async handleAutoOrganize(): Promise<void> {
    const audioFilePath = this.captured?.audioFilePath ?? null;
    if (!this.session && audioFilePath) {
      this.session = await startDictationSession();
    }
    this.analyzing = true;
    this.lastError = null;
    try {
      const res = await finishAndOrganizeWithAudio(audioFilePath, Boolean(audioFilePath));
      this.revokePreview(this.captured);
      this.captured = null;
      this.session = null;
      await refreshLlmUsage();
      if (res.outcome.outcome === 'proposal_ready') {
        await refreshProposals();
        setActiveView('proposals');
        showToast('Proposition de classement prête à valider', 'success');
      } else {
        await refreshStatus();
        showToast(`Hors-ligne : brouillon sauvegardé dans ${res.outcome.relative_path}`, 'warning');
      }
    } catch (err) {
      this.lastError = String(err);
      await refreshLlmUsage();
    } finally {
      this.analyzing = false;
    }
  }

  private async handleStoreCaptured(ev?: Event): Promise<void> {
    ev?.preventDefault();
    const cap = this.captured;
    if (!cap) return;
    const isNew = cap.selectedTheme === '__new__' || this.shared.existingThemes.length === 0;
    const chosenTheme = isNew ? cap.newThemeName.trim() : cap.selectedTheme.trim();
    if (!chosenTheme) {
      this.captured = {
        ...cap,
        error: 'Choisis un thème existant ou saisis le nom d’un nouveau thème.',
      };
      return;
    }

    this.captured = { ...cap, saving: true, error: null };
    try {
      const report = await storeCapturedRecording({
        theme: chosenTheme,
        title: cap.title.trim() || 'Note vocale',
        markdown_body: cap.cleanedMarkdown,
        tags: cap.tags,
        audio_file_path: cap.audioFilePath,
        keep_audio_file: cap.keepAudioFile,
      });
      this.revokePreview(cap);
      this.captured = null;
      this.session = null;
      await refreshThemes();
      notifyVaultMutated();
      openNoteInExplorer(report.note_path);
      showToast(
        report.created_theme
          ? `Thème « ${report.theme} » créé et note enregistrée`
          : `Note enregistrée dans « ${report.theme} »`,
        'success',
      );
    } catch (err) {
      this.captured = { ...cap, saving: false, error: String(err) };
    }
  }

  private async handleDiscardCaptured(): Promise<void> {
    const cap = this.captured;
    if (!cap) return;
    const isExisting = Boolean(cap.sourceVaultRelPath);
    if (!isExisting) {
      const ok = await confirmAction({
        title: 'Supprimer cet enregistrement ?',
        message: 'La capture audio non enregistrée sera définitivement effacée.',
        confirmLabel: 'Supprimer',
        danger: true,
      });
      if (!ok) return;
      try {
        await discardTempAudioCapture(cap.audioFilePath);
      } catch {
        // Ignore
      }
    }
    this.revokePreview(cap);
    this.captured = null;
    this.session = null;
    showToast(isExisting ? 'Assistant fermé' : 'Enregistrement supprimé');
  }

  private async handleFeedUtterance(text: string): Promise<void> {
    this.lastError = null;
    const step = await feedDictationUtterance(text);
    this.session = step.session;
    if (step.event.event === 'command_accepted') {
      void triggerNativeHaptic(step.event.haptic);
      const cmd = step.event.command;
      if (cmd.type === 'set_theme') showToast(`Thème défini : « ${cmd.value} »`);
      else if (cmd.type === 'new_section') showToast(`Section : « ${cmd.value} »`);
      else if (cmd.type === 'cancel_last') showToast('Dernier segment annulé');
      else if (cmd.type === 'stop_and_process') {
        if (this.isRecording) await this.handleToggleRecord();
        else {
          await this.openWizard({
            audioFilePath: null,
            audioPreviewUrl: null,
            mimeType: null,
            durationMs: 0,
            sizeBytes: 0,
          });
        }
      }
    }
  }

  private async handleProcessInbox(): Promise<void> {
    this.analyzing = true;
    try {
      const bundles = await processInboxDrafts();
      await refreshProposals();
      await refreshLlmUsage();
      if (bundles.length > 0) {
        setActiveView('proposals');
        showToast(`${bundles.length} proposition(s) générée(s) depuis _inbox/`, 'success');
      } else {
        showToast('Aucune proposition générée (vérifier FreeLLMAPI)', 'warning');
      }
    } catch (err) {
      showToast(`Erreur _inbox : ${String(err)}`, 'error');
    } finally {
      this.analyzing = false;
    }
  }

  // ==========================================================================
  // Actions invocables via <ds-trigger target="#v2n-dictaphone" action="...">
  // ==========================================================================

  @Method()
  async toggleRecord(): Promise<void> {
    await this.handleToggleRecord();
  }

  @Method()
  async discardCaptured(): Promise<void> {
    await this.handleDiscardCaptured();
  }

  @Method()
  async selectRawMode(): Promise<void> {
    if (!this.captured) return;
    this.captured = { ...this.captured, mode: 'raw', error: null };
  }

  @Method()
  async cleanWithAi(): Promise<void> {
    await this.handleCleanWithAi();
  }

  @Method()
  async autoOrganize(): Promise<void> {
    await this.handleAutoOrganize();
  }

  @Method()
  async storeCaptured(): Promise<void> {
    await this.handleStoreCaptured();
  }

  @Method()
  async submitUtterance(): Promise<void> {
    const t = this.utteranceInput.trim();
    if (!t) return;
    this.utteranceInput = '';
    await this.handleFeedUtterance(t);
  }

  @Method()
  async feedUtterance(text: string): Promise<void> {
    await this.handleFeedUtterance(text);
  }

  @Method()
  async openTextWizard(): Promise<void> {
    await this.openWizard({
      audioFilePath: null,
      audioPreviewUrl: null,
      mimeType: null,
      durationMs: 0,
      sizeBytes: 0,
    });
  }

  @Method()
  async processInbox(): Promise<void> {
    await this.handleProcessInbox();
  }

  private renderWizard(cap: CapturedDraft) {
    const aiOffline = isAiOffline();
    const busy = cap.processingAi || cap.saving;
    const themes = this.shared.existingThemes;
    const isNewTheme = cap.selectedTheme === '__new__' || themes.length === 0;
    const showStorageForm = cap.mode === 'raw' || cap.mode === 'ai_cleaned';
    const isExisting = Boolean(cap.sourceVaultRelPath);

    return (
      <ds-block section class="v2n-card" label="Traitement de l'enregistrement">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>
                  {isExisting
                    ? 'Traiter cet enregistrement audio'
                    : 'Que veux-tu faire de cet enregistrement ?'}
                </h2>
              </ds-title>
              <div class="v2n-meta-row">
                {cap.durationMs > 0 && (
                  <ds-badge type="info">
                    Durée : {formatDuration(Math.round(cap.durationMs / 1000))}
                  </ds-badge>
                )}
                {cap.sizeBytes > 0 && (
                  <ds-badge type="neutral">{formatBytes(cap.sizeBytes)}</ds-badge>
                )}
                {cap.sourceVaultRelPath && (
                  <ds-badge type="neutral">{cap.sourceVaultRelPath}</ds-badge>
                )}
                {cap.aiModelUsed && (
                  <ds-badge type="success">
                    Nettoyé via {cap.aiModelUsed} (
                    {cap.aiEndpointUsed === 'backup_server' ? 'Externe' : 'Local'})
                  </ds-badge>
                )}
              </div>
            </div>
            <ds-trigger
              target="#v2n-dictaphone"
              action="discardCaptured"
              type="button"
              mods="sm,stl-2"
              disabled={busy}
            >
              <ds-icon type="trash"></ds-icon>
              <span>{isExisting ? 'Fermer' : 'Supprimer'}</span>
            </ds-trigger>
          </div>

          {cap.audioPreviewUrl && (
            <audio class="v2n-audio-player" controls src={cap.audioPreviewUrl}></audio>
          )}

          {cap.error && (
            <div class="v2n-stack">
              <ds-alert type="error" heading="Traitement IA indisponible">
                {cap.error}
              </ds-alert>
              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-app"
                  action='navigate:["settings"]'
                  type="button"
                  mods="sm,stl-2"
                >
                  <ds-icon type="cog"></ds-icon>
                  <span>Configurer FreeLLMAPI / Sources externes</span>
                </ds-trigger>
              </div>
            </div>
          )}

          <div class="v2n-wizard-choices">
            <ds-trigger
              target="#v2n-dictaphone"
              action="selectRawMode"
              type="control"
              class={{
                'v2n-choice-card': true,
                'v2n-choice-card--active': cap.mode === 'raw',
                'is-active': cap.mode === 'raw',
              }}
              disabled={busy}
            >
              <div class="v2n-choice-card__head">
                <strong>1. Juste stocker l'enregistrement</strong>
                <ds-badge type="success">Hors-ligne</ds-badge>
              </div>
              <span class="v2n-muted">
                Range l'audio et une note Markdown dans un thème (sans IA).
              </span>
            </ds-trigger>

            <ds-trigger
              target="#v2n-dictaphone"
              action="cleanWithAi"
              type="control"
              class={{
                'v2n-choice-card': true,
                'v2n-choice-card--active': cap.mode === 'ai_cleaned',
                'is-active': cap.mode === 'ai_cleaned',
              }}
              disabled={busy}
            >
              <div class="v2n-choice-card__head">
                <strong>2. Transcrire &amp; nettoyer avec l'IA</strong>
                <ds-badge type={aiOffline ? 'neutral' : 'info'}>
                  {aiOffline ? 'Source LLM requise' : 'IA prête'}
                </ds-badge>
              </div>
              <span class="v2n-muted">
                Whisper + nettoyage Markdown + suggestion automatique du thème.
              </span>
            </ds-trigger>

            <ds-trigger
              target="#v2n-dictaphone"
              action="autoOrganize"
              type="control"
              class="v2n-choice-card"
              disabled={busy}
            >
              <div class="v2n-choice-card__head">
                <strong>3. Classement auto (Agent IA)</strong>
              </div>
              <span class="v2n-muted">
                Propose des ajouts dans tes notes existantes (onglet Propositions IA).
              </span>
            </ds-trigger>
          </div>

          {cap.processingAi && (
            <ds-loader
              label="Transcription & nettoyage intelligent via FreeLLMAPI…"
              show-label
            ></ds-loader>
          )}

          {showStorageForm && (
            <form class="v2n-subform" onSubmit={(ev) => void this.handleStoreCaptured(ev)}>
              <ds-title block sub>
                <h3>Choisir ou créer le thème de destination</h3>
              </ds-title>

              <div class="v2n-grid-2">
                <ds-field label="Thème de destination">
                  <select
                    onChange={(ev) => {
                      const val = (ev.target as HTMLSelectElement).value;
                      this.captured = { ...cap, selectedTheme: val };
                    }}
                  >
                    {themes.map((t) => (
                      <option value={t} selected={cap.selectedTheme === t}>
                        {t}
                      </option>
                    ))}
                    <option value="__new__" selected={isNewTheme}>
                      + Créer un nouveau thème…
                    </option>
                  </select>
                </ds-field>

                <ds-field label="Titre de la note">
                  <input
                    type="text"
                    value={cap.title}
                    required
                    onInput={(ev) => {
                      this.captured = {
                        ...cap,
                        title: (ev.target as HTMLInputElement).value,
                      };
                    }}
                  />
                </ds-field>
              </div>

              {isNewTheme && (
                <ds-field label="Nom du nouveau thème (dossier créé automatiquement)">
                  <input
                    type="text"
                    value={cap.newThemeName}
                    placeholder="Ex. Projets, Perso, Idées…"
                    required
                    onInput={(ev) => {
                      this.captured = {
                        ...cap,
                        newThemeName: (ev.target as HTMLInputElement).value,
                      };
                    }}
                  />
                </ds-field>
              )}

              <ds-field
                label={
                  cap.mode === 'ai_cleaned'
                    ? 'Note nettoyée par l’IA (modifiable avant stockage)'
                    : 'Contenu / notes associées (optionnel)'
                }
              >
                <textarea
                  rows={7}
                  value={cap.cleanedMarkdown}
                  placeholder="Tu peux compléter ou ajuster la note avant de la ranger…"
                  onInput={(ev) => {
                    this.captured = {
                      ...cap,
                      cleanedMarkdown: (ev.target as HTMLTextAreaElement).value,
                    };
                  }}
                ></textarea>
              </ds-field>

              {cap.mode === 'ai_cleaned' && cap.rawTranscript && (
                <ds-panel type="collapsible">
                  <span slot="title">Voir la transcription brute d'origine</span>
                  <p class="v2n-muted">{cap.rawTranscript}</p>
                </ds-panel>
              )}

              {cap.audioFilePath && !isExisting && (
                <label class="v2n-checkbox-row">
                  <input
                    type="checkbox"
                    checked={cap.keepAudioFile}
                    onChange={(ev) => {
                      this.captured = {
                        ...cap,
                        keepAudioFile: (ev.target as HTMLInputElement).checked,
                      };
                    }}
                  />
                  <span>
                    Conserver aussi le fichier audio dans <code>_recordings/</code> (réécoutable
                    dans la note)
                  </span>
                </label>
              )}

              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-dictaphone"
                  action="storeCaptured"
                  type="button"
                  mods="sm,stl-1"
                  disabled={busy}
                >
                  <ds-icon type="ok"></ds-icon>
                  <span>{cap.saving ? 'Enregistrement…' : 'Enregistrer dans le thème'}</span>
                </ds-trigger>
              </div>
            </form>
          )}
        </div>
      </ds-block>
    );
  }

  render() {
    const wakeWord = this.shared.config?.voice.wake_word ?? 'Application';
    const inboxCount = this.shared.status?.inbox_count ?? 0;
    const hasSegments = (this.session?.segments.length ?? 0) > 0;
    const quickCommands = [
      `${wakeWord} organise dans Theme-A`,
      `${wakeWord} nouvelle section Idées`,
      `${wakeWord} annule`,
      `${wakeWord} termine`,
    ];

    return (
      <div class="v2n-stack">
        {this.captured && this.renderWizard(this.captured)}

        <ds-block section class="v2n-card" label="Dictaphone">
          <div class="v2n-dictaphone-hero">
            <ds-trigger
              target="#v2n-dictaphone"
              action="toggleRecord"
              type="control"
              class={{
                'v2n-record-btn': true,
                'v2n-record-btn--recording': this.isRecording,
                'is-recording': this.isRecording,
              }}
              aria-pressed={String(this.isRecording)}
              label={this.isRecording ? "Arrêter l'enregistrement" : 'Démarrer le dictaphone'}
              disabled={this.analyzing}
            >
              <ds-icon type={this.isRecording ? 'stop' : 'play'}></ds-icon>
            </ds-trigger>

            <div>
              <strong>
                {this.analyzing ? (
                  'Analyse & classement en cours…'
                ) : this.isRecording ? (
                  <span>
                    Enregistrement en cours —{' '}
                    <span ref={(el) => (this.timerEl = el)}>00:00</span>
                  </span>
                ) : (
                  'Prêt à enregistrer'
                )}
              </strong>
              <p class="v2n-muted">
                {this.isRecording
                  ? 'Capture micro continue et silencieuse. Clique sur Arrêter (ou Ctrl + Shift + Espace) une fois terminé.'
                  : 'Clique sur le bouton ou utilise Ctrl + Shift + Espace pour enregistrer ta voix, puis choisis quoi en faire.'}
              </p>
            </div>

            {this.isRecording && (
              <div class="v2n-stack" style={{ alignItems: 'center', width: '100%' }}>
                <div class="v2n-mic-meter" aria-label="Niveau sonore du microphone">
                  <div
                    class="v2n-mic-meter__fill"
                    ref={(el) => (this.meterFillEl = el)}
                  ></div>
                </div>
                <ds-trigger
                  target="#v2n-dictaphone"
                  action="toggleRecord"
                  type="button"
                  mods="sm,stl-1,danger"
                >
                  <ds-icon type="stop"></ds-icon>
                  <span>Arrêter l'enregistrement</span>
                </ds-trigger>
              </div>
            )}

            {this.analyzing && (
              <ds-loader label="Analyse de la note en cours" show-label></ds-loader>
            )}

            <div class="v2n-meta-row v2n-meta-row--center">
              <ds-badge type={this.session?.current_theme ? 'info' : 'neutral'}>
                {this.session?.current_theme
                  ? `Thème : ${this.session.current_theme}`
                  : 'Thème : au choix après arrêt'}
              </ds-badge>
              <ds-badge type="neutral">Stockage local : Git Markdown</ds-badge>
            </div>

            {this.lastError && (
              <ds-alert type="error" heading="Erreur dictaphone">
                {this.lastError}
              </ds-alert>
            )}
          </div>
        </ds-block>

        <ds-block section class="v2n-card" label="Saisie texte rapide">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <ds-title block>
                <h2>Saisie texte rapide</h2>
              </ds-title>
              <span class="v2n-muted">Sans micro ou pour pré-définir un thème</span>
            </div>

            <form
              class="v2n-inline-form"
              onSubmit={(ev) => {
                ev.preventDefault();
                void this.submitUtterance();
              }}
            >
              <ds-field label="Texte ou commande vocale">
                <input
                  type="text"
                  value={this.utteranceInput}
                  placeholder={`${wakeWord} organise dans Theme-A`}
                  autocomplete="off"
                  onInput={(ev) => {
                    this.utteranceInput = (ev.target as HTMLInputElement).value;
                  }}
                />
              </ds-field>
              <ds-trigger
                target="#v2n-dictaphone"
                action="submitUtterance"
                type="button"
                mods="sm,stl-1"
                disabled={this.analyzing}
              >
                <ds-icon type="plus"></ds-icon>
                <span>Ajouter</span>
              </ds-trigger>
            </form>

            <div class="v2n-chip-row" aria-label="Commandes rapides">
              {quickCommands.map((cmd) => (
                <ds-trigger
                  key={cmd}
                  target="#v2n-dictaphone"
                  action={`feedUtterance:${JSON.stringify([cmd])}`}
                  type="control"
                  class="v2n-chip"
                >
                  {cmd}
                </ds-trigger>
              ))}
            </div>

            {hasSegments && (
              <div class="v2n-stack">
                {this.session!.segments.map((seg) => (
                  <article class="v2n-transcript-item">
                    <div class="v2n-meta-row">
                      {seg.theme && <ds-badge type="info">{seg.theme}</ds-badge>}
                      {seg.section_hint && (
                        <ds-badge type="neutral">## {seg.section_hint}</ds-badge>
                      )}
                    </div>
                    <p>{seg.text}</p>
                  </article>
                ))}
                <div class="v2n-actions-row">
                  <ds-trigger
                    target="#v2n-dictaphone"
                    action="openTextWizard"
                    type="button"
                    mods="sm,stl-1"
                    disabled={this.analyzing}
                  >
                    <ds-icon type="ok"></ds-icon>
                    <span>Traiter cette saisie…</span>
                  </ds-trigger>
                </div>
              </div>
            )}
          </div>
        </ds-block>

        {inboxCount > 0 && (
          <ds-block section class="v2n-card" label="Brouillons hors-ligne">
            <div class="v2n-stack">
              <ds-alert
                type="warning"
                heading={`${inboxCount} note(s) hors-ligne en attente dans _inbox/`}
              >
                Ces dictées ont été sauvegardées localement en attendant une source LLM disponible.
              </ds-alert>
              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-dictaphone"
                  action="processInbox"
                  type="button"
                  mods="sm,stl-1"
                  disabled={this.analyzing}
                >
                  <ds-icon type="arrows-cw"></ds-icon>
                  <span>Analyser les brouillons _inbox</span>
                </ds-trigger>
              </div>
            </div>
          </ds-block>
        )}
      </div>
    );
  }
}
