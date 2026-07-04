/**
 * Capture worklet. Runs in the audio thread on the mic's AudioContext (which we
 * create at 16 kHz, so no resampling is needed). Batches the 128-sample render
 * quanta into ~20 ms frames and posts Float32 samples to the main thread, which
 * does VAD + PCM16 encoding + WebSocket send.
 */
class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    // 20 ms at 16 kHz = 320 samples.
    this.frameSize = 320
    this.buffer = new Float32Array(this.frameSize)
    this.offset = 0
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const channel = input[0]
    if (!channel) return true

    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.offset++] = channel[i]
      if (this.offset === this.frameSize) {
        this.port.postMessage(this.buffer.slice(0))
        this.offset = 0
      }
    }
    return true
  }
}

registerProcessor('recorder', RecorderProcessor)
