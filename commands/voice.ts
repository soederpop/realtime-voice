import { z } from 'zod'
import type { ContainerContext } from 'luca'
import { resolveBackends, serverPorts } from '../lib/backends'
import { VoiceSession } from '../lib/pipeline'
import type { ClientMessage } from '../lib/protocol'

export const description = 'Run the realtime speech-to-speech voice server (Express UI + WebSocket pipeline)'

export const argsSchema = z.object({
  port: z.number().optional().describe('HTTP port for the UI + API (default 5100)'),
  wsPort: z.number().optional().describe('WebSocket port for the audio pipeline (default port+1)'),
})

export default async function voice(options: z.infer<typeof argsSchema>, context: ContainerContext) {
  const { container } = context
  const ui = container.feature('ui')

  // Register the project's clients/features (e.g. the 'stt' client).
  await container.feature('helpers').discoverAll()

  // CLI flags win over env, and we push them back into env so the /api/config
  // endpoint (which reads env) reports the same ports the server actually uses.
  if (options.port) process.env.PORT = String(options.port)
  if (options.wsPort) process.env.WS_PORT = String(options.wsPort)

  const backends = resolveBackends()
  const ports = serverPorts()
  const publicDir = container.paths.join('public')
  const endpointsDir = container.paths.join('endpoints')

  // --- HTTP: static UI + JSON API -----------------------------------------
  const http = container.server('express', {
    cors: true,
    static: publicDir,
    historyFallback: true,
  })
  await http.useEndpoints(endpointsDir)
  await http.start({ port: ports.http })

  // --- WebSocket: the realtime audio pipeline ------------------------------
  const wss = container.server('websocket', { json: true })
  await wss.start({ port: ports.ws })

  const sessions = new Map<any, VoiceSession>()
  let counter = 0

  wss.on('connection', (sock: any) => {
    const id = `s${++counter}`
    const session = new VoiceSession({
      container,
      backends,
      id,
      send: (msg) => {
        // Fire-and-forget; the server JSON-stringifies for us.
        wss.send(sock, msg).catch(() => {})
      },
    })
    sessions.set(sock, session)

    sock.on('close', () => {
      session.dispose()
      sessions.delete(sock)
    })
  })

  wss.on('message', (data: any, sock: any) => {
    const session = sessions.get(sock)
    if (!session) return
    session.handle(data as ClientMessage).catch((err: unknown) => {
      ui.print.error?.(`session error: ${err instanceof Error ? err.message : String(err)}`)
    })
  })

  ui.print.success(`Realtime voice up`)
  ui.print.info(`  UI:  http://localhost:${ports.http}`)
  ui.print.info(`  WS:  ws://localhost:${ports.ws}`)
  ui.print.info(`  LLM: ${backends.llm.model} @ ${backends.llm.baseURL}`)
  ui.print.info(`  STT: ${backends.stt.model} @ ${backends.stt.baseURL}`)
  ui.print.info(`  TTS: ${backends.tts.model}/${backends.tts.voice} @ ${backends.tts.baseURL}`)

  // Keep alive until Ctrl-C.
  await new Promise<void>((resolve) => {
    const shutdown = async () => {
      ui.print.info('\nShutting down…')
      for (const s of sessions.values()) s.dispose()
      await Promise.allSettled([wss.stop(), http.stop()])
      resolve()
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })
}
