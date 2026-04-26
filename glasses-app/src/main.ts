/**
 * Even Whisper — Main Application
 * =================================
 * Real-time Japanese speech-to-text for Even Realities G2 smart glasses.
 * Powered by kotoba-whisper-v2.2.
 */

import './style.css';
import { createBridge, type GlassesBridge } from './bridge';
import {
  WhisperClient,
  encodeWAV,
  type TranscriptionResult,
  type TranscriptionChunk,
} from './whisper-client';

// ---- State ----
interface AppState {
  bridge: GlassesBridge | null;
  client: WhisperClient | null;
  serverUrl: string;
  serverConnected: boolean;
  glassesConnected: boolean;
  isRecording: boolean;
  isProcessing: boolean;
  transcriptHistory: TranscriptionChunk[];
  currentSubtitle: string;
  pcmBuffer: Int16Array[];
  recordingInterval: ReturnType<typeof setInterval> | null;
  audioUnsubscribe: (() => void) | null;
}

const state: AppState = {
  bridge: null,
  client: null,
  serverUrl: 'http://10.0.0.86:8000',
  serverConnected: false,
  glassesConnected: false,
  isRecording: false,
  isProcessing: false,
  transcriptHistory: [],
  currentSubtitle: '',
  pcmBuffer: [],
  recordingInterval: null,
  audioUnsubscribe: null,
};

// ---- Logging ----
function log(msg: string, level: 'info' | 'success' | 'error' | 'warn' = 'info') {
  const panel = document.getElementById('log-panel');
  if (!panel) return;
  const time = new Date().toLocaleTimeString('ja-JP');
  const div = document.createElement('div');
  div.className = `log-${level}`;
  div.textContent = `[${time}] ${msg}`;
  panel.appendChild(div);
  panel.scrollTop = panel.scrollHeight;

  // Keep max 100 lines
  while (panel.children.length > 100) {
    panel.removeChild(panel.children[0]);
  }
}

// ---- Render ----
function render() {
  const app = document.getElementById('app')!;
  app.innerHTML = `
    <!-- Header -->
    <header class="header">
      <div class="header__icon">👓</div>
      <h1 class="header__title">Even Whisper</h1>
      <p class="header__subtitle">Even Realities G2 × kotoba-whisper-v2.2 — リアルタイム日本語字幕</p>
    </header>

    <!-- Status -->
    <div class="status-row" id="status-row">
      <span class="status-badge ${state.serverConnected ? 'status-badge--ok' : 'status-badge--error'}" id="status-server">
        <span class="status-dot"></span>
        サーバー: ${state.serverConnected ? '接続済み' : '未接続'}
      </span>
      <span class="status-badge ${state.glassesConnected ? 'status-badge--ok' : 'status-badge--waiting'}" id="status-glasses">
        <span class="status-dot"></span>
        グラス: ${state.glassesConnected ? '接続済み' : (state.bridge?.isReal === false ? 'シミュレーション' : '未接続')}
      </span>
      ${state.isRecording ? `
        <span class="status-badge status-badge--error" id="status-recording">
          <span class="status-dot"></span>
          録音中
        </span>
      ` : ''}
    </div>

    <!-- Glasses Preview -->
    <div class="card">
      <div class="card__header">
        <div class="card__icon card__icon--accent">🕶️</div>
        <div>
          <div class="card__title">グラス表示プレビュー</div>
          <div class="card__description">G2ディスプレイのシミュレーション (576×288px)</div>
        </div>
      </div>
      <div class="glasses-preview" id="glasses-preview">
        <span class="glasses-preview__label">Even Realities G2 — 576 × 288</span>
        <div class="glasses-canvas" id="glasses-canvas">
          ${state.currentSubtitle
            ? `<div class="glasses-canvas__text">${escapeHtml(state.currentSubtitle)}</div>`
            : `<div class="glasses-canvas__placeholder">🎙️ マイクをオンにして話し始めると、ここに字幕が表示されます</div>`
          }
        </div>
      </div>

      <!-- Visualizer -->
      <div class="visualizer ${state.isRecording ? 'visualizer--active' : ''}" id="visualizer">
        ${Array.from({ length: 24 }, (_, i) => {
          const h = 4 + Math.random() * 36;
          return `<div class="visualizer__bar" style="--bar-height: ${h}px; animation-delay: ${i * 0.08}s"></div>`;
        }).join('')}
      </div>

      <!-- Controls -->
      <div class="btn-group">
        ${!state.isRecording
          ? `<button class="btn btn--primary" id="btn-start" ${!state.serverConnected ? 'disabled' : ''}>
               🎙️ 録音スタート
             </button>`
          : `<button class="btn btn--danger" id="btn-stop">
               ⏹️ 停止
             </button>`
        }
        <button class="btn btn--ghost" id="btn-upload">
          📁 ファイルをアップロード
        </button>
      </div>
    </div>

    <!-- File Upload (hidden by default) -->
    <div class="card" id="upload-card" style="display: none;">
      <div class="card__header">
        <div class="card__icon card__icon--success">📁</div>
        <div>
          <div class="card__title">音声ファイルをアップロード</div>
          <div class="card__description">WAV, MP3, FLAC, OGG, WebM に対応</div>
        </div>
      </div>
      <div class="upload-area" id="upload-area">
        <div class="upload-area__icon">📤</div>
        <div class="upload-area__text">ここにファイルをドロップ、またはクリックして選択</div>
        <div class="upload-area__hint">最大ファイルサイズ: 100MB</div>
      </div>
      <input type="file" id="file-input" accept="audio/*" style="display: none;" />
      <div class="processing ${state.isProcessing ? 'processing--active' : ''}" id="processing">
        <div class="spinner"></div>
        <span>文字起こし中…</span>
      </div>
    </div>

    <!-- Transcript -->
    <div class="card">
      <div class="card__header">
        <div class="card__icon card__icon--success">📝</div>
        <div>
          <div class="card__title">文字起こし結果</div>
          <div class="card__description">話者分離・句読点付き</div>
        </div>
      </div>
      <div class="transcript" id="transcript">
        ${state.transcriptHistory.length > 0
          ? state.transcriptHistory.map((chunk, _i) => {
              const speakerClass = chunk.speaker_id
                ? `transcript-entry--s${chunk.speaker_id.replace('SPEAKER_', '')}`
                : 'transcript-entry--default';
              const ts = chunk.timestamp
                ? `${chunk.timestamp[0].toFixed(1)}s – ${chunk.timestamp[1].toFixed(1)}s`
                : '';
              return `
                <div class="transcript-entry ${speakerClass}">
                  ${chunk.speaker_id
                    ? `<div class="transcript-entry__speaker">${chunk.speaker_id}</div>`
                    : ''
                  }
                  <div class="transcript-entry__text">${escapeHtml(chunk.text)}</div>
                  ${ts ? `<div class="transcript-entry__time">${ts}</div>` : ''}
                </div>
              `;
            }).join('')
          : `<div class="transcript-empty">まだ文字起こし結果がありません</div>`
        }
      </div>
    </div>

    <!-- Config -->
    <div class="card">
      <div class="card__header">
        <div class="card__icon card__icon--danger">⚙️</div>
        <div>
          <div class="card__title">設定</div>
          <div class="card__description">バックエンドサーバーの設定</div>
        </div>
      </div>
      <div class="config-group">
        <div class="config-field">
          <label for="server-url">サーバーURL</label>
          <input type="text" id="server-url" value="${state.serverUrl}" placeholder="http://localhost:8000" />
        </div>
        <div class="btn-group">
          <button class="btn btn--ghost" id="btn-connect">🔌 接続テスト</button>
          <button class="btn btn--ghost" id="btn-clear">🗑️ 履歴クリア</button>
        </div>
      </div>
      <div class="log-panel" id="log-panel"></div>
    </div>
  `;

  attachEventListeners();
}

function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// ---- Event Listeners ----
function attachEventListeners() {
  // Connect button
  document.getElementById('btn-connect')?.addEventListener('click', async () => {
    const urlInput = document.getElementById('server-url') as HTMLInputElement;
    state.serverUrl = urlInput.value.trim();
    state.client = new WhisperClient(state.serverUrl);

    log(`サーバーに接続中: ${state.serverUrl}…`);
    const isHealthy = await state.client.healthCheck();

    state.serverConnected = isHealthy;
    if (isHealthy) {
      log('サーバー接続成功！モデルが利用可能です。', 'success');
    } else {
      log('サーバーに接続できませんでした。URLを確認してください。', 'error');
    }
    render();
  });

  // Start recording
  document.getElementById('btn-start')?.addEventListener('click', startRecording);

  // Stop recording
  document.getElementById('btn-stop')?.addEventListener('click', stopRecording);

  // File upload toggle
  document.getElementById('btn-upload')?.addEventListener('click', () => {
    const card = document.getElementById('upload-card')!;
    card.style.display = card.style.display === 'none' ? 'block' : 'none';
  });

  // Upload area
  const uploadArea = document.getElementById('upload-area');
  const fileInput = document.getElementById('file-input') as HTMLInputElement;

  uploadArea?.addEventListener('click', () => fileInput?.click());
  uploadArea?.addEventListener('dragover', (e) => {
    e.preventDefault();
    uploadArea.style.borderColor = 'var(--accent)';
  });
  uploadArea?.addEventListener('dragleave', () => {
    uploadArea.style.borderColor = '';
  });
  uploadArea?.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadArea.style.borderColor = '';
    const files = (e as DragEvent).dataTransfer?.files;
    if (files?.[0]) handleFileUpload(files[0]);
  });

  fileInput?.addEventListener('change', () => {
    if (fileInput.files?.[0]) handleFileUpload(fileInput.files[0]);
  });

  // Clear history
  document.getElementById('btn-clear')?.addEventListener('click', () => {
    state.transcriptHistory = [];
    state.currentSubtitle = '';
    render();
    log('履歴をクリアしました。', 'info');
  });
}

// ---- Recording ----
async function startRecording() {
  if (!state.client || !state.serverConnected) {
    log('まずサーバーに接続してください。', 'warn');
    return;
  }

  log('マイクを起動中…');

  // Initialize bridge if needed
  if (!state.bridge) {
    state.bridge = await createBridge();
    state.glassesConnected = true;

    if (state.bridge.isReal) {
      await state.bridge.createUI();
      log('グラスUIを作成しました。', 'success');
    } else {
      log('ブラウザシミュレーションモードで動作中', 'info');
    }
  }

  // Start mic
  const micOk = await state.bridge.startMic();
  if (!micOk) {
    log('マイクの起動に失敗しました。', 'error');
    return;
  }

  state.isRecording = true;
  state.pcmBuffer = [];

  // Listen for audio data
  state.audioUnsubscribe = state.bridge.onAudioData((pcm: Uint8Array) => {
    // PCM is Int16 LE
    const int16 = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
    state.pcmBuffer.push(new Int16Array(int16));
  });

  // Send buffered audio every 3 seconds
  state.recordingInterval = setInterval(async () => {
    if (state.pcmBuffer.length === 0) return;

    // Concatenate all buffered chunks
    const totalLen = state.pcmBuffer.reduce((sum, arr) => sum + arr.length, 0);
    const combined = new Int16Array(totalLen);
    let offset = 0;
    for (const chunk of state.pcmBuffer) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    state.pcmBuffer = [];

    // Skip if too short (< 0.5s of audio at 16kHz)
    if (combined.length < 8000) return;

    // Encode to WAV and send
    const wavBlob = encodeWAV(combined, 16000);

    try {
      log(`音声を送信中… (${(wavBlob.size / 1024).toFixed(1)} KB)`);
      const result = await state.client!.transcribeRaw(wavBlob, 'recording.wav');
      handleTranscriptionResult(result);
    } catch (err) {
      log(`文字起こしエラー: ${err}`, 'error');
    }
  }, 3000);

  log('録音を開始しました。3秒ごとにサーバーへ送信します。', 'success');
  render();
}

async function stopRecording() {
  if (state.recordingInterval) {
    clearInterval(state.recordingInterval);
    state.recordingInterval = null;
  }

  if (state.audioUnsubscribe) {
    state.audioUnsubscribe();
    state.audioUnsubscribe = null;
  }

  // Process remaining buffer
  if (state.pcmBuffer.length > 0 && state.client) {
    const totalLen = state.pcmBuffer.reduce((sum, arr) => sum + arr.length, 0);
    if (totalLen >= 8000) {
      const combined = new Int16Array(totalLen);
      let offset = 0;
      for (const chunk of state.pcmBuffer) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }
      state.pcmBuffer = [];

      const wavBlob = encodeWAV(combined, 16000);
      try {
        log('残りの音声を処理中…');
        const result = await state.client.transcribeRaw(wavBlob, 'recording.wav');
        handleTranscriptionResult(result);
      } catch (err) {
        log(`最終データの処理エラー: ${err}`, 'error');
      }
    }
  }

  if (state.bridge) {
    await state.bridge.stopMic();
  }

  state.isRecording = false;
  state.pcmBuffer = [];

  log('録音を停止しました。', 'info');
  render();
}

// ---- File Upload ----
async function handleFileUpload(file: File) {
  if (!state.client || !state.serverConnected) {
    log('まずサーバーに接続してください。', 'warn');
    return;
  }

  log(`ファイルをアップロード中: ${file.name} (${(file.size / 1024 / 1024).toFixed(2)} MB)`);
  state.isProcessing = true;
  render();

  try {
    const result = await state.client.transcribe(file, file.name, true);
    handleTranscriptionResult(result);
    log(`完了！処理時間: ${result.elapsed_seconds}秒`, 'success');
  } catch (err) {
    log(`アップロードエラー: ${err}`, 'error');
  } finally {
    state.isProcessing = false;
    render();
  }
}

// ---- Handle Results ----
function handleTranscriptionResult(result: TranscriptionResult) {
  if (!result.text && (!result.chunks || result.chunks.length === 0)) {
    log('音声が検出されませんでした。', 'warn');
    return;
  }

  // Add chunks to history
  if (result.chunks && result.chunks.length > 0) {
    state.transcriptHistory.push(...result.chunks);
  } else if (result.text) {
    state.transcriptHistory.push({
      text: result.text,
      speaker_id: undefined,
      timestamp: undefined,
    });
  }

  // Update subtitle on glasses
  const latestText = result.text || result.chunks?.map((c) => c.text).join(' ') || '';
  if (latestText) {
    state.currentSubtitle = latestText;

    if (state.bridge) {
      state.bridge.updateSubtitle(latestText);
    }
  }

  log(`テキスト: "${latestText.slice(0, 60)}${latestText.length > 60 ? '…' : ''}"`, 'success');
  render();

  // Scroll transcript to bottom
  setTimeout(() => {
    const transcript = document.getElementById('transcript');
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
  }, 50);
}

// ---- Initialization ----
async function init() {
  render();
  log('Even Whisper を起動しました。', 'info');

  // Auto-connect to default server
  state.client = new WhisperClient(state.serverUrl);
  log(`サーバーに接続中: ${state.serverUrl}…`);
  const isHealthy = await state.client.healthCheck();
  state.serverConnected = isHealthy;

  if (isHealthy) {
    log('サーバー接続成功！', 'success');
  } else {
    log('サーバーが見つかりません。サーバーを起動してから接続してください。', 'warn');
  }

  // Initialize bridge
  try {
    state.bridge = await createBridge();
    state.glassesConnected = true;

    if (state.bridge.isReal) {
      await state.bridge.createUI();
      log('Even Realities G2 に接続しました！', 'success');
    } else {
      log('ブラウザシミュレーションモード（マイクはブラウザAPIを使用）', 'info');
    }
  } catch (err) {
    log(`ブリッジ初期化エラー: ${err}`, 'warn');
  }

  render();
}

// ---- Start ----
init();
