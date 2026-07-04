import { z } from 'zod'
import { Client, RestClient } from 'luca/client'
import { ClientStateSchema, ClientOptionsSchema } from 'luca'
import { pcm16ToWav } from '../lib/audio'

declare module 'luca/client' {
  interface AvailableClients {
    stt: typeof Stt
  }
}

export const SttStateSchema = ClientStateSchema.extend({
  requestCount: z.number().default(0).describe('Total number of transcription requests made'),
})
export type SttState = z.infer<typeof SttStateSchema>

export const SttOptionsSchema = ClientOptionsSchema.extend({
  baseURL: z
    .string()
    .optional()
    .describe('Base URL of an OpenAI-compatible STT server (default http://127.0.0.1:8001)'),
  model: z.string().default('whisper-1').describe('Model name the STT server expects'),
})
export type SttOptions = z.infer<typeof SttOptionsSchema>

export interface TranscribeOptions {
  /** Sample rate of the supplied PCM. Defaults to 16 kHz. */
  sampleRate?: number
  /** BCP-47 language hint (e.g. "en"). Omit for auto-detect. */
  language?: string
  /** Optional biasing prompt (proper nouns, jargon). */
  prompt?: string
}

/**
 * Speech-to-text client for a local server on `gpu-host` that exposes the
 * OpenAI-compatible `POST /v1/audio/transcriptions` route. This is what
 * faster-whisper-server / speaches / whisper.cpp's server all speak, and it is
 * also how you would front an NVIDIA NeMo parakeet model.
 *
 * We hold raw PCM16 internally; `transcribe()` wraps it in a WAV container and
 * uploads it as multipart form data, then returns the recognized text.
 *
 * @example
 * ```typescript
 * const stt = container.client('stt', { baseURL: 'http://127.0.0.1:8001' })
 * const text = await stt.transcribe(pcmBuffer, { sampleRate: 16000, language: 'en' })
 * ```
 *
 * @extends RestClient
 */
export class Stt extends RestClient<SttState, SttOptions> {
  static override shortcut = 'clients.stt' as const
  static override stability = 'experimental' as const
  static override stateSchema = SttStateSchema
  static override optionsSchema = SttOptionsSchema
  static { Client.register(this, 'stt') }

  /** Verify the STT server is reachable. Most servers expose GET /health. */
  override async connect(): Promise<this> {
    try {
      await this.axios({ method: 'GET', url: '/health' })
    } catch {
      // Some servers have no /health; a models list is a fine liveness probe.
      await this.axios({ method: 'GET', url: '/v1/models' })
    }
    return super.connect()
  }

  /**
   * Transcribe a buffer of raw PCM16 mono audio.
   *
   * @param pcm - Raw little-endian signed 16-bit mono samples.
   * @param options - Sample rate, language hint, biasing prompt.
   * @returns The recognized transcript (trimmed). Empty string if nothing was heard.
   */
  async transcribe(pcm: Uint8Array, options: TranscribeOptions = {}): Promise<string> {
    const sampleRate = options.sampleRate ?? 16_000
    const wav = pcm16ToWav(pcm, sampleRate)

    const form = new FormData()
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav')
    form.append('model', this.options.model ?? 'whisper-1')
    form.append('response_format', 'json')
    if (options.language) form.append('language', options.language)
    if (options.prompt) form.append('prompt', options.prompt)

    const res = await this.axios({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      data: form,
    })

    this.setState({ requestCount: (this.state.get('requestCount') || 0) + 1 })

    const text = typeof res.data === 'string' ? res.data : (res.data?.text ?? '')
    return String(text).trim()
  }
}

export default Stt
