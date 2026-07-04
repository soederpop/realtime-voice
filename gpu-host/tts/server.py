"""OpenAI-compatible /v1/audio/speech server backed by Kokoro (onnx, CPU).

Runs on gpu-host at :8002. Phonemization uses espeak-ng shipped via the
espeakng-loader wheel (no apt / sudo needed). Model files (kokoro-v1.0.onnx,
voices-v1.0.bin) live next to this file. Env: KOKORO_VOICE (default af_heart).
"""
import io, os, wave
import numpy as np
from fastapi import FastAPI
from fastapi.responses import Response
from pydantic import BaseModel
from kokoro_onnx import Kokoro, EspeakConfig
import espeakng_loader

HERE = os.path.dirname(__file__)
MODEL = os.path.join(HERE, "kokoro-v1.0.onnx")
VOICES = os.path.join(HERE, "voices-v1.0.bin")
DEFAULT_VOICE = os.environ.get("KOKORO_VOICE", "af_heart")

kokoro = Kokoro(MODEL, VOICES, espeak_config=EspeakConfig(
    lib_path=espeakng_loader.get_library_path(),
    data_path=espeakng_loader.get_data_path()))

app = FastAPI()

class SpeechReq(BaseModel):
    model: str = "kokoro"
    input: str
    voice: str = DEFAULT_VOICE
    response_format: str = "wav"
    speed: float = 1.0

@app.get("/health")
def health():
    return {"status": "ok", "voices": len(kokoro.get_voices())}

@app.post("/v1/audio/speech")
def speech(req: SpeechReq):
    samples, sr = kokoro.create(req.input, voice=req.voice, speed=req.speed, lang="en-us")
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2")
    buf = io.BytesIO()
    w = wave.open(buf, "wb")
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm.tobytes()); w.close()
    return Response(content=buf.getvalue(), media_type="audio/wav")
