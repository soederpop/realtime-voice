# Luca Realtime Voice

A self-hosted, full-duplex speech-to-speech voice assistant built on the
[Luca framework](https://github.com/soederpop/luca). It reimplements the pipeline
behind HuggingFace's `smolagents/hf-realtime-voice` space — but every model runs
locally on **`gpu-host`** (an NVIDIA RTX 6000 Pro Blackwell, 96 GB) instead of HF
Inference Endpoints + Cerebras.

```
browser mic ─PCM16─▶ VAD ─▶ [WebSocket] ─▶ STT ─────▶ LLM (stream) ──▶ TTS ─────▶ audio ─▶ browser
  (silence-gated,          Luca voice     whisper     gemma-4-31B      Kokoro
   barge-in aware)         session        large-v3    (llama.cpp)      (onnx)
```

- **Full-duplex / barge-in.** The browser gates the mic with a VAD and streams
  audio only while you speak. Speaking over the assistant cancels its in-flight
  LLM + TTS instantly.
- **Luca is the orchestrator.** An Express server serves the UI + JSON API; a
  WebSocket server runs one `VoiceSession` state machine per browser tab.
- **The models are just OpenAI-compatible HTTP backends** reached over Tailscale.

Verified working end-to-end: streamed speech → `whisper large-v3` transcript →
`gemma-4-31B` reply → `Kokoro` audio, with clean `listening → thinking → speaking
→ idle` state transitions.

## The three backends on `gpu-host`

All are OpenAI-compatible and bind `0.0.0.0`, so they're reachable directly over
Tailscale (no SSH tunnel needed).

| Role | Server | Port | Model |
|---|---|---|---|
| LLM | `llama-server` model router (`~/llama-router/models.ini`) | `1234` | `gemma4` → gemma-4-31B-it GGUF Q5_K_M |
| STT | faster-whisper + FastAPI shim (`~/voice-stack/stt`) | `8001` | `large-v3` (float16, CUDA) |
| TTS | Kokoro-onnx + FastAPI shim (`~/voice-stack/tts`) | `8002` | `kokoro` v1.0 (54 voices, CPU) |

Simultaneous VRAM: gemma-4-31B ~22 GB + whisper large-v3 ~3 GB + Kokoro (CPU) +
llama.cpp overhead ≈ **~35 GB used, ~62 GB free**. Plenty of headroom.

### Starting / restarting the STT + TTS servers on gpu-host

They run in `tmux` sessions so they survive SSH disconnects:

```sh
ssh you@gpu-host
tmux new-session -d -s stt 'cd ~/voice-stack/stt && . .venv/bin/activate && uvicorn server:app --host 0.0.0.0 --port 8001 2>&1 | tee server.log'
tmux new-session -d -s tts 'cd ~/voice-stack/tts && . .venv/bin/activate && uvicorn server:app --host 0.0.0.0 --port 8002 2>&1 | tee server.log'
```

The LLM router on `:1234` is already a system service; `gemma4` loads on demand
(and evicts after 5 min idle — the first request after a pause takes a few
seconds to reload).

> STT (`faster-whisper`) needs no torch — it uses CTranslate2. Kokoro needs
> espeak-ng for phonemization, provided **without apt** via the `espeakng-loader`
> pip wheel (gpu-host has no passwordless sudo).

## Run the app (from your machine)

```sh
export LLM_BASE_URL=http://gpu-host:1234/v1  LLM_MODEL=gemma4
export STT_BASE_URL=http://gpu-host:8001     STT_MODEL=large-v3
export TTS_BASE_URL=http://gpu-host:8002     TTS_MODEL=kokoro  TTS_VOICE=af_heart

luca doctor   # ✓ all three backends reachable
luca voice    # UI on http://localhost:5100
```

Open http://localhost:5100, click **Start talking**, and just speak. Interrupt
any time — that's the full-duplex path.

## Configuration (env vars)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `5100` | HTTP (UI + API) port |
| `WS_PORT` | `PORT + 1` | WebSocket (audio) port |
| `LLM_BASE_URL` | `http://127.0.0.1:8000/v1` | LLM endpoint (set to `http://gpu-host:1234/v1`) |
| `LLM_MODEL` | `gemma-3-27b-it` | model / alias (set to `gemma4`) |
| `STT_BASE_URL` | `http://127.0.0.1:8001` | whisper server |
| `STT_MODEL` | `large-v3` | whisper model |
| `TTS_BASE_URL` | `http://127.0.0.1:8002` | Kokoro / speech server |
| `TTS_MODEL` | `kokoro` | speech model name |
| `TTS_VOICE` | `af_heart` | Kokoro voice id |
| `VOICE_SYSTEM_PROMPT` | *(built-in)* | assistant persona |

## Layout

```
commands/voice.ts    # `luca voice` — boots Express + WebSocket, wires sessions
commands/doctor.ts   # `luca doctor` — health-checks the three backends
clients/stt.ts       # STT client (OpenAI /v1/audio/transcriptions)
clients/speech.ts    # TTS client (OpenAI /v1/audio/speech)
lib/pipeline.ts      # VoiceSession — the VAD→STT→LLM→TTS state machine + barge-in
lib/protocol.ts      # the JSON/base64-PCM wire protocol
lib/backends.ts      # backend config + system prompt
lib/audio.ts         # WAV <-> PCM16 helpers
endpoints/config.ts  # GET /api/config — client bootstrap
public/              # orb UI, capture worklet, WS client
```

## Design notes

- **Why base64 PCM in JSON, not binary frames?** Luca's WebSocket server
  JSON-stringifies all outbound messages, so raw binary needs the low-level `wss`
  getter. base64-in-JSON (the OpenAI Realtime API convention) keeps the control
  channel and audio in one clean event stream; the ~33% overhead is negligible at
  16 kHz mono.
- **VAD lives in the browser** (energy-gated for v1) to minimize barge-in latency
  and bandwidth. silero-vad (onnxruntime-web) is a drop-in upgrade in `main.js`.
- **Sentence-chunked TTS.** The LLM streams tokens; complete sentences are handed
  to TTS as they finish, so the assistant starts speaking before it has finished
  thinking.
- **Backends are pluggable.** Both `clients/stt.ts` and `clients/speech.ts` speak
  the OpenAI audio API, so swapping whisper→parakeet or Kokoro→any TTS is a config
  change, not a code change.

## Not yet done (phase 2)

- silero-vad in the browser instead of the energy gate
- word-level streaming STT (partial transcripts) rather than utterance-at-a-time
- LLM tool calls (web search, camera snapshot) as in the original space
- swap gemma-4-31B for any other GGUF your llama.cpp router serves
- auth / queue / rate-limiting (this build is single-user by design)
```
