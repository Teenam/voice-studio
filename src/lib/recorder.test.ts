import { describe, expect, it } from "vitest"
import type { AudioEngine, FrameListener } from "./audio-engine"
import type { SoundTagger } from "./sound-tagger"
import { Recorder, type FinishedTake, type RecorderOptions } from "./recorder"
import { encodeWav } from "./wav"
import { SR, frames, readWav24, render, silence, voice, type Segment } from "../test/signals"

/** Runs the recorder over a synthetic input the way App does: re-arm after every take. */
function run(segments: Segment[], opts: Partial<RecorderOptions> = {}) {
  let listener: FrameListener | null = null
  const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
  const tagger = { ready: false } as unknown as SoundTagger
  const rec = new Recorder(engine, tagger, null, null, { silenceSec: 1, soundThreshold: 0.25, engine: "off", ...opts })
  const takes: FinishedTake[] = []
  rec.onTake = t => {
    takes.push(t)
    rec.arm()
  }
  rec.attach()
  rec.setLine("Your heart beats sixty to one hundred times a minute.")
  rec.arm()
  for (const f of frames(render(segments))) listener!(f, SR)
  return { takes, rec }
}

describe("take cutting", () => {
  it("records nothing from silence", () => {
    const { takes, rec } = run([silence(5)])
    expect(takes).toHaveLength(0)
    expect(rec.phase).toBe("armed")
  })

  it("cuts one take per line read with a second of silence between", () => {
    const { takes } = run([silence(1), voice(2), silence(1.5), voice(1.2), silence(1.5)])
    expect(takes).toHaveLength(2)
    // Pre-roll (≤0.4 s) + the reading + a 0.35 s tail, within a frame or two.
    expect(takes[0].durationSec).toBeGreaterThan(2.2)
    expect(takes[0].durationSec).toBeLessThan(2.9)
    expect(takes[1].durationSec).toBeGreaterThan(1.4)
    expect(takes[1].durationSec).toBeLessThan(2.1)
    for (const t of takes) {
      expect(t.incomplete).toBe(false) // no speech engine, so it cannot judge
      expect(Math.abs(t.samples.length - t.durationSec * SR)).toBeLessThanOrEqual(SR / 1000) // durationSec is rounded to ms
      expect(t.audio16k.length).toBe(Math.floor(t.samples.length / 3))
    }
  })

  it("keeps a short pause inside a line in the same take", () => {
    const { takes } = run([silence(1), voice(1), silence(0.5), voice(1), silence(1.5)])
    expect(takes).toHaveLength(1)
    expect(takes[0].durationSec).toBeGreaterThan(2.6)
  })

  it("follows the silence setting", () => {
    const { takes } = run([silence(1), voice(1), silence(0.6), voice(1), silence(1.5)], { silenceSec: 0.4 })
    expect(takes).toHaveLength(2)
  })

  it("drops a click or cough and keeps waiting", () => {
    const { takes, rec } = run([silence(1), voice(0.15), silence(3)])
    expect(takes).toHaveLength(0)
    expect(rec.phase).toBe("armed")
  })

  it("starts the take before the first word (pre-roll)", () => {
    const { takes } = run([silence(1), voice(1), silence(1.5)])
    const first = takes[0].samples.slice(0, Math.round(0.2 * SR))
    const peak = Math.max(...first.map(Math.abs))
    expect(peak).toBeLessThan(0.01) // the opening is room tone, not voice
  })

  it("trims the trailing silence to a short tail", () => {
    const { takes } = run([silence(1), voice(1), silence(3)])
    const tail = takes[0].samples.slice(-Math.round(0.3 * SR))
    expect(Math.max(...tail.map(Math.abs))).toBeLessThan(0.01)
    expect(takes[0].durationSec).toBeLessThan(1.9)
  })

  it("meters the take and finds the pitch of the voice", () => {
    const { takes } = run([silence(1), voice(1.5), silence(1.5)])
    const voiced = takes[0].meter.filter(m => m.pitchHz !== null)
    expect(voiced.length).toBeGreaterThan(10)
    const mean = voiced.reduce((a, m) => a + m.pitchHz!, 0) / voiced.length
    expect(mean).toBeGreaterThan(170)
    expect(mean).toBeLessThan(190)
    expect(Math.max(...takes[0].meter.map(m => m.db))).toBeGreaterThan(-30)
  })

  it("writes a take as a 24-bit WAV that reads back the same", async () => {
    const { takes } = run([silence(1), voice(1), silence(1.5)])
    const blob = encodeWav(takes[0].samples, SR)
    const { sampleRate, samples } = readWav24(await blob.arrayBuffer())
    expect(sampleRate).toBe(SR)
    expect(samples.length).toBe(takes[0].samples.length)
    let err = 0
    for (let i = 0; i < samples.length; i++) err = Math.max(err, Math.abs(samples[i] - takes[0].samples[i]))
    expect(err).toBeLessThan(1e-6)
  })
})
