#!/usr/bin/env bash
# One-time provisioning of the STT + TTS backends on gpu-host.
# Assumes: python3.12, uv (~/.local/bin), ffmpeg, curl. No sudo required.
# The LLM (gemma-4) is served separately by the existing llama-server router on :1234.
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
ROOT="$HOME/voice-stack"

echo "== STT: faster-whisper (CTranslate2, no torch) =="
mkdir -p "$ROOT/stt"
cp "$(dirname "$0")/stt/server.py" "$ROOT/stt/server.py"
uv venv --python 3.12 "$ROOT/stt/.venv"
source "$ROOT/stt/.venv/bin/activate"
uv pip install faster-whisper fastapi "uvicorn[standard]" python-multipart
python -c 'from faster_whisper import WhisperModel; WhisperModel("large-v3", device="cuda", compute_type="float16"); print("whisper large-v3 ready")'
deactivate

echo "== TTS: Kokoro (onnx, CPU) + pip-only espeak-ng =="
mkdir -p "$ROOT/tts"
cp "$(dirname "$0")/tts/server.py" "$ROOT/tts/server.py"
cd "$ROOT/tts"
[ -f kokoro-v1.0.onnx ] || curl -sL -o kokoro-v1.0.onnx https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
[ -f voices-v1.0.bin ]  || curl -sL -o voices-v1.0.bin  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
uv venv --python 3.12 "$ROOT/tts/.venv"
source "$ROOT/tts/.venv/bin/activate"
uv pip install kokoro-onnx soundfile espeakng-loader fastapi "uvicorn[standard]"
deactivate

echo "== done. start with: bash $(dirname "$0")/start.sh =="
