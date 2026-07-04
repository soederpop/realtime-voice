import { z } from 'zod'
import { Client, RestClient } from 'luca/client'
import { ClientStateSchema, ClientOptionsSchema } from 'luca'

declare module 'luca/client' {
  interface AvailableClients {
    speech: typeof Speech
  }
}

export const SpeechStateSchema = ClientStateSchema.extend({
  requestCount: z.number().default(0).describe('Total number of synthesis requests made'),
})
export type SpeechState = z.infer<typeof SpeechStateSchema>

export const SpeechOptionsSchema = ClientOptionsSchema.extend({
  baseURL: z
    .string()
    .optional()
    .describe('Base URL of an OpenAI-compatible speech server (default http://127.0.0.1:8002)'),
  model: z.string().default('kokoro').describe('Model name the speech server expects'),
  voice: z.string().default('af_heart').describe('Default voice id'),
})
export type SpeechOptions = z.infer<typeof SpeechOptionsSchema>

export interface SynthesizeOptions {
  voice?: string
  speed?: number
}

/**
 * Text-to-speech client for any server exposing the OpenAI-compatible
 * `POST /v1/audio/speech` route. On `gpu-host` this is a Kokoro server; the same
 * client works against OpenAI's TTS or any drop-in (kokoro-fastapi, etc.).
 *
 * `synthesize()` requests WAV and returns the raw bytes; the pipeline strips the
 * header to PCM for the browser.
 *
 * @example
 * ```typescript
 * const tts = container.client('speech', { baseURL: 'http://127.0.0.1:8002' })
 * const wav = await tts.synthesize('Hello there', { voice: 'af_heart' })
 * ```
 *
 * @extends RestClient
 */
export class Speech extends RestClient<SpeechState, SpeechOptions> {
  static override shortcut = 'clients.speech' as const
  static override stability = 'experimental' as const
  static override stateSchema = SpeechStateSchema
  static override optionsSchema = SpeechOptionsSchema
  static { Client.register(this, 'speech') }

  /** Verify the speech server is reachable (most expose GET /health). */
  override async connect(): Promise<this> {
    await this.axios({ method: 'GET', url: '/health' })
    return super.connect()
  }

  /**
   * Synthesize speech from text.
   *
   * @param text - The text to speak.
   * @param options - Voice id and speaking rate.
   * @returns WAV audio as a Buffer.
   */
  async synthesize(text: string, options: SynthesizeOptions = {}): Promise<Buffer> {
    const res = await this.axios({
      method: 'POST',
      url: '/v1/audio/speech',
      data: {
        model: this.options.model ?? 'kokoro',
        input: text,
        voice: options.voice ?? this.options.voice ?? 'af_heart',
        response_format: 'wav',
        speed: options.speed ?? 1.0,
      },
      responseType: 'arraybuffer',
    })
    this.setState({ requestCount: (this.state.get('requestCount') || 0) + 1 })
    return Buffer.from(res.data)
  }
}

export default Speech
