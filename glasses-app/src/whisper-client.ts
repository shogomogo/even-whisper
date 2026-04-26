/**
 * Whisper API Client
 * ===================
 * Communicates with the kotoba-whisper backend server
 * via REST (file upload) and WebSocket (streaming).
 */

// ---- Types ----
export interface TranscriptionChunk {
  speaker_id?: string;
  text: string;
  timestamp?: [number, number];
}

export interface TranscriptionResult {
  text: string;
  chunks: TranscriptionChunk[];
  speakers?: Record<string, string>;
  elapsed_seconds: number;
}

export type TranscriptionCallback = (result: TranscriptionResult) => void;

// ---- REST Client ----
export class WhisperClient {
  private baseUrl: string;

  constructor(baseUrl: string = 'http://localhost:8000') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  /** Check server health */
  async healthCheck(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json();
      return data.status === 'healthy';
    } catch {
      return false;
    }
  }

  /** Transcribe an audio file */
  async transcribe(
    audioBlob: Blob,
    filename: string = 'audio.wav',
    addPunctuation: boolean = true
  ): Promise<TranscriptionResult> {
    const form = new FormData();
    form.append('file', audioBlob, filename);
    form.append('add_punctuation', String(addPunctuation));

    const res = await fetch(`${this.baseUrl}/transcribe`, {
      method: 'POST',
      body: form,
    });

    if (!res.ok) {
      throw new Error(`Transcription failed: ${res.status} ${res.statusText}`);
    }

    return await res.json();
  }

  /** Transcribe raw audio (faster, no diarization) */
  async transcribeRaw(
    audioBlob: Blob,
    filename: string = 'audio.wav'
  ): Promise<TranscriptionResult> {
    const form = new FormData();
    form.append('file', audioBlob, filename);

    const res = await fetch(`${this.baseUrl}/transcribe/raw`, {
      method: 'POST',
      body: form,
    });

    if (!res.ok) {
      throw new Error(`Transcription failed: ${res.status} ${res.statusText}`);
    }

    return await res.json();
  }
}

// ---- WebSocket Streaming Client ----
export class WhisperStreamClient {
  private wsUrl: string;
  private ws: WebSocket | null = null;
  private onResult: TranscriptionCallback | null = null;
  private onError: ((err: Error) => void) | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;

  constructor(baseUrl: string = 'http://localhost:8000') {
    // Convert http -> ws
    this.wsUrl = baseUrl
      .replace(/^http/, 'ws')
      .replace(/\/$/, '') + '/ws/transcribe';
  }

  /** Connect to websocket */
  async connect(
    onResult: TranscriptionCallback,
    onError?: (err: Error) => void
  ): Promise<void> {
    this.onResult = onResult;
    this.onError = onError || null;

    return new Promise((resolve, reject) => {
      try {
        this.ws = new WebSocket(this.wsUrl);

        this.ws.onopen = () => {
          console.log('[WhisperWS] Connected');

          // Keep-alive ping every 20s
          this.pingInterval = setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
              this.ws.send(JSON.stringify({ type: 'ping' }));
            }
          }, 20000);

          resolve();
        };

        this.ws.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'transcription' && this.onResult) {
              this.onResult(data);
            }
          } catch (e) {
            console.warn('[WhisperWS] Parse error:', e);
          }
        };

        this.ws.onerror = (event) => {
          console.error('[WhisperWS] Error:', event);
          this.onError?.(new Error('WebSocket error'));
        };

        this.ws.onclose = () => {
          console.log('[WhisperWS] Disconnected');
          this.cleanup();
        };
      } catch (err) {
        reject(err);
      }
    });
  }

  /** Send audio data for transcription */
  sendAudio(pcmData: Uint8Array) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(pcmData as unknown as Blob);
    }
  }

  /** Disconnect */
  disconnect() {
    this.cleanup();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private cleanup() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }
}

// ---- WAV Encoder Helper ----
export function encodeWAV(pcmData: Int16Array, sampleRate: number = 16000): Blob {
  const buffer = new ArrayBuffer(44 + pcmData.length * 2);
  const view = new DataView(buffer);

  // WAV header
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + pcmData.length * 2, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);           // chunk size
  view.setUint16(20, 1, true);            // PCM format
  view.setUint16(22, 1, true);            // mono
  view.setUint32(24, sampleRate, true);    // sample rate
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true);            // block align
  view.setUint16(34, 16, true);           // bits per sample
  writeString(view, 36, 'data');
  view.setUint32(40, pcmData.length * 2, true);

  // PCM data
  const offset = 44;
  for (let i = 0; i < pcmData.length; i++) {
    view.setInt16(offset + i * 2, pcmData[i], true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}
