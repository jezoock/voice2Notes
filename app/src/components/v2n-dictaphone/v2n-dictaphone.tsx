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
  fetchDocumentFromUrl,
  finishAndOrganizeWithAudio,
  parseUploadedDocument,
  processCapturedRecordingWithAi,
  processInboxDrafts,
  saveTempAudioCapture,
  startDictationSession,
  storeCapturedRecording,
  workflowList,
  workflowRun,
  workflowSave,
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
import type {
  DictationSession,
  EndpointSource,
  ImportedDocument,
  WorkflowDefinition,
  WorkflowRunReport,
} from '../../types';
import { formatBytes, formatDuration } from '../../utils/format';

type CaptureMode = 'choose' | 'audio' | 'text' | 'document';
type CaptureKind = 'audio' | 'text' | 'document';
type DocumentSourceMode = 'file' | 'url';

interface CapturedDraft {
  captureKind: CaptureKind;
  audioFilePath: string | null;
  audioPreviewUrl: string | null;
  sourceVaultRelPath: string | null;
  sourceLabel: string | null;
  mimeType: string | null;
  durationMs: number;
  sizeBytes: number;
  rawTranscript: string;
  cleanedMarkdown: string;
  title: string;
  selectedTheme: string;
  newThemeName: string;
  tags: string[];
  optStore: boolean;
  optCleanAi: boolean;
  optClassifyAi: boolean;
  aiCleanedDone: boolean;
  aiClassifiedDone: boolean;
  keepAudioFile: boolean;
  processingAi: boolean;
  saving: boolean;
  aiModelUsed: string | null;
  aiEndpointUsed: EndpointSource | null;
  error: string | null;
}

function defaultCaptureTitle(kind: CaptureKind): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}h${pad(now.getMinutes())}`;
  if (kind === 'text') return `Note texte ${stamp}`;
  if (kind === 'document') return `Document importé ${stamp}`;
  return `Note vocale ${stamp}`;
}

function formatTriggerLabel(wf: WorkflowDefinition): string {
  if (wf.trigger.type === 'voice_command') {
    return `Commande : « ${wf.trigger.phrase_pattern} »`;
  }
  if (wf.trigger.type === 'note_created') {
    return wf.trigger.theme_filter
      ? `Création note (${wf.trigger.theme_filter})`
      : 'Création note';
  }
  return 'Manuel';
}

@Component({
  tag: 'v2n-dictaphone',
  shadow: false,
})
export class V2nDictaphone {
  @State() shared: SharedAppState = getStoreState();
  @State() captureMode: CaptureMode = 'choose';

  // État mode Audio
  @State() session: DictationSession | null = null;
  @State() isRecording = false;
  @State() livePartialTranscript = '';
  @State() analyzing = false;
  @State() lastError: string | null = null;
  @State() captured: CapturedDraft | null = null;

  // État mode Saisir du texte
  @State() textDraft = '';
  @State() textThemeHint = '';
  @State() textSectionHint = '';
  @State() savedWorkflows: WorkflowDefinition[] = [];
  @State() templateWorkflows: WorkflowDefinition[] = [];
  @State() loadingWorkflows = false;
  @State() runningWorkflowId: string | null = null;
  @State() lastWorkflowReport: WorkflowRunReport | null = null;

  // État mode Importer un document
  @State() docSourceMode: DocumentSourceMode = 'file';
  @State() docUrlInput = '';
  @State() stripChrome = true;
  @State() importingDoc = false;
  @State() docError: string | null = null;
  @State() importedDoc: ImportedDocument | null = null;
  @State() uploadedFilename = '';

  private recorder = new DesktopAudioRecorder();
  private usingNativeRecorder = false;
  private webSpeech: { stop?: () => void } | null = null;
  private nativeListeners: PluginListener[] = [];
  private recordingStartedAt = 0;
  private timerId: number | null = null;
  private stopping = false;
  private timerEl?: HTMLElement;
  private meterFillEl?: HTMLElement;
  private unsubscribe?: () => void;

  private onToggleEvent = () => {
    this.captureMode = 'audio';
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
        this.captureMode = 'audio';
        void this.loadVaultAudioIntoWizard(pendingAudio);
      }
    });
    window.addEventListener('v2n:toggle-record', this.onToggleEvent);
    window.addEventListener('v2n:utterance', this.onUtteranceEvent);
    void this.setupNativeVoiceIntegration();
    void this.loadWorkflowsCatalog();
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

  private async loadWorkflowsCatalog(): Promise<void> {
    this.loadingWorkflows = true;
    try {
      const catalog = await workflowList();
      this.savedWorkflows = catalog.saved;
      const savedIds = new Set(catalog.saved.map((w) => w.id));
      this.templateWorkflows = catalog.templates.filter((t) => !savedIds.has(t.id));
    } catch {
      // Garde la liste connue
    } finally {
      this.loadingWorkflows = false;
    }
  }

  private async setupNativeVoiceIntegration(): Promise<void> {
    try {
      const status = await getNativeRecorderStatus();
      if (!status.platformSupported) return;

      if (status.listening && !this.isRecording) {
        this.captureMode = 'audio';
        this.usingNativeRecorder = true;
        this.isRecording = true;
        this.startTimer();
      }

      this.nativeListeners = await subscribeNativeVoiceEvents({
        onAudioLevel: (ev) => {
          this.updateMeter(ev.level ?? 0);
        },
        onUtterance: (ev) => {
          const clean = ev.text.trim();
          if (!clean) return;
          if (ev.isFinal) {
            this.livePartialTranscript = '';
            void this.handleFeedUtterance(clean);
          } else {
            this.livePartialTranscript = clean;
          }
        },
        onStateChanged: (ev) => {
          if (ev.listening && !this.isRecording) {
            this.captureMode = 'audio';
            this.usingNativeRecorder = true;
            this.isRecording = true;
            this.startTimer();
          } else if (
            !ev.listening &&
            this.isRecording &&
            this.usingNativeRecorder &&
            !this.stopping
          ) {
            this.usingNativeRecorder = false;
            this.isRecording = false;
            this.stopTimer();
            const elapsed = Math.max(0, Date.now() - this.recordingStartedAt);
            void this.openAudioWizard({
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

  private resolveThemeSelection(
    themes: string[],
    hint: string,
  ): { selectedTheme: string; newThemeName: string } {
    const cleanHint = hint.trim();
    if (cleanHint) {
      const matched = themes.find((t) => t.toLowerCase() === cleanHint.toLowerCase());
      if (matched) return { selectedTheme: matched, newThemeName: '' };
      return { selectedTheme: '__new__', newThemeName: cleanHint };
    }
    return { selectedTheme: themes[0] ?? '__new__', newThemeName: '' };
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
      captureKind: 'audio',
      audioFilePath: audio.absolutePath,
      audioPreviewUrl: audio.previewUrl,
      sourceVaultRelPath: audio.relativePath,
      sourceLabel: audio.relativePath,
      mimeType: audio.mimeType,
      durationMs: 0,
      sizeBytes: audio.sizeBytes,
      rawTranscript: '',
      cleanedMarkdown: '',
      title: baseName,
      selectedTheme: themes[0] ?? '__new__',
      newThemeName: '',
      tags: [],
      optStore: true,
      optCleanAi: true,
      optClassifyAi: true,
      aiCleanedDone: false,
      aiClassifiedDone: false,
      keepAudioFile: true,
      processingAi: false,
      saving: false,
      aiModelUsed: null,
      aiEndpointUsed: null,
      error: null,
    };
    void this.handleCleanWithAi();
  }

  private async openAudioWizard(opts: {
    audioFilePath: string | null;
    audioPreviewUrl: string | null;
    mimeType: string | null;
    durationMs: number;
    sizeBytes: number;
  }): Promise<void> {
    const themes = await refreshThemes();
    const parts = (this.session?.segments ?? [])
      .map((s) => s.text.trim())
      .filter(Boolean);
    if (this.livePartialTranscript.trim()) {
      const partial = this.livePartialTranscript.trim();
      if (!parts.includes(partial)) parts.push(partial);
      this.livePartialTranscript = '';
    }
    const rawTranscript = parts.join('\n');

    if (!opts.audioFilePath && !rawTranscript) {
      this.session = null;
      showToast('Enregistrement arrêté (aucune donnée capturée)', 'warning');
      return;
    }

    const { selectedTheme, newThemeName } = this.resolveThemeSelection(
      themes,
      this.session?.current_theme ?? '',
    );

    this.revokePreview(this.captured);
    this.captured = {
      captureKind: 'audio',
      audioFilePath: opts.audioFilePath,
      audioPreviewUrl: opts.audioPreviewUrl,
      sourceVaultRelPath: null,
      sourceLabel: null,
      mimeType: opts.mimeType,
      durationMs: opts.durationMs,
      sizeBytes: opts.sizeBytes,
      rawTranscript,
      cleanedMarkdown: rawTranscript,
      title: defaultCaptureTitle('audio'),
      selectedTheme,
      newThemeName,
      tags: [],
      optStore: true,
      optCleanAi: false,
      optClassifyAi: false,
      aiCleanedDone: false,
      aiClassifiedDone: false,
      keepAudioFile: Boolean(opts.audioFilePath),
      processingAi: false,
      saving: false,
      aiModelUsed: null,
      aiEndpointUsed: null,
      error: null,
    };
    showToast('Enregistrement terminé — choisis quoi en faire ci-dessous', 'success');
  }

  private async openTextOrDocWizard(opts: {
    kind: 'text' | 'document';
    title: string;
    content: string;
    themeHint?: string;
    sourceLabel?: string | null;
    sizeBytes?: number;
  }): Promise<void> {
    const themes = await refreshThemes();
    const { selectedTheme, newThemeName } = this.resolveThemeSelection(
      themes,
      opts.themeHint ?? '',
    );

    this.revokePreview(this.captured);
    this.captured = {
      captureKind: opts.kind,
      audioFilePath: null,
      audioPreviewUrl: null,
      sourceVaultRelPath: null,
      sourceLabel: opts.sourceLabel ?? null,
      mimeType: null,
      durationMs: 0,
      sizeBytes: opts.sizeBytes ?? new Blob([opts.content]).size,
      rawTranscript: opts.content,
      cleanedMarkdown: opts.content,
      title: opts.title.trim() || defaultCaptureTitle(opts.kind),
      selectedTheme,
      newThemeName,
      tags: [],
      optStore: true,
      optCleanAi: false,
      optClassifyAi: false,
      aiCleanedDone: false,
      aiClassifiedDone: false,
      keepAudioFile: false,
      processingAi: false,
      saving: false,
      aiModelUsed: null,
      aiEndpointUsed: null,
      error: null,
    };
  }

  private startWebSpeechRecognition(lang: string): void {
    this.stopWebSpeechRecognition();
    const w = window as unknown as Record<string, unknown>;
    const Ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as
      | (new () => {
          lang: string;
          continuous: boolean;
          interimResults: boolean;
          onresult: ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
          onerror: (() => void) | null;
          start: () => void;
          stop: () => void;
        })
      | undefined;
    if (!Ctor) return;
    try {
      const rec = new Ctor();
      rec.lang = lang.includes('-') ? lang : lang === 'fr' ? 'fr-FR' : lang;
      rec.continuous = true;
      rec.interimResults = false;
      rec.onresult = (ev) => {
        for (let i = 0; i < ev.results.length; i += 1) {
          const item = ev.results[i];
          if (item?.isFinal) {
            const text = item[0]?.transcript?.trim();
            if (text) void this.handleFeedUtterance(text);
          }
        }
      };
      rec.onerror = () => {
        // Ignore non-fatal browser speech errors; audio capture continues
      };
      rec.start();
      this.webSpeech = rec;
    } catch {
      this.webSpeech = null;
    }
  }

  private stopWebSpeechRecognition(): void {
    try {
      this.webSpeech?.stop?.();
    } catch {
      // Ignore
    }
    this.webSpeech = null;
  }

  private async handleToggleRecord(): Promise<void> {
    if (this.isRecording) {
      if (this.stopping) return;
      this.stopping = true;
      this.isRecording = false;
      this.stopTimer();
      this.stopWebSpeechRecognition();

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

        await this.openAudioWizard({
          audioFilePath,
          audioPreviewUrl,
          mimeType,
          durationMs,
          sizeBytes,
        });
      } finally {
        this.stopping = false;
      }
      return;
    }

    this.lastError = null;
    this.livePartialTranscript = '';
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
        const useLlmStt = Boolean(this.shared.config?.voice.use_llm_transcription);
        await startNativeListening(lang, wakeWord, true, !useLlmStt);
        this.usingNativeRecorder = true;
        this.isRecording = true;
        this.startTimer();
        showToast(
          useLlmStt
            ? 'Enregistrement démarré (transcription Whisper)'
            : 'Enregistrement démarré (transcription locale)',
        );
        return;
      } catch (err) {
        this.lastError = `Micro Android indisponible : ${String(err)}`;
        this.session = null;
        return;
      }
    }

    if (isMediaRecorderSupported()) {
      try {
        const lang = this.shared.config?.voice.language || 'fr';
        const useLlmStt = Boolean(this.shared.config?.voice.use_llm_transcription);
        await this.recorder.start({ onLevel: (lvl) => this.updateMeter(lvl) });
        if (!useLlmStt) {
          this.startWebSpeechRecognition(lang);
        }
        this.usingNativeRecorder = false;
        this.isRecording = true;
        this.startTimer();
        showToast(
          useLlmStt
            ? 'Enregistrement micro démarré (Whisper)'
            : 'Enregistrement micro démarré (transcription locale)',
        );
        return;
      } catch (err) {
        this.lastError = formatMicrophoneError(err);
        this.session = null;
        return;
      }
    }

    this.lastError =
      'Capture microphone indisponible dans cet environnement. Tu peux basculer sur « Saisir du texte ».';
    this.session = null;
  }

  private async handleCleanWithAi(overrideClean?: boolean, overrideClassify?: boolean): Promise<boolean> {
    const cap = this.captured;
    if (!cap) return false;
    const doClean = overrideClean ?? cap.optCleanAi;
    const doClassify = overrideClassify ?? cap.optClassifyAi;
    if (!doClean && !doClassify) return true;

    this.captured = { ...cap, processingAi: true, error: null };

    try {
      const sourceText =
        cap.rawTranscript.trim() || cap.cleanedMarkdown.trim() || null;
      const res = await processCapturedRecordingWithAi(
        cap.audioFilePath,
        cap.mimeType,
        sourceText,
        doClean,
        doClassify,
      );
      const themes = await refreshThemes();
      let selectedTheme = this.captured.selectedTheme;
      let newThemeName = this.captured.newThemeName;
      if (doClassify && res.suggested_theme) {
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
      const nextTitle =
        doClean && res.suggested_title?.trim()
          ? res.suggested_title.trim()
          : this.captured.title;
      const nextMarkdown = doClean ? res.cleaned_markdown : this.captured.cleanedMarkdown || res.raw_transcript;

      this.captured = {
        ...this.captured,
        rawTranscript: res.raw_transcript || this.captured.rawTranscript,
        cleanedMarkdown: nextMarkdown,
        title: nextTitle,
        tags: res.suggested_tags?.length ? res.suggested_tags : this.captured.tags,
        selectedTheme,
        newThemeName,
        aiCleanedDone: this.captured.aiCleanedDone || doClean,
        aiClassifiedDone: this.captured.aiClassifiedDone || doClassify,
        aiModelUsed: res.model_used,
        aiEndpointUsed: res.endpoint_used,
        processingAi: false,
      };
      await refreshLlmUsage();

      if (doClassify && !this.captured.optStore) {
        await this.handleAutoOrganize();
        return true;
      }

      const label =
        doClean && doClassify
          ? `Nettoyé et classé via ${res.model_used}`
          : doClean
            ? `Contenu nettoyé via ${res.model_used}`
            : `Thème suggéré via ${res.model_used}`;
      showToast(label, 'success');
      return true;
    } catch (err) {
      if (this.captured) {
        this.captured = { ...this.captured, processingAi: false, error: String(err) };
      }
      await refreshLlmUsage();
      return false;
    }
  }

  private async handleAutoOrganize(): Promise<void> {
    const cap = this.captured;
    const audioFilePath = cap?.audioFilePath ?? null;
    const overrideText =
      cap && !audioFilePath
        ? cap.cleanedMarkdown.trim() || cap.rawTranscript.trim() || null
        : null;

    if (!this.session && (audioFilePath || overrideText)) {
      this.session = await startDictationSession();
    }
    this.analyzing = true;
    this.lastError = null;
    try {
      const res = await finishAndOrganizeWithAudio(
        audioFilePath,
        Boolean(audioFilePath),
        overrideText,
      );
      this.revokePreview(this.captured);
      this.captured = null;
      this.session = null;
      if (cap?.captureKind === 'text') {
        this.textDraft = '';
        this.textThemeHint = '';
        this.textSectionHint = '';
      }
      if (cap?.captureKind === 'document') {
        this.importedDoc = null;
        this.uploadedFilename = '';
        this.docUrlInput = '';
      }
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
      if (this.captured) {
        this.captured = { ...this.captured, error: String(err) };
      } else {
        this.lastError = String(err);
      }
      await refreshLlmUsage();
    } finally {
      this.analyzing = false;
    }
  }

  private async handleStoreCaptured(ev?: Event): Promise<void> {
    ev?.preventDefault();
    let cap = this.captured;
    if (!cap) return;
    const needClean = cap.optCleanAi && !cap.aiCleanedDone;
    const needClassify = cap.optClassifyAi && !cap.aiClassifiedDone;
    if (needClean || needClassify) {
      const ok = await this.handleCleanWithAi(needClean, needClassify);
      if (!ok || !this.captured) return;
      cap = this.captured;
    }
    const isNew = cap.selectedTheme === '__new__' || this.shared.existingThemes.length === 0;
    const chosenTheme = isNew ? cap.newThemeName.trim() : cap.selectedTheme.trim();
    if (!chosenTheme) {
      this.captured = {
        ...cap,
        error: 'Choisis un thème existant ou saisis le nom d’un nouveau thème.',
      };
      return;
    }

    const source: 'voice' | 'manual' | 'imported' =
      cap.captureKind === 'text'
        ? 'manual'
        : cap.captureKind === 'document'
          ? 'imported'
          : 'voice';

    this.captured = { ...cap, saving: true, error: null };
    try {
      const report = await storeCapturedRecording({
        theme: chosenTheme,
        title: cap.title.trim() || defaultCaptureTitle(cap.captureKind),
        markdown_body: cap.cleanedMarkdown,
        tags: cap.tags,
        audio_file_path: cap.audioFilePath,
        keep_audio_file: cap.keepAudioFile,
        source,
      });
      this.revokePreview(cap);
      this.captured = null;
      this.session = null;
      if (cap.captureKind === 'text') {
        this.textDraft = '';
        this.textThemeHint = '';
        this.textSectionHint = '';
      }
      if (cap.captureKind === 'document') {
        this.importedDoc = null;
        this.uploadedFilename = '';
        this.docUrlInput = '';
      }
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
      const title =
        cap.captureKind === 'audio'
          ? 'Supprimer cet enregistrement ?'
          : cap.captureKind === 'document'
            ? 'Abandonner ce document importé ?'
            : 'Fermer ce traitement texte ?';
      const message =
        cap.captureKind === 'audio'
          ? 'La capture audio non enregistrée sera définitivement effacée.'
          : 'Le brouillon en cours ne sera pas enregistré dans le dépôt.';
      const ok = await confirmAction({
        title,
        message,
        confirmLabel: cap.captureKind === 'audio' ? 'Supprimer' : 'Abandonner',
        danger: true,
      });
      if (!ok) return;
      if (cap.audioFilePath) {
        try {
          await discardTempAudioCapture(cap.audioFilePath);
        } catch {
          // Ignore
        }
      }
    }
    this.revokePreview(cap);
    this.captured = null;
    this.session = null;
    if (cap.captureKind === 'document') {
      this.importedDoc = null;
      this.uploadedFilename = '';
    }
    showToast(
      isExisting
        ? 'Assistant fermé'
        : cap.captureKind === 'audio'
          ? 'Enregistrement supprimé'
          : 'Capture annulée',
      'success',
    );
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
          await this.openAudioWizard({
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

  private async handleUploadedFile(file: File): Promise<void> {
    this.importingDoc = true;
    this.docError = null;
    this.uploadedFilename = file.name;
    try {
      const text = await file.text();
      const doc = await parseUploadedDocument(file.name, text);
      await this.applyImportedDocument(doc);
      showToast(`Document « ${doc.title} » importé`, 'success');
    } catch (err) {
      this.docError = String(err);
    } finally {
      this.importingDoc = false;
    }
  }

  private async applyImportedDocument(doc: ImportedDocument): Promise<void> {
    this.importedDoc = doc;
    const content = this.stripChrome ? doc.cleaned_content : doc.raw_content;
    await this.openTextOrDocWizard({
      kind: 'document',
      title: doc.title,
      content,
      sourceLabel: doc.source_label,
      sizeBytes: new Blob([content]).size,
    });
  }

  private handleToggleStripChrome(checked: boolean): void {
    this.stripChrome = checked;
    if (this.importedDoc && this.captured?.captureKind === 'document') {
      const nextContent = checked ? this.importedDoc.cleaned_content : this.importedDoc.raw_content;
      this.captured = {
        ...this.captured,
        rawTranscript: nextContent,
        cleanedMarkdown: nextContent,
        sizeBytes: new Blob([nextContent]).size,
        aiCleanedDone: false,
      };
    }
  }

  // ==========================================================================
  // Actions invocables via <ds-trigger target="#v2n-dictaphone" action="...">
  // ==========================================================================

  @Method()
  async selectCaptureMode(mode: CaptureMode): Promise<void> {
    if (this.isRecording && mode !== 'audio') {
      showToast("Arrête d'abord l'enregistrement audio en cours.", 'warning');
      return;
    }
    this.captureMode = mode;
    this.lastError = null;
    this.docError = null;
    if (mode === 'text') {
      void this.loadWorkflowsCatalog();
    }
  }

  @Method()
  async toggleRecord(): Promise<void> {
    await this.handleToggleRecord();
  }

  @Method()
  async discardCaptured(): Promise<void> {
    await this.handleDiscardCaptured();
  }

  @Method()
  async toggleWizardOption(opt: 'store' | 'clean' | 'classify'): Promise<void> {
    if (!this.captured) return;
    const c = this.captured;
    if (opt === 'store') {
      this.captured = { ...c, optStore: !c.optStore, error: null };
    } else if (opt === 'clean') {
      const next = !c.optCleanAi;
      this.captured = { ...c, optCleanAi: next, aiCleanedDone: next ? c.aiCleanedDone : false, error: null };
    } else if (opt === 'classify') {
      const next = !c.optClassifyAi;
      this.captured = { ...c, optClassifyAi: next, aiClassifiedDone: next ? c.aiClassifiedDone : false, error: null };
    }
  }

  @Method()
  async applyAiOptions(): Promise<void> {
    await this.handleCleanWithAi();
  }

  @Method()
  async selectRawMode(): Promise<void> {
    await this.toggleWizardOption('store');
  }

  @Method()
  async cleanWithAi(): Promise<void> {
    await this.handleCleanWithAi(true, false);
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
  async processInbox(): Promise<void> {
    await this.handleProcessInbox();
  }

  // ---- Actions Mode Texte ----

  @Method()
  async prepareTextDecision(): Promise<void> {
    const raw = this.textDraft.trim();
    if (!raw) {
      showToast('Saisis d’abord un texte avant de choisir quoi en faire.', 'warning');
      return;
    }

    // Interprète les éventuelles directives vocales/textuelles en début de ligne
    const wakeWord = (this.shared.config?.voice.wake_word || 'Application').toLowerCase();
    let themeHint = this.textThemeHint.trim();
    let titleHint = '';
    const keptLines: string[] = [];

    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.toLowerCase().startsWith(wakeWord)) {
        const rest = trimmed.slice(wakeWord.length).replace(/^[,:;\-\s]+/, '');
        const themeMatch = rest.match(/^(?:organise|classe|range)\s+dans\s+(.+)$/i);
        if (themeMatch) {
          themeHint = themeMatch[1].replace(/[.!?,]+$/, '').trim();
          continue;
        }
        const sectionMatch = rest.match(/^(?:nouvelle\s+section|section)\s+(.+)$/i);
        if (sectionMatch) {
          const sec = sectionMatch[1].replace(/[.!?,]+$/, '').trim();
          keptLines.push(`\n## ${sec}\n`);
          continue;
        }
        const docMatch = rest.match(/^(?:nouveau\s+document|ajoute\s+dans)\s+(.+)$/i);
        if (docMatch) {
          titleHint = docMatch[1].replace(/[.!?,]+$/, '').trim();
          continue;
        }
        if (/^(termine|stop|fin|annule)/i.test(rest)) {
          continue;
        }
      }
      keptLines.push(line);
    }

    let finalBody = keptLines.join('\n').trim() || raw;
    if (this.textSectionHint.trim() && !finalBody.includes(`## ${this.textSectionHint.trim()}`)) {
      finalBody = `## ${this.textSectionHint.trim()}\n\n${finalBody}`;
    }

    const firstHeading = finalBody
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('# '))
      ?.slice(2)
      .trim();

    await this.openTextOrDocWizard({
      kind: 'text',
      title: titleHint || firstHeading || defaultCaptureTitle('text'),
      content: finalBody,
      themeHint,
      sourceLabel: 'Saisie texte',
    });
    showToast('Texte prêt — choisis quoi en faire ci-dessous', 'success');
  }

  @Method()
  async clearTextDraft(): Promise<void> {
    this.textDraft = '';
    this.textThemeHint = '';
    this.textSectionHint = '';
    this.lastWorkflowReport = null;
    if (this.captured?.captureKind === 'text') {
      this.captured = null;
    }
  }

  @Method()
  async applyBuiltInCommand(kind: string, value = ''): Promise<void> {
    const wakeWord = this.shared.config?.voice.wake_word || 'Application';
    if (kind === 'set_theme') {
      this.textThemeHint = value;
      showToast(`Thème pré-sélectionné : « ${value} »`);
      return;
    }
    if (kind === 'new_section') {
      const sec = value || 'Idées';
      this.textSectionHint = sec;
      const prefix = this.textDraft.trim() ? `${this.textDraft.trimEnd()}\n\n` : '';
      this.textDraft = `${prefix}## ${sec}\n`;
      showToast(`Section « ${sec} » ajoutée au texte`);
      return;
    }
    if (kind === 'new_document') {
      const prefix = this.textDraft.trim() ? `${this.textDraft.trimEnd()}\n` : '';
      this.textDraft = `${prefix}${wakeWord} nouveau document ${value || 'Ma note'}\n`;
      return;
    }
    if (kind === 'append_to_document') {
      const prefix = this.textDraft.trim() ? `${this.textDraft.trimEnd()}\n` : '';
      this.textDraft = `${prefix}${wakeWord} ajoute dans ${value || 'Notes'}\n`;
      return;
    }
    if (kind === 'cancel_last') {
      const parts = this.textDraft.trimEnd().split('\n');
      parts.pop();
      this.textDraft = parts.join('\n');
      showToast('Dernière ligne retirée');
      return;
    }
    if (kind === 'stop_and_process') {
      await this.prepareTextDecision();
    }
  }

  @Method()
  async insertCommandPhrase(phrase: string): Promise<void> {
    const clean = phrase.trim();
    if (!clean) return;
    const prefix = this.textDraft.trim() ? `${this.textDraft.trimEnd()}\n` : '';
    this.textDraft = `${prefix}${clean}`;
    showToast(`Commande insérée : « ${clean} »`);
  }

  @Method()
  async runTextWorkflow(workflowId: string): Promise<void> {
    if (this.runningWorkflowId) return;
    this.runningWorkflowId = workflowId;
    this.lastWorkflowReport = null;
    try {
      const input = this.textDraft.trim();
      const report = await workflowRun(workflowId, input);
      this.lastWorkflowReport = report;
      await refreshLlmUsage();
      showToast(
        report.succeeded
          ? `Workflow « ${report.workflow_name} » exécuté`
          : `Workflow en erreur : ${report.error ?? 'inconnue'}`,
        report.succeeded ? 'success' : 'error',
      );
    } catch (err) {
      showToast(`Erreur workflow : ${String(err)}`, 'error');
    } finally {
      this.runningWorkflowId = null;
    }
  }

  @Method()
  async activateAndRunTemplate(templateId: string): Promise<void> {
    const tpl = this.templateWorkflows.find((t) => t.id === templateId);
    if (!tpl) return;
    try {
      await workflowSave(tpl);
      await this.loadWorkflowsCatalog();
      await this.runTextWorkflow(tpl.id);
    } catch (err) {
      showToast(`Impossible d'activer le modèle : ${String(err)}`, 'error');
    }
  }

  @Method()
  async useWorkflowOutput(target: 'append' | 'wizard'): Promise<void> {
    const report = this.lastWorkflowReport;
    if (!report) return;
    const output = report.steps
      .map((s) => s.output.trim())
      .filter(Boolean)
      .join('\n\n');
    if (!output) return;
    if (target === 'append') {
      const prefix = this.textDraft.trim() ? `${this.textDraft.trimEnd()}\n\n` : '';
      this.textDraft = `${prefix}${output}`;
      showToast('Résultat du workflow ajouté dans le texte', 'success');
    } else {
      await this.openTextOrDocWizard({
        kind: 'text',
        title: report.workflow_name,
        content: output,
        themeHint: this.textThemeHint,
        sourceLabel: `Workflow : ${report.workflow_name}`,
      });
      showToast('Résultat prêt — choisis quoi en faire ci-dessous', 'success');
    }
  }

  // ---- Actions Mode Document ----

  @Method()
  async setDocSourceMode(mode: DocumentSourceMode): Promise<void> {
    this.docSourceMode = mode;
    this.docError = null;
  }

  @Method()
  async fetchDocumentUrl(): Promise<void> {
    const url = this.docUrlInput.trim();
    if (!url) {
      this.docError = 'Saisis une URL complète commençant par https:// ou http://.';
      return;
    }
    this.importingDoc = true;
    this.docError = null;
    try {
      const doc = await fetchDocumentFromUrl(url);
      await this.applyImportedDocument(doc);
      showToast(`Document récupéré : « ${doc.title} »`, 'success');
    } catch (err) {
      this.docError = String(err);
    } finally {
      this.importingDoc = false;
    }
  }

  // ==========================================================================
  // Rendus modulaires
  // ==========================================================================

  private renderModeChooser() {
    return (
      <ds-block section class="v2n-card" label="Nouvelle capture">
        <div class="v2n-stack">
          <div>
            <ds-title block>
              <h2>Comment souhaites-tu capturer ta note ?</h2>
            </ds-title>
            <p class="v2n-muted">
              Sélectionne un mode pour commencer : enregistrement vocal, rédaction texte avec
              workflows &amp; commandes, ou import de document (fichier local / URL).
            </p>
          </div>

          <div class="v2n-capture-grid">
            <ds-trigger
              target="#v2n-dictaphone"
              action='selectCaptureMode:["audio"]'
              type="control"
              class="v2n-choice-card v2n-capture-card"
            >
              <div class="v2n-choice-card__head">
                <span class="v2n-capture-card__title">
                  <ds-icon type="play"></ds-icon>
                  <strong>Enregistrer un audio</strong>
                </span>
                <ds-badge type="info">Micro</ds-badge>
              </div>
              <span class="v2n-muted">
                Capture micro continue et silencieuse, puis choisis si tu veux stocker l’audio, le
                transcrire avec l’IA ou le classer automatiquement.
              </span>
            </ds-trigger>

            <ds-trigger
              target="#v2n-dictaphone"
              action='selectCaptureMode:["text"]'
              type="control"
              class="v2n-choice-card v2n-capture-card"
            >
              <div class="v2n-choice-card__head">
                <span class="v2n-capture-card__title">
                  <ds-icon type="pencil"></ds-icon>
                  <strong>Saisir du texte</strong>
                </span>
                <ds-badge type="success">Workflows</ds-badge>
              </div>
              <span class="v2n-muted">
                Écris librement ta note, déclenche tes workflows et commandes existants, puis
                choisis exactement quoi en faire.
              </span>
            </ds-trigger>

            <ds-trigger
              target="#v2n-dictaphone"
              action='selectCaptureMode:["document"]'
              type="control"
              class="v2n-choice-card v2n-capture-card"
            >
              <div class="v2n-choice-card__head">
                <span class="v2n-capture-card__title">
                  <ds-icon type="upload-cloud"></ds-icon>
                  <strong>Importer un document</strong>
                </span>
                <ds-badge type="neutral">Fichier / URL</ds-badge>
              </div>
              <span class="v2n-muted">
                Charge un fichier du disque ou une page web, retire automatiquement l’habillage
                (entêtes, menus, footers…) et range le contenu.
              </span>
            </ds-trigger>
          </div>
        </div>
      </ds-block>
    );
  }

  private renderModeSwitcher() {
    const items: Array<{ id: CaptureKind; icon: string; label: string }> = [
      { id: 'audio', icon: 'play', label: 'Audio' },
      { id: 'text', icon: 'pencil', label: 'Texte' },
      { id: 'document', icon: 'upload-cloud', label: 'Document' },
    ];
    return (
      <div class="v2n-mode-bar">
        <ds-trigger
          target="#v2n-dictaphone"
          action='selectCaptureMode:["choose"]'
          type="button"
          mods="sm,stl-3"
          disabled={this.isRecording}
        >
          <ds-icon type="left"></ds-icon>
          <span>Modes</span>
        </ds-trigger>
        <div class="v2n-actions-row">
          {items.map((item) => (
            <ds-trigger
              key={item.id}
              target="#v2n-dictaphone"
              action={`selectCaptureMode:${JSON.stringify([item.id])}`}
              type="button"
              mods={this.captureMode === item.id ? 'sm,stl-1' : 'sm,stl-2'}
              disabled={this.isRecording && item.id !== 'audio'}
            >
              <ds-icon type={item.icon}></ds-icon>
              <span>{item.label}</span>
            </ds-trigger>
          ))}
        </div>
      </div>
    );
  }

  private renderAudioSection() {
    return (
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
                : 'Clique sur le bouton ou utilise Ctrl + Shift + Espace pour enregistrer ta voix, puis choisis quoi en faire ci-dessous.'}
            </p>
          </div>

          {this.isRecording && (
            <div class="v2n-stack" style={{ alignItems: 'center', width: '100%' }}>
              <div class="v2n-mic-meter" aria-label="Niveau sonore du microphone">
                <div class="v2n-mic-meter__fill" ref={(el) => (this.meterFillEl = el)}></div>
              </div>
              {this.livePartialTranscript && (
                <p class="v2n-muted" aria-live="polite">
                  {this.livePartialTranscript}
                </p>
              )}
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
            <ds-alert dismissible type="error" heading="Erreur dictaphone">
              {this.lastError}
            </ds-alert>
          )}
        </div>
      </ds-block>
    );
  }

  private renderTextSection() {
    const wakeWord = this.shared.config?.voice.wake_word ?? 'Application';
    const themes = this.shared.existingThemes;
    const allSaved = this.savedWorkflows;
    const templates = this.templateWorkflows;

    return (
      <ds-block section class="v2n-card" label="Saisir du texte">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>Saisir du texte</h2>
              </ds-title>
              <p class="v2n-muted">
                Rédige ta note ou utilise une commande / un workflow ci-dessous, puis choisis quoi
                en faire.
              </p>
            </div>
            <div class="v2n-meta-row">
              {this.textThemeHint && <ds-badge type="info">Thème : {this.textThemeHint}</ds-badge>}
              {this.textSectionHint && (
                <ds-badge type="neutral">## {this.textSectionHint}</ds-badge>
              )}
            </div>
          </div>

          <ds-field label="Contenu de la note ou commande">
            <textarea
              rows={7}
              value={this.textDraft}
              placeholder={`Saisis ton texte ici… (tu peux aussi écrire « ${wakeWord} organise dans Projets » sur une ligne)`}
              onInput={(ev) => {
                this.textDraft = (ev.target as HTMLTextAreaElement).value;
              }}
            ></textarea>
          </ds-field>

          <div class="v2n-actions-row">
            <ds-trigger
              target="#v2n-dictaphone"
              action="prepareTextDecision"
              type="button"
              mods="sm,stl-1"
              disabled={this.analyzing || !this.textDraft.trim()}
            >
              <ds-icon type="ok"></ds-icon>
              <span>Choisir quoi faire de ce texte</span>
            </ds-trigger>
            {this.textDraft.trim() && (
              <ds-trigger
                target="#v2n-dictaphone"
                action="clearTextDraft"
                type="button"
                mods="sm,stl-3"
              >
                <ds-icon type="trash"></ds-icon>
                <span>Effacer</span>
              </ds-trigger>
            )}
          </div>

          <hr class="v2n-divider" />

          <div class="v2n-stack">
            <div class="v2n-list-header">
              <strong>Commandes intégrées</strong>
              <span class="v2n-muted">Mot d’activation : « {wakeWord} »</span>
            </div>

            <div class="v2n-chip-row" aria-label="Commandes intégrées">
              {(themes.length > 0 ? themes.slice(0, 5) : ['Theme-A']).map((themeName) => (
                <ds-trigger
                  key={`theme-${themeName}`}
                  target="#v2n-dictaphone"
                  action={`applyBuiltInCommand:${JSON.stringify(['set_theme', themeName])}`}
                  type="control"
                  class="v2n-chip"
                >
                  {wakeWord} organise dans {themeName}
                </ds-trigger>
              ))}
              <ds-trigger
                target="#v2n-dictaphone"
                action='applyBuiltInCommand:["new_section","Idées"]'
                type="control"
                class="v2n-chip"
              >
                {wakeWord} nouvelle section Idées
              </ds-trigger>
              <ds-trigger
                target="#v2n-dictaphone"
                action='applyBuiltInCommand:["new_document","Nouvelle note"]'
                type="control"
                class="v2n-chip"
              >
                {wakeWord} nouveau document …
              </ds-trigger>
              <ds-trigger
                target="#v2n-dictaphone"
                action='applyBuiltInCommand:["append_to_document","Notes"]'
                type="control"
                class="v2n-chip"
              >
                {wakeWord} ajoute dans …
              </ds-trigger>
              <ds-trigger
                target="#v2n-dictaphone"
                action='applyBuiltInCommand:["cancel_last"]'
                type="control"
                class="v2n-chip"
              >
                {wakeWord} annule
              </ds-trigger>
              <ds-trigger
                target="#v2n-dictaphone"
                action='applyBuiltInCommand:["stop_and_process"]'
                type="control"
                class="v2n-chip"
              >
                {wakeWord} termine
              </ds-trigger>
            </div>
          </div>

          <hr class="v2n-divider" />

          <div class="v2n-stack">
            <div class="v2n-list-header">
              <strong>
                Workflows existants ({allSaved.length + templates.length})
              </strong>
              <ds-trigger
                target="#v2n-app"
                action='navigate:["settings"]'
                type="button"
                mods="xs,stl-3"
              >
                <ds-icon type="cog"></ds-icon>
                <span>Gérer les workflows</span>
              </ds-trigger>
            </div>

            {this.loadingWorkflows ? (
              <p class="v2n-muted">Chargement des workflows…</p>
            ) : allSaved.length === 0 && templates.length === 0 ? (
              <p class="v2n-muted">
                Aucun workflow configuré pour l’instant. Tu peux en créer dans Paramètres →
                Workflows.
              </p>
            ) : (
              <div class="v2n-stack">
                {allSaved.map((wf) => (
                  <div class="v2n-entry-row" key={`saved-${wf.id}`}>
                    <div>
                      <strong>{wf.name}</strong>
                      <div class="v2n-meta-row">
                        <ds-badge type={wf.enabled ? 'success' : 'neutral'}>
                          {wf.enabled ? 'Actif' : 'Désactivé'}
                        </ds-badge>
                        <ds-badge type="info">{formatTriggerLabel(wf)}</ds-badge>
                        <span class="v2n-muted">{wf.steps.length} étape(s)</span>
                      </div>
                    </div>
                    <div class="v2n-actions-row">
                      {wf.trigger.type === 'voice_command' && (
                        <ds-trigger
                          target="#v2n-dictaphone"
                          action={`insertCommandPhrase:${JSON.stringify([wf.trigger.phrase_pattern])}`}
                          type="button"
                          mods="xs,stl-3"
                        >
                          <span>Insérer</span>
                        </ds-trigger>
                      )}
                      <ds-trigger
                        target="#v2n-dictaphone"
                        action={`runTextWorkflow:${JSON.stringify([wf.id])}`}
                        type="button"
                        mods="xs,stl-1"
                        disabled={this.runningWorkflowId !== null}
                      >
                        <ds-icon type="play"></ds-icon>
                        <span>
                          {this.runningWorkflowId === wf.id ? 'Exécution…' : 'Exécuter'}
                        </span>
                      </ds-trigger>
                    </div>
                  </div>
                ))}

                {templates.map((tpl) => (
                  <div class="v2n-entry-row" key={`tpl-${tpl.id}`}>
                    <div>
                      <strong>{tpl.name}</strong>
                      <div class="v2n-meta-row">
                        <ds-badge type="neutral">Modèle prêt à l'emploi</ds-badge>
                        <ds-badge type="info">{formatTriggerLabel(tpl)}</ds-badge>
                      </div>
                    </div>
                    <div class="v2n-actions-row">
                      {tpl.trigger.type === 'voice_command' && (
                        <ds-trigger
                          target="#v2n-dictaphone"
                          action={`insertCommandPhrase:${JSON.stringify([tpl.trigger.phrase_pattern])}`}
                          type="button"
                          mods="xs,stl-3"
                        >
                          <span>Insérer</span>
                        </ds-trigger>
                      )}
                      <ds-trigger
                        target="#v2n-dictaphone"
                        action={`activateAndRunTemplate:${JSON.stringify([tpl.id])}`}
                        type="button"
                        mods="xs,stl-2"
                        disabled={this.runningWorkflowId !== null}
                      >
                        <ds-icon type="play"></ds-icon>
                        <span>Activer &amp; exécuter</span>
                      </ds-trigger>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {this.lastWorkflowReport && (
              <div class="v2n-subform">
                <div class="v2n-list-header">
                  <strong>Résultat : {this.lastWorkflowReport.workflow_name}</strong>
                  <ds-badge type={this.lastWorkflowReport.succeeded ? 'success' : 'error'}>
                    {this.lastWorkflowReport.succeeded ? 'Réussi' : 'Erreur'}
                  </ds-badge>
                </div>
                {this.lastWorkflowReport.error && (
                  <ds-alert dismissible type="error" heading="Erreur d’exécution">
                    {this.lastWorkflowReport.error}
                  </ds-alert>
                )}
                {this.lastWorkflowReport.steps.map((s) => (
                  <div key={s.step_id}>
                    <div class="v2n-muted">Étape : {s.step_id}</div>
                    <pre class="v2n-logs-box">{s.output}</pre>
                  </div>
                ))}
                {this.lastWorkflowReport.succeeded && (
                  <div class="v2n-actions-row">
                    <ds-trigger
                      target="#v2n-dictaphone"
                      action='useWorkflowOutput:["append"]'
                      type="button"
                      mods="xs,stl-2"
                    >
                      <span>Insérer dans le texte</span>
                    </ds-trigger>
                    <ds-trigger
                      target="#v2n-dictaphone"
                      action='useWorkflowOutput:["wizard"]'
                      type="button"
                      mods="xs,stl-1"
                    >
                      <span>Choisir quoi faire du résultat</span>
                    </ds-trigger>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </ds-block>
    );
  }

  private renderDocumentSection() {
    const doc = this.importedDoc;
    return (
      <ds-block section class="v2n-card" label="Importer un document">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>Importer un document</h2>
              </ds-title>
              <p class="v2n-muted">
                Charge un fichier depuis ton appareil ou récupère une page / un document via son
                URL, puis choisis quoi en faire.
              </p>
            </div>
            <div class="v2n-actions-row">
              <ds-trigger
                target="#v2n-dictaphone"
                action='setDocSourceMode:["file"]'
                type="button"
                mods={this.docSourceMode === 'file' ? 'sm,stl-1' : 'sm,stl-2'}
              >
                <ds-icon type="upload-cloud"></ds-icon>
                <span>Fichier local</span>
              </ds-trigger>
              <ds-trigger
                target="#v2n-dictaphone"
                action='setDocSourceMode:["url"]'
                type="button"
                mods={this.docSourceMode === 'url' ? 'sm,stl-1' : 'sm,stl-2'}
              >
                <ds-icon type="search"></ds-icon>
                <span>Depuis une URL</span>
              </ds-trigger>
            </div>
          </div>

          {this.docSourceMode === 'file' ? (
            <label class="v2n-dropzone">
              <input
                type="file"
                accept=".md,.markdown,.txt,.html,.htm,.xhtml,.xml,.json,.csv,.rst,.org,.log,text/*"
                onChange={(ev) => {
                  const input = ev.target as HTMLInputElement;
                  const file = input.files?.[0];
                  if (file) void this.handleUploadedFile(file);
                  input.value = '';
                }}
              />
              <ds-icon type="upload-cloud"></ds-icon>
              <strong>
                {this.uploadedFilename
                  ? `Fichier chargé : ${this.uploadedFilename} (cliquer pour en choisir un autre)`
                  : 'Choisir un fichier sur le disque'}
              </strong>
              <span class="v2n-muted">
                Formats pris en charge : HTML, Markdown (.md), Texte (.txt), JSON, CSV, XML, RST
                (max 5 Mo)
              </span>
            </label>
          ) : (
            <form
              class="v2n-inline-form"
              onSubmit={(ev) => {
                ev.preventDefault();
                void this.fetchDocumentUrl();
              }}
            >
              <ds-field label="Adresse URL de la page ou du document">
                <input
                  type="url"
                  value={this.docUrlInput}
                  placeholder="https://exemple.com/article"
                  required
                  onInput={(ev) => {
                    this.docUrlInput = (ev.target as HTMLInputElement).value;
                  }}
                />
              </ds-field>
              <ds-trigger
                target="#v2n-dictaphone"
                action="fetchDocumentUrl"
                type="button"
                mods="sm,stl-1"
                disabled={this.importingDoc}
              >
                <ds-icon type="upload-cloud"></ds-icon>
                <span>{this.importingDoc ? 'Récupération…' : 'Importer'}</span>
              </ds-trigger>
            </form>
          )}

          <label class="v2n-checkbox-row">
            <input
              type="checkbox"
              checked={this.stripChrome}
              onChange={(ev) =>
                this.handleToggleStripChrome((ev.target as HTMLInputElement).checked)
              }
            />
            <span>
              <strong>Retirer l’habillage autour du contenu</strong> (entêtes, menus, navigation,
              barres latérales, footers, bannières cookies, scripts &amp; pubs)
            </span>
          </label>

          {this.importingDoc && (
            <ds-loader label="Importation et extraction du contenu…" show-label></ds-loader>
          )}

          {this.docError && (
            <ds-alert dismissible type="error" heading="Import impossible" onAlertDismissed={() => { this.docError = null; }}>
              {this.docError}
            </ds-alert>
          )}

          {doc && (
            <div class="v2n-subform">
              <div class="v2n-list-header">
                <div>
                  <strong>{doc.title}</strong>
                  <div class="v2n-muted">{doc.source_label}</div>
                </div>
                <div class="v2n-meta-row">
                  <ds-badge type="info">{doc.detected_kind.toUpperCase()}</ds-badge>
                  {this.stripChrome ? (
                    <ds-badge type="success">
                      {doc.removed_chrome_blocks > 0
                        ? `${doc.removed_chrome_blocks} bloc(s) d’habillage retiré(s)`
                        : 'Contenu nettoyé'}
                    </ds-badge>
                  ) : (
                    <ds-badge type="neutral">Contenu brut complet</ds-badge>
                  )}
                </div>
              </div>
              <p class="v2n-muted">{doc.summary}</p>
            </div>
          )}
        </div>
      </ds-block>
    );
  }

  private renderWizard(cap: CapturedDraft) {
    const busy = cap.processingAi || cap.saving || this.analyzing;
    const themes = this.shared.existingThemes;
    const isNewTheme = cap.selectedTheme === '__new__' || themes.length === 0;
    const showStorageForm = cap.optStore || cap.aiCleanedDone;
    const isExisting = Boolean(cap.sourceVaultRelPath);
    const isAudio = cap.captureKind === 'audio';
    const isDoc = cap.captureKind === 'document';
    const hasAiSelection = cap.optCleanAi || cap.optClassifyAi;

    const wizardHeading = isExisting
      ? 'Traiter cet enregistrement audio'
      : isAudio
        ? 'Que veux-tu faire de cet enregistrement ?'
        : isDoc
          ? 'Que veux-tu faire de ce document ?'
          : 'Que veux-tu faire de ce texte ?';

    const aiActionLabel =
      cap.optCleanAi && cap.optClassifyAi
        ? cap.optStore
          ? "Nettoyer & classer avec l'IA"
          : "Nettoyer & envoyer vers Propositions IA"
        : cap.optCleanAi
          ? "Nettoyer avec l'IA"
          : cap.optStore
            ? "Choisir le thème avec l'IA"
            : "Classer avec l'IA (Propositions)";

    return (
      <ds-block section class="v2n-card" label="Décision & traitement">
        <div class="v2n-stack">
          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>{wizardHeading}</h2>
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
                {cap.sourceLabel && <ds-badge type="neutral">{cap.sourceLabel}</ds-badge>}
                {cap.aiModelUsed && (
                  <ds-badge type="success">Traité via {cap.aiModelUsed}</ds-badge>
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
              <span>{isExisting ? 'Fermer' : isAudio ? 'Supprimer' : 'Abandonner'}</span>
            </ds-trigger>
          </div>

          {cap.audioPreviewUrl && (
            <audio class="v2n-audio-player" controls src={cap.audioPreviewUrl}></audio>
          )}

          {cap.error && (
            <div class="v2n-stack">
              <ds-alert
                dismissible
                type="error"
                heading="Traitement IA indisponible"
                onAlertDismissed={() => {
                  if (this.captured) this.captured = { ...this.captured, error: null };
                }}
              >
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
                  <span>Configurer les sources IA</span>
                </ds-trigger>
              </div>
            </div>
          )}

          <div class="v2n-wizard-choices" role="group" aria-label="Options de traitement combinables">
            <ds-trigger
              target="#v2n-dictaphone"
              action='toggleWizardOption:["store"]'
              type="control"
              class={{
                'v2n-choice-card': true,
                'v2n-choice-card--compact': true,
                'v2n-choice-card--active': cap.optStore,
                'is-active': cap.optStore,
              }}
              aria-pressed={String(cap.optStore)}
              disabled={busy}
            >
              <strong>Stocker</strong>
              {cap.optStore && <ds-icon type="ok-circle"></ds-icon>}
            </ds-trigger>

            <ds-trigger
              target="#v2n-dictaphone"
              action='toggleWizardOption:["clean"]'
              type="control"
              class={{
                'v2n-choice-card': true,
                'v2n-choice-card--compact': true,
                'v2n-choice-card--active': cap.optCleanAi,
                'is-active': cap.optCleanAi,
              }}
              aria-pressed={String(cap.optCleanAi)}
              disabled={busy}
            >
              <strong>Nettoyer avec l'IA</strong>
              {cap.optCleanAi && <ds-icon type="ok-circle"></ds-icon>}
            </ds-trigger>

            <ds-trigger
              target="#v2n-dictaphone"
              action='toggleWizardOption:["classify"]'
              type="control"
              class={{
                'v2n-choice-card': true,
                'v2n-choice-card--compact': true,
                'v2n-choice-card--active': cap.optClassifyAi,
                'is-active': cap.optClassifyAi,
              }}
              aria-pressed={String(cap.optClassifyAi)}
              disabled={busy}
            >
              <strong>Classer avec l'IA</strong>
              {cap.optClassifyAi && <ds-icon type="ok-circle"></ds-icon>}
            </ds-trigger>
          </div>

          {hasAiSelection && (
            <div class="v2n-actions-row">
              <ds-trigger
                target="#v2n-dictaphone"
                action="applyAiOptions"
                type="button"
                mods="sm,stl-1"
                disabled={busy}
              >
                <ds-icon type="star"></ds-icon>
                <span>{cap.processingAi ? 'Traitement IA…' : aiActionLabel}</span>
              </ds-trigger>
            </div>
          )}

          {cap.processingAi && (
            <ds-loader label="Traitement IA en cours…" show-label></ds-loader>
          )}

          {showStorageForm && (
            <form class="v2n-subform" onSubmit={(ev) => void this.handleStoreCaptured(ev)}>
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
                  cap.aiCleanedDone
                    ? 'Note nettoyée par l’IA (modifiable avant stockage)'
                    : 'Contenu Markdown (modifiable avant stockage)'
                }
              >
                <textarea
                  rows={8}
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

              {cap.aiCleanedDone && cap.rawTranscript && (
                <ds-panel type="collapsible">
                  <span slot="title">Voir le contenu brut d'origine</span>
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

              {cap.optStore && (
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
              )}
            </form>
          )}
        </div>
      </ds-block>
    );
  }

  render() {
    const inboxCount = this.shared.status?.inbox_count ?? 0;

    return (
      <div class="v2n-stack">
        {this.captureMode === 'choose' ? (
          this.renderModeChooser()
        ) : (
          <div class="v2n-stack">
            {this.renderModeSwitcher()}

            {this.captureMode === 'audio' && (
              <div class="v2n-stack">
                {this.renderAudioSection()}
                {this.captured &&
                  this.captured.captureKind === 'audio' &&
                  this.renderWizard(this.captured)}
              </div>
            )}

            {this.captureMode === 'text' && (
              <div class="v2n-stack">
                {this.renderTextSection()}
                {this.captured &&
                  this.captured.captureKind === 'text' &&
                  this.renderWizard(this.captured)}
              </div>
            )}

            {this.captureMode === 'document' && (
              <div class="v2n-stack">
                {this.renderDocumentSection()}
                {this.captured &&
                  this.captured.captureKind === 'document' &&
                  this.renderWizard(this.captured)}
              </div>
            )}
          </div>
        )}

        {inboxCount > 0 && (
          <ds-block section class="v2n-card" label="Brouillons hors-ligne">
            <div class="v2n-stack">
              <ds-alert dismissible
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
