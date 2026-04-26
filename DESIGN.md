# Even Whisper — システム設計書

> Even Realities G2 × kotoba-whisper-v2.2 によるリアルタイム日本語字幕システム

---

## 1. 全体アーキテクチャ

```
┌─────────────────────────────────────────────────────────────────┐
│                         ユーザーの環境                            │
│                                                                   │
│  ┌───────────────┐   Bluetooth   ┌───────────────────────────┐  │
│  │  Even G2 グラス │◄────────────►│  スマートフォン            │  │
│  │               │               │  Even App (WebView ホスト) │  │
│  │ ● 字幕を表示   │               │                            │  │
│  │ ● マイク録音   │               │  ┌─────────────────────┐  │  │
│  └───────────────┘               │  │  glasses-app         │  │  │
│                                  │  │  (Vite + TypeScript)  │  │  │
│                                  │  │                        │  │  │
│                                  │  │  bridge.ts            │  │  │
│                                  │  │  whisper-client.ts    │  │  │
│                                  │  │  main.ts              │  │  │
│                                  │  └──────────┬────────────┘  │  │
│                                  └─────────────┼───────────────┘  │
│                                                │ Wi-Fi            │
│                                                │ HTTP POST        │
│                                                ▼                  │
│                          ┌─────────────────────────────────────┐  │
│                          │  Mac (バックエンドサーバー)           │  │
│                          │                                      │  │
│                          │  server.py (FastAPI / port 8000)    │  │
│                          │  ┌──────────────────────────────┐  │  │
│                          │  │ kotoba-whisper-v2.2           │  │  │
│                          │  │ Apple Silicon MPS で推論      │  │  │
│                          │  └──────────────────────────────┘  │  │
│                          └─────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

---

## 2. データフロー（録音 → 字幕表示まで）

```
[G2 マイク]
    │ PCM 音声データ (16kHz, mono, Int16)
    │ SDK の audioControl(true) で取得開始
    ▼
[bridge.ts / onAudioData]
    │ Uint8Array として受け取る
    │ 3秒分をバッファリング
    ▼
[main.ts / recordingInterval]
    │ Int16Array に変換
    │ encodeWAV() で WAV ファイルに変換
    ▼
[whisper-client.ts / transcribeRaw()]
    │ HTTP POST /transcribe/raw
    │ multipart/form-data (audio/wav)
    ▼
[server.py / transcribe_raw endpoint]
    │ soundfile で numpy 配列に変換 (ffmpeg 不要)
    │ kotoba-whisper-v2.2 パイプラインに渡す
    │ MPS (Apple Silicon GPU) で推論
    ▼
[server.py → JSON レスポンス]
    │ { "text": "...", "chunks": [...], "elapsed_seconds": 1.2 }
    ▼
[main.ts / handleTranscriptionResult]
    │ 字幕テキストを state に保存
    │ bridge.updateSubtitle(text) を呼ぶ
    ▼
[bridge.ts / updateSubtitle]
    │ textContainerUpgrade() を SDK 経由で呼び出し
    ▼
[G2 グラス ディスプレイ]
    　 字幕テキストが視界に表示される ✅
```

---

## 3. コンポーネント詳細

### 3-1. `bridge.ts` — グラス通信レイヤー

グラス（Even Hub SDK）とブラウザ（開発用）の両方に対応する抽象レイヤー。

```
createBridge()
    │
    ├─ waitForEvenAppBridge() を 3秒タイムアウトで試みる
    │
    ├─ [成功] Even Hub WebView 内 → RealBridge
    │       ・audioControl(true/false) でマイク制御
    │       ・onEvenHubEvent() で PCM データ受信
    │       ・textContainerUpgrade() で字幕更新
    │       ・createStartUpPageContainer() でUI初期化
    │
    └─ [タイムアウト] ブラウザ → MockBridge
            ・navigator.mediaDevices.getUserMedia() でマイク
            ・ScriptProcessorNode で PCM データ取得
            ・字幕更新はコンソールログのみ
```

**注意:** `createStartUpPageContainer()` は `audioControl()` より先に必ず呼ぶ必要がある（SDK の前提条件）。

### 3-2. `whisper-client.ts` — AI API クライアント

```typescript
// REST クライアント（ファイルアップロード）
class WhisperClient {
    healthCheck()    // GET /health でサーバー死活確認
    transcribe()     // POST /transcribe (話者分離 + 句読点付き)
    transcribeRaw()  // POST /transcribe/raw (軽量・高速・リアルタイム用)
}

// WAV エンコーダー
encodeWAV(pcmData: Int16Array, sampleRate: number): Blob
// Int16 PCM → 44バイトヘッダー付き WAV ファイルに変換
```

### 3-3. `server.py` — AI 推論バックエンド

| エンドポイント | 用途 | 処理内容 |
|---|---|---|
| `GET /health` | 死活確認 | モデルロード状況を返す |
| `POST /transcribe` | ファイルアップロード | 話者分離・句読点付き完全版 |
| `POST /transcribe/raw` | リアルタイム録音 | 高速・軽量版（話者分離なし） |
| `WS /ws/transcribe` | WebSocket (将来用) | ストリーミング文字起こし |

**音声の読み込み:**
- `soundfile` ライブラリで WAV を numpy 配列に変換（ffmpeg 不要）
- ステレオ → モノラル変換
- サンプルレートが16kHzでない場合は線形補間でリサンプリング

**推論デバイスの自動選択:**
```python
CUDA が使えれば → GPU (float16)
Mac の MPS が使えれば → Apple Silicon GPU (float32)  ← 現在の環境
どちらでもなければ → CPU (float32)
```

### 3-4. `main.ts` — アプリケーション本体

**状態管理:**
```typescript
interface AppState {
    bridge: GlassesBridge | null     // グラス通信
    client: WhisperClient | null     // AI サーバー
    serverUrl: string                // バックエンド URL
    serverConnected: boolean         // サーバー接続状態
    isRecording: boolean             // 録音中フラグ
    pcmBuffer: Int16Array[]          // 音声バッファ
    transcriptHistory: Chunk[]       // 文字起こし履歴
    currentSubtitle: string          // 現在の字幕
}
```

**録音ループ:**
```
startRecording()
    → bridge.startMic()
    → bridge.onAudioData() で PCM をバッファに蓄積
    → setInterval(3000ms) で定期的に送信
        → WAV にエンコード
        → POST /transcribe/raw
        → 結果を字幕として表示
stopRecording()
    → 残りバッファを最終送信
    → bridge.stopMic()
```

---

## 4. ネットワーク構成

```
Mac (サーバー)
├── IP アドレス: 10.0.0.86
├── バックエンド: http://10.0.0.86:8000
└── フロントエンド: http://10.0.0.86:5173

スマートフォン (Even App)
└── 同じ Wi-Fi に接続必須
    └── http://10.0.0.86:5173 をロード → G2 グラスに中継
```

**セキュリティ上の注意:** 現在は開発用につきCORSを全許可（`allow_origins=["*"]`）。本番環境では制限が必要。

---

## 5. グラスのUI仕様

```
G2 ディスプレイ: 576 × 288 px (モノクロ)

┌──────────────────────────────────────────────────┐ y=0
│                                                  │
│                                                  │
│                                                  │
│                                                  │
│                                                  │ y=180
├──────────────────────────────────────────────────┤
│ [字幕テキストコンテナ]                             │
│ xPosition: 10, width: 556, height: 100           │
│ paddingLength: 8, borderRadius: 3                │
└──────────────────────────────────────────────────┘ y=288
```

テキストコンテナは下段 1/3 に配置し、字幕が自然な視野に収まるようにしている。

---

## 6. 現状の制限事項・既知の問題

| 問題 | 原因 | 対策 |
|---|---|---|
| 3秒ごとのバッチ処理 | リアルタイムではなく定期送信 | WebSocket ストリーミングに移行 |
| 文の途切れ | 3秒で切り捨て | VAD（音声区間検出）の導入 |
| 推論遅延 1〜3秒 | MPS での Whisper large モデル | whisper-small や MLX 量子化モデルに変更 |
| Wi-Fi 必須 | HTTP 通信のため | グラス内でのオンデバイス推論（将来） |
| ffmpeg なし | soundfile で代替中 | WAV のみ対応（MP3等は未対応） |

---

## 7. 今後の拡張案

```
短期
├── VAD（音声区間検出）で文の切れ目に合わせて送信
├── より軽量なモデル（kotoba-whisper-small 等）
└── 表示フォントサイズ・位置の調整

中期
├── WebSocket ストリーミングでリアルタイム性向上
├── 話者分離の有効化（POST /transcribe エンドポイント）
└── Even Hub Developer Portal への正式登録

長期
└── Apple Silicon の Neural Engine を使った
    オンデバイス推論（グラスだけで完結）
```

---

## 8. 起動コマンド一覧

```bash
# バックエンド
cd ~/even-reality-whisper/backend
source venv/bin/activate
python server.py
# → http://0.0.0.0:8000

# フロントエンド（ネットワーク公開）
cd ~/even-reality-whisper/glasses-app
npm run dev -- --host 0.0.0.0 --port 5173
# → http://10.0.0.86:5173

# G2 用 QR コード生成
npx @evenrealities/evenhub-cli qr --url "http://10.0.0.86:5173"

# .ehpk パッケージング（ストア配布用）
npm run build
npx @evenrealities/evenhub-cli pack app.json dist
```
