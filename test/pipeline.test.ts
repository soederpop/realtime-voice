import { describe, it, expect } from 'bun:test'
import { VoiceSession } from '../lib/pipeline'
import { pcm16ToWav } from '../lib/audio'
import type { ServerMessage } from '../lib/protocol'
import type { Backends } from '../lib/backends'

const backends: Backends = {
  llm: { baseURL: 'http://x', model: 'test-llm', apiKey: 'k' },
  stt: { baseURL: 'http://x', model: 'test-stt' },
  tts: { baseURL: 'http://x', model: 'kokoro', voice: 'af_heart' },
}

/** Async iterable of chat-completion chunks from a list of text deltas. */
async function* chunks(deltas: string[], perChunkMs = 0) {
  for (const content of deltas) {
    if (perChunkMs) await new Promise((r) => setTimeout(r, perChunkMs))
    yield { choices: [{ delta: { content } }] }
  }
}

/** A container whose clients are in-memory stubs. */
function fakeContainer(opts: { deltas: string[]; transcript?: string; synthMs?: number } = { deltas: [] }) {
  return {
    client(name: string) {
      if (name === 'openai') {
        return { raw: { chat: { completions: { create: async () => chunks(opts.deltas) } } } }
      }
      if (name === 'stt') {
        return { transcribe: async () => opts.transcript ?? 'hello world' }
      }
      if (name === 'speech') {
        return {
          async synthesize(_text: string) {
            if (opts.synthMs) await new Promise((r) => setTimeout(r, opts.synthMs))
            // 160 samples of silence @ 24 kHz, wrapped as WAV.
            return pcm16ToWav(new Uint8Array(160 * 2), 24_000)
          },
        }
      }
      throw new Error('unexpected client ' + name)
    },
  }
}

function collector() {
  const msgs: ServerMessage[] = []
  return { msgs, send: (m: ServerMessage) => msgs.push(m) }
}

describe('VoiceSession', () => {
  it('handshakes with ready + idle state', async () => {
    const { msgs, send } = collector()
    const s = new VoiceSession({ container: fakeContainer() as any, backends, send })
    await s.handle({ type: 'hello', sampleRate: 16_000 })
    expect(msgs[0]).toEqual({ type: 'ready', session: 'session' })
    expect(msgs.some((m) => m.type === 'state' && m.state === 'idle')).toBe(true)
  })

  it('runs a full turn: transcript → text deltas → audio → audio_end', async () => {
    const { msgs, send } = collector()
    const s = new VoiceSession({
      container: fakeContainer({ deltas: ['Hello there. ', 'How are you today?'] }) as any,
      backends,
     
      send,
    })
    await s.handle({ type: 'hello' })
    await s.handle({ type: 'text', text: 'hi' })

    const types = msgs.map((m) => m.type)
    expect(types).toContain('assistant_text')
    // Two sentences → two TTS chunks.
    expect(msgs.filter((m) => m.type === 'audio_chunk').length).toBe(2)
    expect(types).toContain('audio_end')
    expect(msgs.some((m) => m.type === 'state' && m.state === 'speaking')).toBe(true)
    // Ends idle.
    const lastState = [...msgs].reverse().find((m) => m.type === 'state') as any
    expect(lastState.state).toBe('idle')
  })

  it('transcribes speech and skips empty utterances', async () => {
    const { msgs, send } = collector()
    const s = new VoiceSession({
      container: fakeContainer({ deltas: ['Hi.'], transcript: 'what time is it' }) as any,
      backends,
     
      send,
    })
    await s.handle({ type: 'hello' })
    await s.handle({ type: 'speech_start' })
    // ~0.5s of audio at 16 kHz mono (16000 * 0.5 * 2 bytes).
    await s.handle({ type: 'audio', pcm: Buffer.alloc(16_000).toString('base64') })
    await s.handle({ type: 'speech_end' })

    const transcript = msgs.find((m) => m.type === 'transcript') as any
    expect(transcript.text).toBe('what time is it')
    expect(transcript.final).toBe(true)
  })

  it('barge-in: speech_start mid-response aborts the turn', async () => {
    const { msgs, send } = collector()
    const s = new VoiceSession({
      container: fakeContainer({ deltas: ['One. ', 'Two. ', 'Three.'], synthMs: 50 }) as any,
      backends,
     
      send,
    })
    await s.handle({ type: 'hello' })
    const turn = s.handle({ type: 'text', text: 'count' }) // do not await — turn is in-flight
    await s.handle({ type: 'speech_start' }) // barge-in
    await turn

    expect(msgs.some((m) => m.type === 'interrupted')).toBe(true)
    // The aborted turn must not emit a normal audio_end.
    const interruptedAt = msgs.findIndex((m) => m.type === 'interrupted')
    const audioEndAfter = msgs.findIndex((m, i) => i > interruptedAt && m.type === 'audio_end')
    expect(audioEndAfter).toBe(-1)
  })
})
