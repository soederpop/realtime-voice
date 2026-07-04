import { z } from 'zod'
import type { ContainerContext } from 'luca'
import { resolveBackends } from '../lib/backends'

export const description = 'Health-check the model backends on gpu-host (LLM, STT, TTS)'

export const argsSchema = z.object({
  json: z.boolean().default(false).describe('Emit results as JSON'),
})

type Check = { name: string; ok: boolean; detail: string }

export default async function doctor(options: z.infer<typeof argsSchema>, context: ContainerContext) {
  const { container } = context
  const ui = container.feature('ui')
  await container.feature('helpers').discoverAll()
  const backends = resolveBackends()
  const checks: Check[] = []

  // --- LLM (vLLM, OpenAI-compatible) --------------------------------------
  try {
    const openai = container.client('openai', {
      baseURL: backends.llm.baseURL,
      apiKey: backends.llm.apiKey,
    })
    const models = await openai.raw.models.list()
    const ids = models.data?.map((m: any) => m.id) ?? []
    const has = ids.includes(backends.llm.model)
    checks.push({
      name: `LLM  ${backends.llm.baseURL}`,
      ok: true,
      detail: has
        ? `serving ${backends.llm.model}`
        : `up, but "${backends.llm.model}" not in [${ids.join(', ') || 'none'}]`,
    })
  } catch (err) {
    checks.push({ name: `LLM  ${backends.llm.baseURL}`, ok: false, detail: errMsg(err) })
  }

  // --- STT ----------------------------------------------------------------
  try {
    const stt = container.client('stt', { baseURL: backends.stt.baseURL, model: backends.stt.model })
    await stt.connect()
    checks.push({ name: `STT  ${backends.stt.baseURL}`, ok: true, detail: `reachable (model ${backends.stt.model})` })
  } catch (err) {
    checks.push({ name: `STT  ${backends.stt.baseURL}`, ok: false, detail: errMsg(err) })
  }

  // --- TTS (Kokoro / OpenAI-compatible speech) ----------------------------
  try {
    const tts = container.client('speech', { baseURL: backends.tts.baseURL, model: backends.tts.model })
    const health = await tts.axios({ method: 'GET', url: '/health' })
    const voices = health?.data?.voices
    checks.push({
      name: `TTS  ${backends.tts.baseURL}`,
      ok: true,
      detail: `${backends.tts.model}, voice ${backends.tts.voice}` + (voices ? ` (${voices} voices)` : ''),
    })
  } catch (err) {
    checks.push({ name: `TTS  ${backends.tts.baseURL}`, ok: false, detail: errMsg(err) })
  }

  if (options.json) {
    console.log(JSON.stringify({ backends, checks }, null, 2))
    return
  }

  ui.print.info('Backend health (reachability via your SSH tunnel to gpu-host):\n')
  for (const c of checks) {
    const mark = c.ok ? ui.colors.green('  ✓') : ui.colors.red('  ✗')
    ui.print.info(`${mark} ${c.name} — ${c.detail}`)
  }
  const allOk = checks.every((c) => c.ok)
  ui.print.info('')
  if (allOk) ui.print.success('All backends reachable. Run `luca voice`.')
  else ui.print.warn('Some backends are down — check the SSH tunnel and that the servers are running on gpu-host.')
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
