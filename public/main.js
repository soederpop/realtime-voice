/**
 * Realtime voice client.
 *
 * Capture:  getUserMedia -> AudioContext(16 kHz) -> recorder worklet -> VAD.
 *           While the VAD says "speaking", PCM16 frames stream to the server.
 * Playback: server sends base64 PCM16 audio_chunk events -> scheduled through a
 *           second AudioContext as a gapless queue.
 * Duplex:   the VAD's speech onset is also the barge-in signal. When it fires we
 *           flush any queued playback immediately so the user can interrupt.
 */

const els = {
  stage: document.getElementById('stage'),
  orb: document.getElementById('orb'),
  label: document.getElementById('label'),
  transcript: document.getElementById('transcript'),
  reply: document.getElementById('reply'),
  pip: document.getElementById('pip'),
  cam: document.getElementById('cam'),
}

let ws = null
let config = null
let capturing = false
let started = false

// --- VAD tuning -----------------------------------------------------------
// Full-duplex: speech onset streams audio AND interrupts any in-flight reply
// (barge-in). Assumes headphones — with open speakers the mic would hear the
// assistant and trigger on it.
const VAD = {
  threshold: 0.012, // RMS above this = voice
  hangoverMs: 600, // keep "speaking" this long after energy drops
  minSpeechMs: 150, // ignore blips shorter than this
}

const STATE_LABEL = { idle: '', listening: 'listening', thinking: 'thinking', speaking: 'speaking' }

// ==========================================================================
// Boot — tap (or Enter/Space) anywhere to start
// ==========================================================================
els.stage.addEventListener('click', start)
document.addEventListener('keydown', (e) => {
  if (e.key === ' ' || e.key === 'Enter') {
    e.preventDefault()
    start()
  }
})

async function start() {
  if (started) return
  started = true
  els.stage.classList.add('started')
  setLabel('connecting')
  try {
    config = await fetch('/api/config').then((r) => r.json())
    await connect()
    await startCapture()
    ensurePlayCtx() // create + unlock the playback context during the click gesture
    startCamera() // best-effort, non-blocking
    setLabel('')
  } catch (err) {
    console.error(err)
    setLabel('error: ' + err.message)
    started = false
    els.stage.classList.remove('started')
  }
}

// ==========================================================================
// WebSocket
// ==========================================================================
function connect() {
  return new Promise((resolve, reject) => {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:${config.wsPort}`
    ws = new WebSocket(url)
    ws.onopen = () => {
      send({ type: 'hello', sampleRate: config.inputSampleRate })
      resolve()
    }
    ws.onerror = () => reject(new Error('WebSocket failed'))
    ws.onclose = () => setLabel('disconnected')
    ws.onmessage = (ev) => onServerMessage(JSON.parse(ev.data))
  })
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
}

function onServerMessage(msg) {
  switch (msg.type) {
    case 'ready':
      break
    case 'state':
      setOrbState(msg.state)
      setLabel(STATE_LABEL[msg.state] ?? '')
      break
    case 'transcript':
      els.transcript.textContent = msg.text ? `“${msg.text}”` : ''
      els.reply.textContent = ''
      break
    case 'assistant_text':
      els.reply.textContent += msg.delta
      break
    case 'audio_chunk':
      enqueueAudio(msg.pcm, msg.sampleRate)
      break
    case 'audio_end':
      break
    case 'interrupted':
      flushPlayback()
      break
    case 'error':
      console.warn('server error:', msg.message)
      setLabel('⚠ ' + msg.message)
      break
  }
}

// ==========================================================================
// Capture + VAD
// ==========================================================================
let micCtx = null
let speaking = false
let speechStartedAt = 0
let lastVoiceAt = 0

async function startCapture() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  })
  micCtx = new AudioContext({ sampleRate: config.inputSampleRate })
  await micCtx.audioWorklet.addModule('/worklets/recorder.js')
  const source = micCtx.createMediaStreamSource(stream)
  const node = new AudioWorkletNode(micCtx, 'recorder')
  node.port.onmessage = (e) => onFrame(e.data)
  source.connect(node)
  // The worklet needs to be in the graph to pull; route to a muted gain.
  const sink = micCtx.createGain()
  sink.gain.value = 0
  node.connect(sink).connect(micCtx.destination)
  capturing = true
}

function onFrame(float32) {
  if (!capturing) return

  // RMS energy for the VAD.
  let sum = 0
  for (let i = 0; i < float32.length; i++) sum += float32[i] * float32[i]
  const rms = Math.sqrt(sum / float32.length)
  const now = performance.now()

  if (rms > VAD.threshold) {
    lastVoiceAt = now
    if (!speaking) {
      speaking = true
      speechStartedAt = now
      send({ type: 'speech_start' }) // doubles as barge-in
      flushPlayback() // stop our own playback locally too
      setOrbState('listening')
    }
  }

  // While in a speech segment, stream the audio.
  if (speaking) {
    send({ type: 'audio', pcm: floatToPcm16Base64(float32) })
    // End of utterance: energy has been low for hangoverMs.
    if (now - lastVoiceAt > VAD.hangoverMs) {
      const long = now - speechStartedAt - VAD.hangoverMs > VAD.minSpeechMs
      speaking = false
      if (long) send({ type: 'speech_end' })
    }
  }

  // Drive the orb's live input level.
  els.orb.style.setProperty('--level', Math.min(1, rms * 12).toFixed(3))
}

// ==========================================================================
// Camera PiP (best-effort — hidden if denied/unavailable)
// ==========================================================================
async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } })
    els.cam.srcObject = stream
    els.pip.hidden = false
  } catch {
    // no camera / denied — leave the PiP hidden
  }
}

// ==========================================================================
// Playback (gapless scheduled queue)
// ==========================================================================
let playCtx = null
let playHead = 0
const liveSources = new Set()

function ensurePlayCtx() {
  if (!playCtx) playCtx = new AudioContext()
  if (playCtx.state === 'suspended') playCtx.resume()
  return playCtx
}

function enqueueAudio(b64, sampleRate) {
  const ctx = ensurePlayCtx()
  const pcm = base64ToInt16(b64)
  const buf = ctx.createBuffer(1, pcm.length, sampleRate)
  const ch = buf.getChannelData(0)
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768
  const src = ctx.createBufferSource()
  src.buffer = buf
  src.connect(ctx.destination)
  const startAt = Math.max(ctx.currentTime, playHead)
  src.start(startAt)
  playHead = startAt + buf.duration
  liveSources.add(src)
  src.onended = () => liveSources.delete(src)
}

function flushPlayback() {
  for (const s of liveSources) {
    try {
      s.stop()
    } catch {}
  }
  liveSources.clear()
  if (playCtx) playHead = playCtx.currentTime
}

// ==========================================================================
// Encoding helpers
// ==========================================================================
function floatToPcm16Base64(float32) {
  const pcm = new Int16Array(float32.length)
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]))
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  const bytes = new Uint8Array(pcm.buffer)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function base64ToInt16(b64) {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1)
}

// ==========================================================================
// UI
// ==========================================================================
function setLabel(text) {
  els.label.textContent = text
}
function setOrbState(state) {
  els.orb.dataset.state = state
}
