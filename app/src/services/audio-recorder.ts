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

export function isMediaRecorderSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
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

  get isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === 'recording';
  }

  async start(): Promise<void> {
    if (!isMediaRecorderSupported()) {
      throw new Error('Capture micro MediaRecorder indisponible sur cet environnement.');
    }
    this.cleanup();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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

  private cleanup(): void {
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
