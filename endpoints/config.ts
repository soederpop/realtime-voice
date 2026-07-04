import { INPUT_SAMPLE_RATE } from '../lib/protocol'
import { resolveBackends, serverPorts } from '../lib/backends'

export const path = '/api/config'
export const description = 'Bootstrap config the browser needs before opening the voice WebSocket'
export const tags = ['config']

/**
 * The browser fetches this once on load. It tells the client where the realtime
 * WebSocket lives and what audio format to capture. No secrets here — the model
 * backends are only reachable server-side.
 */
export async function get(_params: any, ctx: any) {
  const backends = resolveBackends()
  const ports = serverPorts()
  // The WS server binds its own port (Luca's ws server can't share the HTTP
  // server). The client builds ws://<same-host>:<wsPort>.
  return {
    wsPort: ports.ws,
    inputSampleRate: INPUT_SAMPLE_RATE,
    model: backends.llm.model,
    tts: { model: backends.tts.model, voice: backends.tts.voice },
  }
}
