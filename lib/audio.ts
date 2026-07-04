/**
 * Small audio helpers. We deal in raw 16-bit signed little-endian mono PCM
 * everywhere internally; these wrap/unwrap the WAV container that HTTP model
 * servers (STT, TTS) speak.
 */

/** Wrap raw PCM16 mono samples in a 44-byte canonical WAV header. */
export function pcm16ToWav(pcm: Uint8Array, sampleRate: number, channels = 1): Buffer {
  const bitsPerSample = 16
  const byteRate = (sampleRate * channels * bitsPerSample) / 8
  const blockAlign = (channels * bitsPerSample) / 8
  const header = Buffer.alloc(44)

  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16) // PCM fmt chunk size
  header.writeUInt16LE(1, 20) // audio format = PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)

  return Buffer.concat([header, Buffer.from(pcm)])
}

/**
 * Strip a WAV header off a buffer and return the raw PCM data plus its declared
 * sample rate. Tolerates the common case of extra chunks before `data` (e.g.
 * a LIST/INFO chunk) by scanning for the `data` marker.
 */
export function wavToPcm16(wav: Buffer): { pcm: Buffer; sampleRate: number; channels: number } {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') {
    // Not a WAV — assume it is already raw PCM at the default rate.
    return { pcm: wav, sampleRate: 16_000, channels: 1 }
  }
  const channels = wav.readUInt16LE(22)
  const sampleRate = wav.readUInt32LE(24)

  // Find the 'data' chunk (usually at offset 36, but not guaranteed).
  let offset = 12
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    if (id === 'data') {
      return { pcm: wav.subarray(offset + 8, offset + 8 + size), sampleRate, channels }
    }
    offset += 8 + size + (size % 2) // chunks are word-aligned
  }
  return { pcm: wav.subarray(44), sampleRate, channels }
}
