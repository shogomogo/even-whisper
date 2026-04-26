"""
Even Reality Whisper Backend Server
====================================
FastAPI server that uses kotoba-whisper-v2.2 for Japanese speech recognition.
Provides both REST API and WebSocket endpoints for real-time transcription.
"""

import asyncio
import io
import json
import logging
import os
import tempfile
import time
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, File, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from transformers import pipeline

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# FastAPI App
# ---------------------------------------------------------------------------
app = FastAPI(
    title="Even Reality Whisper API",
    description="Japanese speech-to-text powered by kotoba-whisper-v2.2",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# Model Loading
# ---------------------------------------------------------------------------
MODEL_ID = "kotoba-tech/kotoba-whisper-v2.2"
pipe = None  # lazy-loaded


def get_pipeline():
    """Lazy-load the whisper pipeline (first call takes a while)."""
    global pipe
    if pipe is not None:
        return pipe

    logger.info("Loading model: %s …", MODEL_ID)
    start = time.time()

    # Apple Silicon (MPS) / CUDA / CPU auto-detection
    if torch.cuda.is_available():
        device = "cuda:0"
        torch_dtype = torch.float16
        model_kwargs = {"attn_implementation": "sdpa"}
    elif torch.backends.mps.is_available():
        device = "mps"
        torch_dtype = torch.float32
        model_kwargs = {}
    else:
        device = "cpu"
        torch_dtype = torch.float32
        model_kwargs = {}

    pipe = pipeline(
        "automatic-speech-recognition",
        model=MODEL_ID,
        torch_dtype=torch_dtype,
        device=device,
        model_kwargs=model_kwargs,
        batch_size=8,
        trust_remote_code=True,
    )

    elapsed = time.time() - start
    logger.info("Model loaded in %.1f s on device=%s", elapsed, device)
    return pipe


# ---------------------------------------------------------------------------
# REST Endpoints
# ---------------------------------------------------------------------------
@app.get("/")
async def root():
    return {"status": "ok", "model": MODEL_ID}


@app.get("/health")
async def health():
    return {"status": "healthy", "model_loaded": pipe is not None}


def load_audio_bytes(content: bytes, target_sr: int = 16000) -> np.ndarray:
    """Read audio bytes with soundfile, resample to target_sr if needed."""
    data, sr = sf.read(io.BytesIO(content), dtype="float32")
    # Convert stereo to mono
    if data.ndim > 1:
        data = data.mean(axis=1)
    # Simple resample if sample rates differ
    if sr != target_sr:
        import math
        ratio = target_sr / sr
        new_len = int(math.ceil(len(data) * ratio))
        indices = np.arange(new_len) / ratio
        indices = np.clip(indices.astype(int), 0, len(data) - 1)
        data = data[indices]
    return data


@app.post("/transcribe")
async def transcribe(
    file: UploadFile = File(...),
    chunk_length_s: int = 15,
    add_punctuation: bool = True,
):
    """
    Transcribe an uploaded audio file.
    Accepts WAV, FLAC, OGG (soundfile-supported formats).
    """
    asr = get_pipeline()

    content = await file.read()
    logger.info("Transcribing %s (%.1f KB) …", file.filename, len(content) / 1024)

    try:
        audio_np = load_audio_bytes(content, target_sr=16000)
        logger.info("Audio loaded: %.2f s, %d samples", len(audio_np) / 16000, len(audio_np))

        start = time.time()

        # Pass numpy array + sampling_rate dict to avoid ffmpeg
        result = asr(
            {"raw": audio_np, "sampling_rate": 16000},
            chunk_length_s=chunk_length_s,
            add_punctuation=add_punctuation,
        )

        elapsed = time.time() - start
        logger.info("Transcription done in %.2f s", elapsed)

        # Build a simplified response
        chunks = result.get("chunks", [])
        text = result.get("text", "")
        # If diarization is available, include per-speaker text
        speaker_texts = {}
        for key, val in result.items():
            if key.startswith("text/"):
                speaker_texts[key] = val

        return JSONResponse(
            {
                "text": text,
                "chunks": chunks,
                "speakers": speaker_texts,
                "elapsed_seconds": round(elapsed, 2),
            }
        )
    except Exception as e:
        logger.error("Transcription error: %s", e)
        return JSONResponse({"error": str(e)}, status_code=500)


@app.post("/transcribe/raw")
async def transcribe_raw(
    file: UploadFile = File(...),
    chunk_length_s: int = 15,
):
    """
    Lightweight transcription endpoint (no diarization/punctuation).
    Faster for real-time use cases.
    """
    asr = get_pipeline()

    content = await file.read()
    logger.info("Raw transcribe: %s (%.1f KB)", file.filename, len(content) / 1024)

    try:
        audio_np = load_audio_bytes(content, target_sr=16000)
        logger.info("Audio loaded: %.2f s, %d samples", len(audio_np) / 16000, len(audio_np))

        start = time.time()
        result = asr(
            {"raw": audio_np, "sampling_rate": 16000},
            chunk_length_s=chunk_length_s,
        )
        elapsed = time.time() - start

        text = result.get("text", "")
        chunks = result.get("chunks", [])

        return JSONResponse(
            {
                "text": text,
                "chunks": chunks,
                "elapsed_seconds": round(elapsed, 2),
            }
        )
    except Exception as e:
        logger.error("Transcription error: %s", e)
        return JSONResponse({"error": str(e)}, status_code=500)


# ---------------------------------------------------------------------------
# WebSocket Endpoint (for streaming-like transcription)
# ---------------------------------------------------------------------------
@app.websocket("/ws/transcribe")
async def websocket_transcribe(ws: WebSocket):
    """
    WebSocket endpoint for near-real-time transcription.

    Protocol:
    - Client sends binary audio data (WAV chunks) as binary messages.
    - Server replies with JSON: {"text": "...", "chunks": [...]}
    - Client can send {"type": "ping"} as text to keep alive.
    """
    await ws.accept()
    logger.info("WebSocket client connected")
    asr = get_pipeline()

    try:
        while True:
            message = await ws.receive()

            if "text" in message:
                data = json.loads(message["text"])
                if data.get("type") == "ping":
                    await ws.send_json({"type": "pong"})
                    continue

            if "bytes" in message:
                audio_bytes = message["bytes"]
                logger.info("Received %d bytes of audio", len(audio_bytes))

                try:
                    audio_np = load_audio_bytes(audio_bytes, target_sr=16000)

                    start = time.time()
                    result = asr(
                        {"raw": audio_np, "sampling_rate": 16000},
                        chunk_length_s=15,
                    )
                    elapsed = time.time() - start

                    text = result.get("text", "")
                    chunks = result.get("chunks", [])

                    await ws.send_json(
                        {
                            "type": "transcription",
                            "text": text,
                            "chunks": chunks,
                            "elapsed_seconds": round(elapsed, 2),
                        }
                    )
                except Exception as e:
                    logger.error("WS transcription error: %s", e)
                    await ws.send_json({"type": "error", "message": str(e)})

    except WebSocketDisconnect:
        logger.info("WebSocket client disconnected")
    except Exception as e:
        logger.error("WebSocket error: %s", e)
        await ws.close()


# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------
@app.on_event("startup")
async def startup_event():
    """Pre-load the model on server startup."""
    logger.info("Pre-loading ASR model …")
    # Run model loading in a thread so it doesn't block the event loop
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, get_pipeline)
    logger.info("Server ready!")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    uvicorn.run(
        "server:app",
        host="0.0.0.0",
        port=8000,
        reload=False,
        log_level="info",
    )
