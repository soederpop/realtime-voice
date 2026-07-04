import type { Backends } from './backends'
import { SYSTEM_PROMPT } from './backends'
import { wavToPcm16 } from './audio'
import {
  base64ToPcm,
  drainSentences,
  INPUT_SAMPLE_RATE,
  pcmToBase64,
  type ClientMessage,
  type ServerMessage,
  type SessionState,
} from './protocol'

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

/** Ignore utterances shorter than this — usually a cough or a VAD false-positive. */
const MIN_UTTERANCE_SECONDS = 0.25

export interface VoiceSessionDeps {
  /** The node container. Typed loosely to avoid leaking framework internals. */
  container: any
  backends: Backends
  /** Push a message to this client's WebSocket. */
  send: (msg: ServerMessage) => void
  /** Optional id for logging. */
  id?: string
}

/**
 * One live conversation with one browser tab. Owns the VAD→STT→LLM→TTS pipeline
 * and the conversation history, and is fully full-duplex: a `speech_start` that
 * arrives while the assistant is talking aborts the in-flight LLM + TTS (barge-in).
 *
 * The transport is deliberately kept outside this class — construct it with a
 * `send` callback and feed it parsed client messages via `handle()`. That makes
 * it trivial to unit-test without a real socket.
 */
export class VoiceSession {
  private readonly container: any
  private readonly backends: Backends
  private readonly send: (msg: ServerMessage) => void
  private readonly id: string

  private openai: any
  private stt: any
  private tts: any

  private sampleRate = INPUT_SAMPLE_RATE
  private history: ChatMessage[] = []
  private inputChunks: Buffer[] = []
  private currentTurn: AbortController | null = null
  private state: SessionState = 'idle'

  constructor(deps: VoiceSessionDeps) {
    this.container = deps.container
    this.backends = deps.backends
    this.send = deps.send
    this.id = deps.id ?? 'session'

    this.openai = this.container.client('openai', {
      baseURL: this.backends.llm.baseURL,
      apiKey: this.backends.llm.apiKey,
      defaultModel: this.backends.llm.model,
    })
    this.stt = this.container.client('stt', {
      baseURL: this.backends.stt.baseURL,
      model: this.backends.stt.model,
    })
    this.tts = this.container.client('speech', {
      baseURL: this.backends.tts.baseURL,
      model: this.backends.tts.model,
      voice: this.backends.tts.voice,
    })
  }

  /** Route one parsed client message. */
  async handle(msg: ClientMessage): Promise<void> {
    switch (msg.type) {
      case 'hello':
        this.sampleRate = msg.sampleRate ?? INPUT_SAMPLE_RATE
        this.send({ type: 'ready', session: this.id })
        this.setState('idle')
        return
      case 'speech_start':
        // Barge-in: if the assistant is mid-response, cut it off now.
        this.bargeIn()
        this.inputChunks = []
        this.setState('listening')
        return
      case 'audio':
        this.inputChunks.push(base64ToPcm(msg.pcm))
        return
      case 'speech_end':
        await this.onUtterance()
        return
      case 'text':
        await this.respondTo(msg.text)
        return
      case 'cancel':
        this.bargeIn()
        this.setState('idle')
        return
    }
  }

  /** Abort any in-flight turn and tell the client to flush its playback buffer. */
  private bargeIn(): void {
    if (this.currentTurn) {
      this.currentTurn.abort()
      this.currentTurn = null
      this.send({ type: 'interrupted' })
    }
  }

  private setState(state: SessionState): void {
    if (state === this.state) return
    this.state = state
    this.send({ type: 'state', state })
  }

  /** End-of-speech: transcribe the buffered audio and respond. */
  private async onUtterance(): Promise<void> {
    const pcm = Buffer.concat(this.inputChunks)
    this.inputChunks = []

    const seconds = pcm.length / (this.sampleRate * 2) // 2 bytes/sample, mono
    if (seconds < MIN_UTTERANCE_SECONDS) {
      this.setState('idle')
      return
    }

    this.setState('thinking')
    let text = ''
    try {
      text = await this.stt.transcribe(pcm, { sampleRate: this.sampleRate, language: 'en' })
    } catch (err) {
      this.send({ type: 'error', message: `STT failed: ${errMsg(err)}` })
      this.setState('idle')
      return
    }

    this.send({ type: 'transcript', text, final: true })
    if (!text) {
      this.setState('idle')
      return
    }
    await this.respondTo(text)
  }

  /** Run the LLM + TTS half of a turn for a finalized user utterance. */
  private async respondTo(userText: string): Promise<void> {
    this.bargeIn() // safety: never overlap two turns
    const turn = new AbortController()
    this.currentTurn = turn
    this.setState('thinking')
    this.history.push({ role: 'user', content: userText })

    let assistantText = ''
    let sentenceBuf = ''
    let seq = 0
    let firstAudioSent = false

    // Sentence queue drained by a worker that synthesizes and streams audio in
    // order, running concurrently with the LLM token stream.
    const queue: string[] = []
    let llmDone = false
    const ttsWorker = (async () => {
      while (!turn.signal.aborted) {
        const sentence = queue.shift()
        if (sentence === undefined) {
          if (llmDone) break
          await delay(10)
          continue
        }
        try {
          const wav: Buffer = await this.tts.synthesize(sentence, { voice: this.backends.tts.voice })
          if (turn.signal.aborted) break
          const { pcm, sampleRate } = wavToPcm16(wav)
          if (!firstAudioSent) {
            firstAudioSent = true
            this.setState('speaking')
          }
          this.send({ type: 'audio_chunk', pcm: pcmToBase64(pcm), seq: seq++, sampleRate })
        } catch (err) {
          this.send({ type: 'error', message: `TTS failed: ${errMsg(err)}` })
        }
      }
    })()

    try {
      const stream = await this.openai.raw.chat.completions.create(
        {
          model: this.backends.llm.model,
          messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...this.history],
          stream: true,
          temperature: 0.7,
        },
        { signal: turn.signal },
      )

      for await (const chunk of stream) {
        const delta: string = chunk?.choices?.[0]?.delta?.content ?? ''
        if (!delta) continue
        assistantText += delta
        sentenceBuf += delta
        this.send({ type: 'assistant_text', delta })
        const { sentences, rest } = drainSentences(sentenceBuf)
        if (sentences.length) {
          queue.push(...sentences)
          sentenceBuf = rest
        }
      }
      const tail = sentenceBuf.trim()
      if (tail) queue.push(tail)
    } catch (err) {
      if (!turn.signal.aborted) {
        this.send({ type: 'error', message: `LLM failed: ${errMsg(err)}` })
      }
    } finally {
      llmDone = true
    }

    await ttsWorker

    // Record whatever was actually said, even a partial (barge-in) turn.
    if (assistantText.trim()) {
      this.history.push({ role: 'assistant', content: assistantText })
    }
    if (!turn.signal.aborted) {
      this.send({ type: 'audio_end' })
      this.setState('idle')
    }
    if (this.currentTurn === turn) this.currentTurn = null
  }

  /** Called when the socket closes. */
  dispose(): void {
    this.bargeIn()
    this.inputChunks = []
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
