/**
 * Wire protocol for the realtime voice pipeline.
 *
 * Everything travels as JSON over the WebSocket (Luca's ws server JSON-stringifies
 * all outbound frames, so raw binary is not an option without dropping to the raw
 * `wss` getter). Audio therefore rides as base64-encoded 16-bit little-endian PCM
 * inside JSON events — the same framing the OpenAI Realtime API uses. Bandwidth
 * overhead is ~33%, which is nothing for 16 kHz mono.
 *
 * Full-duplex: the browser runs VAD locally and only streams audio while the user
 * is speaking. `speech_start` doubles as the barge-in signal — if the server is
 * mid-response when it arrives, it cancels the in-flight LLM + TTS.
 */

/** Audio format used in both directions. Mono, 16-bit signed PCM. */
export const INPUT_SAMPLE_RATE = 16_000 // what the browser captures / STT expects

/** High-level session state, mirrored to the client for UI (the orb). */
export type SessionState = 'idle' | 'listening' | 'thinking' | 'speaking'

// ---------------------------------------------------------------------------
// Client → Server
// ---------------------------------------------------------------------------

export type ClientMessage =
  /** First frame after connect. Announces the client's capture sample rate. */
  | { type: 'hello'; sampleRate?: number }
  /** VAD onset. Also the barge-in trigger while the assistant is speaking. */
  | { type: 'speech_start' }
  /** A chunk of captured audio (base64 PCM16 mono at `sampleRate`). */
  | { type: 'audio'; pcm: string }
  /** VAD offset — the utterance is complete, run the pipeline. */
  | { type: 'speech_end' }
  /** Typed text input instead of speech (skips STT). */
  | { type: 'text'; text: string }
  /** Explicit "stop talking" from the user (button, not VAD). */
  | { type: 'cancel' }

// ---------------------------------------------------------------------------
// Server → Client
// ---------------------------------------------------------------------------

export type ServerMessage =
  /** Handshake ack. */
  | { type: 'ready'; session: string }
  /** STT result. `final: false` is a partial (reserved for streaming STT). */
  | { type: 'transcript'; text: string; final: boolean }
  /** Streaming LLM text delta (for captions). */
  | { type: 'assistant_text'; delta: string }
  /** A chunk of synthesized speech (base64 PCM16 mono). Each chunk carries its
   *  own sample rate because the TTS server picks it (often 24 kHz). */
  | { type: 'audio_chunk'; pcm: string; seq: number; sampleRate: number }
  /** No more audio for this turn. */
  | { type: 'audio_end' }
  /** Barge-in acknowledged — client should flush its playback buffer NOW. */
  | { type: 'interrupted' }
  /** UI state hint. */
  | { type: 'state'; state: SessionState }
  | { type: 'error'; message: string }

// ---------------------------------------------------------------------------
// Helpers (isomorphic — used server-side; the browser has its own copies)
// ---------------------------------------------------------------------------

/** Encode a Buffer/Uint8Array of PCM bytes to base64. */
export function pcmToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

/** Decode base64 PCM back to a Buffer. */
export function base64ToPcm(b64: string): Buffer {
  return Buffer.from(b64, 'base64')
}

/**
 * Split a growing text stream into complete sentences so we can start TTS on the
 * first sentence while the LLM is still generating the rest. Returns the finished
 * sentences and whatever tail has not yet hit a terminator.
 */
export function drainSentences(buffer: string): { sentences: string[]; rest: string } {
  const sentences: string[] = []
  // Break after . ! ? … or a newline, keeping the terminator.
  const re = /[^.!?…\n]*[.!?…\n]+/g
  let lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(buffer))) {
    const s = m[0].trim()
    if (s) sentences.push(s)
    lastIndex = re.lastIndex
  }
  return { sentences, rest: buffer.slice(lastIndex) }
}
