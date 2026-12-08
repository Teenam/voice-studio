// Synthetic takes for tests: room-tone silence and voiced segments (a 180 Hz tone with
// harmonics), cut into the 2048-sample frames the AudioEngine delivers.
import { FRAME_SIZE } from "../lib/audio-engine"

export const SR = 48000

export type Segment = { voice: boolean; sec: number }
export const silence = (sec: number): Segment => ({ voice: false, sec })
export const voice = (sec: number): Segment => ({ voice: true, sec })

/** Deterministic noise so a failing run reproduces. */
function rng(seed = 1) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2 ** 32 - 0.5
  }
}

/** Room tone around -70 dBFS, voice around -22 dBFS. */
export function render(segments: Segment[], sampleRate = SR): Float32Array {
  const total = segments.reduce((a, s) => a + Math.round(s.sec * sampleRate), 0)
  const out = new Float32Array(total)
  const noise = rng()
  let o = 0
  for (const s of segments) {
    const n = Math.round(s.sec * sampleRate)
    for (let i = 0; i < n; i++) {
      const t = (o + i) / sampleRate
      let x = noise() * 0.001
      if (s.voice) x += 0.08 * Math.sin(2 * Math.PI * 180 * t) + 0.03 * Math.sin(2 * Math.PI * 360 * t)
      out[o + i] = x
    }
    o += n
  }
  return out
}

export function frames(samples: Float32Array): Float32Array[] {
  const out: Float32Array[] = []
  for (let i = 0; i + FRAME_SIZE <= samples.length; i += FRAME_SIZE) out.push(samples.slice(i, i + FRAME_SIZE))
  return out
}

/** Minimal reader for the 24-bit mono WAV that encodeWav writes (Node has no decodeAudioData). */
export function readWav24(buf: ArrayBuffer): { sampleRate: number; samples: Float32Array } {
  const v = new DataView(buf)
  const sampleRate = v.getUint32(24, true)
  const size = v.getUint32(40, true)
  const samples = new Float32Array(size / 3)
  for (let i = 0, o = 44; i < samples.length; i++, o += 3) {
    let x = v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getUint8(o + 2) << 16)
    if (x & 0x800000) x -= 0x1000000
    samples[i] = x < 0 ? x / 0x800000 : x / 0x7fffff
  }
  return { sampleRate, samples }
}
