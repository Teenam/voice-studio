import { describe, expect, it, vi } from "vitest"
import type { AudioEngine, FrameListener } from "./audio-engine"
import type { SoundTagger } from "./sound-tagger"
import type { BrowserSTT, LocalSTT } from "./stt"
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

/** Flush pending microtasks so async finish() calls settle in deterministic tests. */
const flush = () => new Promise<void>(r => setTimeout(r, 0))

describe("live STT, finishing preroll, and incomplete gate", () => {
  it("resolves a final priority transcription even while a periodic live run is in flight", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger

    // Mock LocalSTT mirroring worker behavior: periodic calls skip while busy, priority calls queue and run next.
    let inFlight: ((text: string | null) => void) | null = null
    const queued: Array<() => void> = []
    const calls: Array<{ priority: boolean; len: number }> = []
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn((audio: Float32Array, priority = false) => {
        calls.push({ priority, len: audio.length })
        if (!inFlight) {
          return new Promise<string | null>(resolve => {
            inFlight = v => {
              inFlight = null
              resolve(v)
              queued.shift()?.()
            }
          })
        }
        if (!priority) return Promise.resolve(null)
        return new Promise<string | null>(resolve => {
          queued.push(() => {
            resolve("Your heart beats sixty to one hundred times a minute.")
          })
        })
      }),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLine("Your heart beats sixty to one hundred times a minute.")
    rec.arm()

    // Feed speech + trailing silence; periodic live starts during voice and stays in flight when finish() fires.
    for (const f of frames(render([silence(0.6), voice(1.5), silence(1.2)]))) listener!(f, SR)

    expect(rec.phase).toBe("finishing")
    expect(calls.some(c => !c.priority)).toBe(true)
    expect(calls.some(c => c.priority)).toBe(true)
    expect(takes).toHaveLength(0)

    // Complete the in-flight periodic run with partial text; the queued priority run should resolve with full text.
    inFlight!("Your heart")
    await flush()

    expect(takes).toHaveLength(1)
    expect(takes[0].liveText).toBe("Your heart beats sixty to one hundred times a minute.")
    expect(takes[0].incomplete).toBe(false)
    expect(rec.phase).toBe("armed")
  })

  it("captures speech starting during finishing into the next take's preroll", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger

    let resolveFinal: ((v: string | null) => void) | null = null
    let callCount = 0
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn((_audio: Float32Array, priority = false) => {
        callCount++
        if (priority && callCount <= 2) {
          return new Promise<string | null>(resolve => {
            resolveFinal = resolve
          })
        }
        return Promise.resolve("Your heart beats sixty to one hundred times a minute.")
      }),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.setLine("Take a deep breath and read the next sentence clearly.")
      rec.arm()
    }
    rec.attach()
    rec.setLine("Your heart beats sixty to one hundred times a minute.")
    rec.arm()

    // Take 1 finishes and pauses in "finishing" while final STT is pending.
    for (const f of frames(render([silence(0.6), voice(1.0), silence(1.1)]))) listener!(f, SR)
    expect(rec.phase).toBe("finishing")
    expect(resolveFinal).not.toBeNull()

    // User starts speaking line 2 for 0.6 s WHILE take 1 is still finishing.
    for (const f of frames(render([silence(0.1), voice(0.6)]))) listener!(f, SR)
    expect(rec.phase).toBe("finishing")

    // Now take 1's final STT completes -> onTake re-arms -> take 2 starts immediately with buffered speech + preroll.
    resolveFinal!("Your heart beats sixty to one hundred times a minute.")
    await flush()

    expect(takes).toHaveLength(1)
    expect(rec.phase).toBe("recording")

    // Continue line 2 for another 0.6 s and then silence to finish take 2.
    for (const f of frames(render([voice(0.6), silence(1.2)]))) listener!(f, SR)
    await flush()

    expect(takes).toHaveLength(2)
    // Take 2 captured ~0.4 s room-tone preroll + 0.6 s during finishing + 0.6 s after + 0.35 s tail (~1.95 s).
    expect(takes[1].durationSec).toBeGreaterThan(1.6)
    expect(takes[1].voicedSec).toBeGreaterThan(1.0)
    // Opening 0.15 s of take 2 is room-tone preroll, not clipped voice.
    const opening = takes[1].samples.slice(0, Math.round(0.15 * SR))
    expect(Math.max(...opening.map(Math.abs))).toBeLessThan(0.01)
  })

  it("marks a take incomplete and does not advance on noise with an empty transcript", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async () => ""),
    } as unknown as LocalSTT

    const lines = ["Your heart beats sixty to one hundred times a minute.", "Next line."]
    let currentLine = 0
    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      if (!t.incomplete) {
        currentLine++
        rec.setLine(lines[currentLine])
      }
      rec.arm()
    }
    rec.attach()
    rec.setLine(lines[0])
    rec.arm()

    for (const f of frames(render([silence(0.6), voice(1.2), silence(1.2)]))) listener!(f, SR)
    await flush()

    expect(takes).toHaveLength(1)
    expect(takes[0].liveText).toBe("")
    expect(takes[0].incomplete).toBe(true)
    expect(takes[0].incompleteReason).toBe("unmatched")
    expect(currentLine).toBe(0)
    expect(rec.phase).toBe("armed")
  })

  it("marks a take incomplete when the engine is not ready yet", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger
    const local = {
      status: { live: "downloading 42%", words: "not loaded" },
      live: vi.fn(async () => "Your heart beats sixty to one hundred times a minute."),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLine("Your heart beats sixty to one hundred times a minute.")
    rec.arm()

    for (const f of frames(render([silence(0.6), voice(1.2), silence(1.2)]))) listener!(f, SR)
    await flush()

    expect(takes).toHaveLength(1)
    expect(takes[0].incomplete).toBe(true)
    expect(takes[0].incompleteReason).toBe("loading")
    expect(local.live).not.toHaveBeenCalled()
    expect(rec.phase).toBe("armed")
  })

  it("counts forceStop as complete even when the engine is not ready or transcript is empty", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger
    const local = {
      status: { live: "loading", words: "not loaded" },
      live: vi.fn(async () => ""),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLine("Your heart beats sixty to one hundred times a minute.")
    rec.arm()

    for (const f of frames(render([silence(0.6), voice(1.0)]))) listener!(f, SR)
    expect(rec.phase).toBe("recording")
    rec.forceStop()
    await flush()

    expect(takes).toHaveLength(1)
    expect(takes[0].incomplete).toBe(false)
    expect(rec.phase).toBe("armed")
  })

  it("completes a short line (<3 words) with at least 1 matched word, and rejects noise on it", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger
    let reply = ""
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async () => reply),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLine("Wait really?")
    rec.arm()

    // First attempt: noise / empty transcript -> incomplete.
    reply = ""
    for (const f of frames(render([silence(0.6), voice(0.8), silence(1.2)]))) listener!(f, SR)
    await flush()
    expect(takes).toHaveLength(1)
    expect(takes[0].incomplete).toBe(true)
    expect(takes[0].incompleteReason).toBe("unmatched")

    // Second attempt: 1 matched word on a 2-word line -> complete.
    reply = "really"
    for (const f of frames(render([silence(0.2), voice(0.8), silence(1.2)]))) listener!(f, SR)
    await flush()
    expect(takes).toHaveLength(2)
    expect(takes[1].incomplete).toBe(false)
  })

  it("times out a hung final transcription so finishing never wedges", async () => {
    vi.useFakeTimers()
    try {
      let listener: FrameListener | null = null
      const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
      const tagger = { ready: false } as unknown as SoundTagger
      const local = {
        status: { live: "ready (wasm)", words: "not loaded" },
        live: vi.fn(() => new Promise<string | null>(() => {})),
      } as unknown as LocalSTT

      const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
      const takes: FinishedTake[] = []
      rec.onTake = t => {
        takes.push(t)
        rec.arm()
      }
      rec.attach()
      rec.setLine("Your heart beats sixty to one hundred times a minute.")
      rec.arm()

      for (const f of frames(render([silence(0.6), voice(1.0), silence(1.2)]))) listener!(f, SR)
      expect(rec.phase).toBe("finishing")
      expect(takes).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(6100)
      expect(takes).toHaveLength(1)
      expect(takes[0].incomplete).toBe(true)
      expect(rec.phase).toBe("armed")
    } finally {
      vi.useRealTimers()
    }
  })

  it("marks a take incomplete when real transcript text clearly stops early", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async () => "Your heart"),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLine("Your heart beats sixty to one hundred times a minute.")
    rec.arm()

    for (const f of frames(render([silence(0.6), voice(1.0), silence(1.2)]))) listener!(f, SR)
    await flush()

    expect(takes).toHaveLength(1)
    expect(takes[0].incomplete).toBe(true)
  })

  it("keeps browser STT running across takes and resets text per take", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger
    const browser = {
      supported: true,
      onText: null as ((t: string) => void) | null,
      start: vi.fn(),
      stop: vi.fn(),
      reset: vi.fn(),
    } as unknown as BrowserSTT

    const rec = new Recorder(engine, tagger, null, browser, { silenceSec: 1, soundThreshold: 0.25, engine: "browser" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLine("Your heart beats sixty to one hundred times a minute.")
    rec.arm()

    // Started immediately on arm().
    expect(browser.start).toHaveBeenCalledTimes(1)
    expect(browser.stop).not.toHaveBeenCalled()

    for (const f of frames(render([silence(0.6), voice(1.0), silence(1.2), voice(1.0), silence(1.2)]))) listener!(f, SR)
    await flush()

    expect(takes).toHaveLength(2)
    // Never stopped between takes; reset on each take.
    expect(browser.stop).not.toHaveBeenCalled()
    expect(browser.reset).toHaveBeenCalled()

    rec.disarm()
    expect(browser.stop).toHaveBeenCalledTimes(1)
  })
})
