/** Encode mono Float32 PCM as a 24-bit PCM WAV. */
export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 3
  const dataSize = samples.length * bytesPerSample
  const buf = new ArrayBuffer(44 + dataSize)
  const v = new DataView(buf)
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i))
  }
  str(0, "RIFF")
  v.setUint32(4, 36 + dataSize, true)
  str(8, "WAVE")
  str(12, "fmt ")
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, 1, true) // mono
  v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate * bytesPerSample, true)
  v.setUint16(32, bytesPerSample, true)
  v.setUint16(34, 24, true)
  str(36, "data")
  v.setUint32(40, dataSize, true)
  let o = 44
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    const x = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff)
    v.setUint8(o, x & 0xff)
    v.setUint8(o + 1, (x >> 8) & 0xff)
    v.setUint8(o + 2, (x >> 16) & 0xff)
    o += 3
  }
  return new Blob([buf], { type: "audio/wav" })
}

/** Decode any WAV/audio blob to mono Float32 at its own rate (uses WebAudio). */
export async function decodeToMono(blob: Blob): Promise<{ samples: Float32Array; sampleRate: number }> {
  const ctx = new OfflineAudioContext(1, 1, 48000)
  const audio = await ctx.decodeAudioData(await blob.arrayBuffer())
  const out = new Float32Array(audio.length)
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c)
    for (let i = 0; i < ch.length; i++) out[i] += ch[i] / audio.numberOfChannels
  }
  return { samples: out, sampleRate: audio.sampleRate }
}

/** Box-filter + linear resample to 16 kHz (good enough for speech models and YAMNet). */
export function resampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  if (fromRate === 16000) return input
  const ratio = fromRate / 16000
  const outLen = Math.floor(input.length / ratio)
  const out = new Float32Array(outLen)
  const half = Math.max(0, Math.floor(ratio / 2))
  for (let i = 0; i < outLen; i++) {
    const center = i * ratio
    const c = Math.floor(center)
    let sum = 0
    let n = 0
    for (let k = c - half; k <= c + half; k++) {
      if (k >= 0 && k < input.length) {
        sum += input[k]
        n++
      }
    }
    out[i] = n ? sum / n : 0
  }
  return out
}

export function concat(chunks: Float32Array[]): Float32Array {
  let len = 0
  for (const c of chunks) len += c.length
  const out = new Float32Array(len)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}
