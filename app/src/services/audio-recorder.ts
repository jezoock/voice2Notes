/**
 * Capture microphone universelle pour Desktop (Windows WebView2, macOS WKWebView,
 * Linux WebKitGTK) via MediaRecorder (WebM Opus / MP4), sans dépendre de Web Speech.
 */

export interface RecordedAudioResult {
  blob: Blob;
  previewUrl: string;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  base64: string;
}

export interface RecorderStartOptions {
  onLevel?: (level01: number) => void;
}

export function isMediaRecorderSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function base64ToObjectUrl(base64: string, mimeType: string): string | null {
  if (!base64) return null;
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType || 'audio/webm' });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export function formatMicrophoneError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Accès au microphone refusé. Sous Windows, vérifie Paramètres → Confidentialité et sécurité → Microphone (autoriser les applications de bureau).';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Aucun microphone détecté sur ce PC. Branche ou active un périphérique d’entrée audio dans Windows.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Le microphone est déjà utilisé par une autre application ou bloqué par le pilote audio Windows.';
  }
  return err instanceof Error ? err.message : String(err);
}

function pickSupportedMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Conversion base64 impossible'));
    reader.readAsDataURL(blob);
  });
}

export class DesktopAudioRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private startedAt = 0;
  private mimeType = 'audio/webm';
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private levelRafId: number | null = null;

  get isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === 'recording';
  }

  async start(options?: RecorderStartOptions): Promise<void> {
    if (!isMediaRecorderSupported()) {
      throw new Error('Capture micro MediaRecorder indisponible sur cet environnement.');
    }
    this.cleanup();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const preferred = pickSupportedMimeType();
    const recorder = preferred
      ? new MediaRecorder(stream, { mimeType: preferred })
      : new MediaRecorder(stream);

    this.stream = stream;
    this.recorder = recorder;
    this.chunks = [];
    this.mimeType = recorder.mimeType || preferred || 'audio/webm';
    this.startedAt = Date.now();

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    if (options?.onLevel) {
      this.startLevelMeter(stream, options.onLevel);
    }

    recorder.start(250);
  }

  async stop(): Promise<RecordedAudioResult | null> {
    const recorder = this.recorder;
    if (!recorder) {
      this.cleanup();
      return null;
    }

    const durationMs = Math.max(0, Date.now() - this.startedAt);
    const mime = this.mimeType || 'audio/webm';

    const result = await new Promise<RecordedAudioResult | null>((resolve) => {
      recorder.onstop = () => {
        const blob = new Blob(this.chunks, { type: mime });
        this.cleanup();
        if (blob.size === 0) {
          resolve(null);
          return;
        }
        const previewUrl = URL.createObjectURL(blob);
        void blobToBase64(blob)
          .then((base64) =>
            resolve({
              blob,
              previewUrl,
              mimeType: mime,
              durationMs,
              sizeBytes: blob.size,
              base64,
            }),
          )
          .catch(() => {
            URL.revokeObjectURL(previewUrl);
            resolve(null);
          });
      };

      try {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        } else {
          this.cleanup();
          resolve(null);
        }
      } catch {
        this.cleanup();
        resolve(null);
      }
    });

    return result;
  }

  cancel(): void {
    try {
      if (this.recorder && this.recorder.state !== 'inactive') {
        this.recorder.onstop = null;
        this.recorder.stop();
      }
    } catch {
      // Ignore stop race
    }
    this.cleanup();
  }

  private startLevelMeter(stream: MediaStream, onLevel: (level01: number) => void): void {
    try {
      const AudioCtx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.7;
      source.connect(analyser);

      const data = new Uint8Array(analyser.frequencyBinCount);
      this.audioCtx = ctx;
      this.analyser = analyser;

      const tick = () => {
        if (!this.analyser) return;
        this.analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i += 1) {
          const centered = (data[i] - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / data.length);
        const normalized = Math.min(1, rms * 3.4);
        onLevel(normalized);
        this.levelRafId = window.requestAnimationFrame(tick);
      };
      this.levelRafId = window.requestAnimationFrame(tick);
    } catch {
      // Web Audio non critique : l'enregistrement continue normalement sans VU-mètre
    }
  }

  private cleanup(): void {
    if (this.levelRafId !== null) {
      window.cancelAnimationFrame(this.levelRafId);
      this.levelRafId = null;
    }
    this.analyser = null;
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    this.recorder = null;
    this.chunks = [];
  }
}
