#!/usr/bin/env bash
# (Re)start the STT + TTS servers in detached tmux sessions on gpu-host.
# tmux keeps them alive across SSH disconnects.
set -euo pipefail
ROOT="$HOME/voice-stack"

tmux kill-session -t stt 2>/dev/null || true
tmux kill-session -t tts 2>/dev/null || true

tmux new-session -d -s stt "cd $ROOT/stt && . .venv/bin/activate && uvicorn server:app --host 0.0.0.0 --port 8001 2>&1 | tee server.log"
tmux new-session -d -s tts "cd $ROOT/tts && . .venv/bin/activate && uvicorn server:app --host 0.0.0.0 --port 8002 2>&1 | tee server.log"

echo "started stt(:8001) + tts(:8002). tmux ls:"
tmux ls
