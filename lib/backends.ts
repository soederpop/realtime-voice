/**
 * Central config for the three model backends running on `gpu-host` (RTX 6000 Pro).
 * Each speaks the OpenAI HTTP API. Defaults point at localhost; in practice you
 * point them at the box over Tailscale via env vars, e.g.:
 *
 *   LLM_BASE_URL=http://gpu-host:1234/v1  LLM_MODEL=gemma4      # llama.cpp router
 *   STT_BASE_URL=http://gpu-host:8001     STT_MODEL=large-v3    # faster-whisper
 *   TTS_BASE_URL=http://gpu-host:8002     TTS_VOICE=af_heart    # Kokoro
 *
 * (An SSH `-L` tunnel to the same ports works too if Tailscale is unavailable.)
 */

export interface Backends {
  llm: {
    baseURL: string
    model: string
    apiKey: string
  }
  stt: {
    baseURL: string
    model: string
  }
  tts: {
    baseURL: string
    model: string
    voice: string
  }
}

/** HTTP (static + API) and WebSocket ports. WS defaults to HTTP + 1. */
export function serverPorts(env = process.env): { http: number; ws: number } {
  const http = Number(env.PORT ?? 5100)
  return { http, ws: Number(env.WS_PORT ?? http + 1) }
}

export function resolveBackends(env = process.env): Backends {
  return {
    llm: {
      baseURL: env.LLM_BASE_URL ?? 'http://127.0.0.1:8000/v1',
      model: env.LLM_MODEL ?? 'gemma-3-27b-it',
      // vLLM ignores the key but the OpenAI SDK insists one is present.
      apiKey: env.LLM_API_KEY ?? 'local-vllm',
    },
    stt: {
      baseURL: env.STT_BASE_URL ?? 'http://127.0.0.1:8001',
      model: env.STT_MODEL ?? 'large-v3',
    },
    tts: {
      baseURL: env.TTS_BASE_URL ?? 'http://127.0.0.1:8002',
      model: env.TTS_MODEL ?? 'kokoro',
      voice: env.TTS_VOICE ?? 'af_heart',
    },
  }
}

/** The assistant persona. Kept short — this is a voice conversation, not an essay. */
export const SYSTEM_PROMPT =
  env('VOICE_SYSTEM_PROMPT') ??
  [
    'You are a friendly, concise voice assistant having a spoken conversation.',
    'Keep replies short and natural — one to three sentences unless asked for more.',
    'Never use markdown, bullet points, emoji, or code blocks: everything you say is spoken aloud.',
    'Spell out numbers and units the way a person would say them.',
  ].join(' ')

function env(key: string): string | undefined {
  return process.env[key]
}
