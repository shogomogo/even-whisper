"""
Even Whisper Backend Server — v2 (MLX Ultra-Fast)
===================================================
FastAPI server using mlx-whisper for ultra-fast Japanese speech recognition
on Apple Silicon. ~5-10x faster than PyTorch MPS.
"""

import asyncio
import io
import json
import logging
import time

import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# FastAPI App
# ---------------------------------------------------------------------------
app = FastAPI(
    title="Even Whisper API (MLX)",
    description="Ultra-fast Japanese speech-to-text powered by mlx-whisper",
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# Model Config
# ---------------------------------------------------------------------------
# whisper-large-v3-turbo: high accuracy + fast inference
MLX_MODEL = "mlx-community/whisper-large-v3-turbo"
_model_ready = False


def warm_up_model():
    """Pre-load the MLX Whisper model (first call downloads & compiles)."""
    global _model_ready
    import mlx_whisper

    logger.info("Warming up MLX model: %s …", MLX_MODEL)
    start = time.time()

    # Transcribe 1 second of silence to trigger model download & compilation
    silence = np.zeros(16000, dtype=np.float32)
    mlx_whisper.transcribe(
        silence,
        path_or_hf_repo=MLX_MODEL,
        language="ja",
        verbose=False,
    )

    elapsed = time.time() - start
    logger.info("Model ready in %.1f s", elapsed)
    _model_ready = True


# ---------------------------------------------------------------------------
# Audio Helpers
# ---------------------------------------------------------------------------
def load_audio_bytes(content: bytes, target_sr: int = 16000) -> np.ndarray:
    """Read audio bytes with soundfile, resample to target_sr if needed."""
    data, sr = sf.read(io.BytesIO(content), dtype="float32")
    # Stereo → mono
    if data.ndim > 1:
        data = data.mean(axis=1)
    # Resample if needed
    if sr != target_sr:
        import math
        ratio = target_sr / sr
        new_len = int(math.ceil(len(data) * ratio))
        indices = np.arange(new_len) / ratio
        indices = np.clip(indices.astype(int), 0, len(data) - 1)
        data = data[indices]
    return data


def is_silent(audio: np.ndarray, threshold: float = 0.01) -> bool:
    """Simple VAD: check if audio is mostly silence."""
    rms = np.sqrt(np.mean(audio ** 2))
    return rms < threshold


# ---------------------------------------------------------------------------
# REST Endpoints
# ---------------------------------------------------------------------------
@app.get("/")
async def root():
    return {"status": "ok", "model": MLX_MODEL, "engine": "mlx-whisper"}


@app.get("/health")
async def health():
    return {"status": "healthy", "model_loaded": _model_ready, "engine": "mlx"}


@app.post("/transcribe")
async def transcribe(
    file: UploadFile = File(...),
):
    """
    Full transcription with word-level timestamps.
    """
    import mlx_whisper

    content = await file.read()
    logger.info("Transcribing %s (%.1f KB) …", file.filename, len(content) / 1024)

    try:
        audio_np = load_audio_bytes(content, target_sr=16000)
        duration = len(audio_np) / 16000
        logger.info("Audio: %.2f s, %d samples", duration, len(audio_np))

        start = time.time()
        result = mlx_whisper.transcribe(
            audio_np,
            path_or_hf_repo=MLX_MODEL,
            language="ja",
            word_timestamps=True,
            condition_on_previous_text=True,
            verbose=False,
        )
        elapsed = time.time() - start

        text = result.get("text", "").strip()
        segments = result.get("segments", [])
        logger.info("Done in %.2f s (%.1fx realtime)", elapsed, duration / max(elapsed, 0.001))

        return JSONResponse({
            "text": text,
            "chunks": [
                {
                    "text": seg.get("text", "").strip(),
                    "timestamp": [seg.get("start", 0), seg.get("end", 0)],
                }
                for seg in segments
            ],
            "elapsed_seconds": round(elapsed, 3),
            "realtime_factor": round(duration / max(elapsed, 0.001), 1),
        })
    except Exception as e:
        logger.error("Transcription error: %s", e, exc_info=True)
        return JSONResponse({"error": str(e)}, status_code=500)


@app.post("/transcribe/raw")
async def transcribe_raw(
    file: UploadFile = File(...),
):
    """
    Ultra-fast lightweight transcription for real-time use.
    Skips silent audio, no word timestamps.
    """
    import mlx_whisper

    content = await file.read()

    try:
        audio_np = load_audio_bytes(content, target_sr=16000)
        duration = len(audio_np) / 16000

        # Skip if mostly silence
        if is_silent(audio_np):
            return JSONResponse({
                "text": "",
                "chunks": [],
                "elapsed_seconds": 0,
                "skipped": True,
            })

        start = time.time()
        result = mlx_whisper.transcribe(
            audio_np,
            path_or_hf_repo=MLX_MODEL,
            language="ja",
            condition_on_previous_text=False,  # Faster, no context dependency
            verbose=False,
        )
        elapsed = time.time() - start

        text = result.get("text", "").strip()
        segments = result.get("segments", [])

        logger.info(
            "Raw: %.2fs audio → %.3fs inference (%.1fx RT) → \"%s\"",
            duration, elapsed, duration / max(elapsed, 0.001),
            text[:50],
        )

        return JSONResponse({
            "text": text,
            "chunks": [
                {
                    "text": seg.get("text", "").strip(),
                    "timestamp": [seg.get("start", 0), seg.get("end", 0)],
                }
                for seg in segments
            ],
            "elapsed_seconds": round(elapsed, 3),
            "realtime_factor": round(duration / max(elapsed, 0.001), 1),
        })
    except Exception as e:
        logger.error("Transcription error: %s", e, exc_info=True)
        return JSONResponse({"error": str(e)}, status_code=500)


# ---------------------------------------------------------------------------
# WebSocket Endpoint
# ---------------------------------------------------------------------------
@app.websocket("/ws/transcribe")
async def websocket_transcribe(ws: WebSocket):
    """
    WebSocket endpoint for near-real-time transcription.
    Client sends WAV chunks as binary, server replies with JSON.
    """
    import mlx_whisper

    await ws.accept()
    logger.info("WebSocket client connected")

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

                try:
                    audio_np = load_audio_bytes(audio_bytes, target_sr=16000)

                    if is_silent(audio_np):
                        await ws.send_json({"type": "silence"})
                        continue

                    start = time.time()
                    result = mlx_whisper.transcribe(
                        audio_np,
                        path_or_hf_repo=MLX_MODEL,
                        language="ja",
                        condition_on_previous_text=False,
                        verbose=False,
                    )
                    elapsed = time.time() - start

                    text = result.get("text", "").strip()
                    segments = result.get("segments", [])

                    await ws.send_json({
                        "type": "transcription",
                        "text": text,
                        "chunks": [
                            {
                                "text": seg.get("text", "").strip(),
                                "timestamp": [seg.get("start", 0), seg.get("end", 0)],
                            }
                            for seg in segments
                        ],
                        "elapsed_seconds": round(elapsed, 3),
                    })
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
    """Pre-load the MLX model on server startup."""
    logger.info("Pre-loading MLX Whisper model …")
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, warm_up_model)
    logger.info("Server ready! (MLX engine)")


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
