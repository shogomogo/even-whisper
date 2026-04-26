# Even Whisper 🕶️🎙️

**Even Realities G2 × kotoba-whisper-v2.2 — リアルタイム日本語字幕アプリ**

Even Realitiesのスマートグラスで話し言葉をリアルタイムに文字起こしし、視界に字幕として表示するアプリケーションです。

## アーキテクチャ

```
┌─────────────────────┐     HTTP/WS      ┌─────────────────────────┐
│   Even Realities G2  │  ◄──────────►   │  Python Backend (Mac)     │
│   (glasses-app)      │                 │  FastAPI + kotoba-whisper │
│                      │                 │                           │
│  ● マイク音声取得     │   POST /transcribe  │  ● 音声認識 (ASR)        │
│  ● 字幕表示          │   WS /ws/transcribe │  ● 話者分離              │
│  ● タッチ操作        │                 │  ● 句読点追加            │
└─────────────────────┘                 └─────────────────────────┘
```

## セットアップ

### 1. バックエンド（Pythonサーバー）

```bash
cd backend

# 仮想環境の作成
python3 -m venv venv
source venv/bin/activate

# 依存関係のインストール
pip install -r requirements.txt

# サーバー起動（初回はモデルダウンロードに数分かかります）
python server.py
```

サーバーが `http://localhost:8000` で起動します。

### 2. フロントエンド（グラスアプリ / ブラウザシミュレーション）

```bash
cd glasses-app

# 依存関係のインストール
npm install

# 開発サーバー起動
npm run dev
```

ブラウザで `http://localhost:5173` を開くとシミュレーションモードで動作します。

## 使い方

1. バックエンドサーバーを起動する
2. フロントエンドを起動し、ブラウザで開く
3. 「接続テスト」ボタンでサーバー接続を確認
4. 「🎙️ 録音スタート」で音声認識開始
5. 日本語で話すと、3秒ごとにサーバーに送信され、字幕が表示される

### ファイルアップロード

「📁 ファイルをアップロード」ボタンから、既存の音声ファイルを文字起こしすることもできます（WAV, MP3, FLAC, OGG, WebM 対応）。

## プロジェクト構成

```
even-reality-whisper/
├── backend/
│   ├── server.py              # FastAPI サーバー
│   └── requirements.txt       # Python 依存関係
├── glasses-app/
│   ├── src/
│   │   ├── main.ts            # メインアプリケーション
│   │   ├── bridge.ts          # Even Hub SDK ブリッジ
│   │   ├── whisper-client.ts  # Whisper API クライアント
│   │   └── style.css          # デザインシステム
│   ├── index.html
│   └── package.json
└── README.md
```

## 技術スタック

- **フロントエンド**: TypeScript + Vite + Even Hub SDK
- **バックエンド**: Python + FastAPI + kotoba-whisper-v2.2
- **通信**: REST API + WebSocket
- **デバイス**: Even Realities G2 Smart Glasses

## ライセンス

MIT
