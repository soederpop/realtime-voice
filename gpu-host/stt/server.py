"""Minimal OpenAI-compatible STT server backed by faster-whisper (CTranslate2).

Runs on gpu-host at :8001. No torch required. Model loads to CUDA on startup.
Env: STT_WHISPER_MODEL (default large-v3), STT_DEVICE (cuda), STT_COMPUTE (float16).
"""
import os, tempfile
from fastapi import FastAPI, UploadFile, Form
from fastapi.responses import JSONResponse
from faster_whisper import WhisperModel

MODEL_NAME = os.environ.get("STT_WHISPER_MODEL", "large-v3")
DEVICE = os.environ.get("STT_DEVICE", "cuda")
COMPUTE = os.environ.get("STT_COMPUTE", "float16")

app = FastAPI()
whisper = WhisperModel(MODEL_NAME, device=DEVICE, compute_type=COMPUTE)

@app.get("/health")
def health():
    return {"status": "ok", "model": MODEL_NAME}

@app.get("/v1/models")
def models():
    return {"data": [{"id": MODEL_NAME, "object": "model"}]}

@app.post("/v1/audio/transcriptions")
async def transcribe(file: UploadFile, model: str = Form(default=MODEL_NAME),
                     language: str = Form(default=None), prompt: str = Form(default=None),
                     response_format: str = Form(default="json")):
    data = await file.read()
    with tempfile.NamedTemporaryFile(suffix=".wav") as tf:
        tf.write(data); tf.flush()
        segments, _info = whisper.transcribe(
            tf.name, language=language or None, initial_prompt=prompt or None,
            beam_size=1, vad_filter=True)
        text = "".join(s.text for s in segments).strip()
    if response_format == "text":
        return JSONResponse(content=text)
    return {"text": text}
