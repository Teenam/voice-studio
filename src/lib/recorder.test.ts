import { describe, expect, it, vi } from "vitest"
import type { AudioEngine, FrameListener } from "./audio-engine"
import type { SoundTagger } from "./sound-tagger"
import type { BrowserSTT, LocalSTT } from "./stt"
import { Recorder, type AdvanceEvent, type FinishedTake, type RecorderOptions, type RestartEvent } from "./recorder"
import type { ScriptLine } from "./types"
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

describe("continuous flow mode", () => {
  /** Feed frames one by one, letting resolved mock STT promises settle between frames. */
  async function feedAsync(listener: FrameListener, segments: Segment[], onFrameTime?: (tSec: number) => void) {
    let t = 0
    for (const f of frames(render(segments))) {
      listener(f, SR)
      t += f.length / SR
      onFrameTime?.(t)
      await Promise.resolve()
      await Promise.resolve()
    }
    await flush()
  }

  it("cuts 3 continuously read lines into 3 complete takes with correct lineIds and cut positions near the gaps", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger

    const script: ScriptLine[] = [
      { id: "l1", text: "My neighbour's cat has never once been on time." },
      { id: "l2", text: "Breakfast is at seven. He shows up at seven forty-five." },
      { id: "l3", text: "Ugh. Every single day." },
    ]

    // Audio timeline:
    //   0.00..0.40  silence (preroll)
    //   0.40..2.20  line 1 voice (1.8s)
    //   2.20..2.45  gap 1 (0.25s, center = 2.325s)
    //   2.45..4.45  line 2 voice (2.0s)
    //   4.45..4.70  gap 2 (0.25s, center = 4.575s)
    //   4.70..6.10  line 3 voice (1.4s)
    //   6.10..7.40  trailing silence (1.3s -> finishes line 3)
    const segments: Segment[] = [
      silence(0.4),
      voice(1.8),
      silence(0.25),
      voice(2.0),
      silence(0.25),
      voice(1.4),
      silence(1.3),
    ]

    let simT = 0
    let currentLineIdx = 0
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async (_audio: Float32Array, priority = false) => {
        if (priority) return "Ugh every single day"
        if (currentLineIdx === 0) {
          if (simT < 1.6) return "My neighbor's cat has never"
          if (simT < 2.9) return "My neighbor's cat has never once been on time"
          return "My neighbor's cat has never once been on time Breakfast is at"
        }
        if (currentLineIdx === 1) {
          if (simT < 4.1) return "Breakfast is at 7:00 he shows up"
          if (simT < 5.2) return "Breakfast is at 7:00 he shows up at 7:45"
          return "Breakfast is at 7:00 he shows up at 7:45 uh every single"
        }
        return "Ugh every single day"
      }),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    const advances: AdvanceEvent[] = []
    rec.onAdvance = ev => {
      advances.push(ev)
      currentLineIdx = ev.toIndex
      rec.setLineWindow(script, ev.toIndex)
    }
    rec.onTake = t => {
      takes.push(t)
      if (!t.flowCut) rec.arm()
    }
    rec.attach()
    rec.setLineWindow(script, 0)
    rec.arm()

    await feedAsync(listener!, segments, t => (simT = t))

    expect(advances).toHaveLength(2)
    expect(advances[0].toLineId).toBe("l2")
    expect(advances[1].toLineId).toBe("l3")

    expect(takes).toHaveLength(3)
    expect(takes.map(t => t.lineId)).toEqual(["l1", "l2", "l3"])
    expect(takes.every(t => !t.incomplete)).toBe(true)

    // Session time starts when preroll enters recording (~0.00..0.08s offset for 2 speaking frames),
    // so true gaps in session time are around 2.32s and 4.57s; cut points must land within 0.2s.
    expect(Math.abs(takes[0].cutAtSec! - 2.325)).toBeLessThan(0.2)
    expect(Math.abs(takes[1].cutAtSec! - 4.575)).toBeLessThan(0.2)
    // Finished take transcripts carry only the words up to the cut.
    expect(takes[0].liveText.toLowerCase()).not.toContain("breakfast")
    expect(takes[1].liveText.toLowerCase()).toContain("breakfast")
    expect(takes[1].liveText.toLowerCase()).not.toContain("every")
  })

  it("handles a mid-line restart as 1 incomplete + 1 complete take on the same line", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger

    const script: ScriptLine[] = [
      { id: "l1", text: "My neighbour's cat has never once been on time." },
      { id: "l2", text: "Breakfast is at seven." },
    ]

    // 0.4s preroll + 1.4s partial read + 0.25s pause + 2.0s full read + 1.3s trailing silence
    const segments: Segment[] = [silence(0.4), voice(1.4), silence(0.25), voice(2.0), silence(1.3)]

    let simT = 0
    let restarted = false
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async (_audio: Float32Array, priority = false) => {
        if (priority) return "My neighbor's cat has never once been on time"
        if (!restarted) {
          if (simT < 2.4) return "My neighbor's cat has never"
          return "My neighbor's cat has never my neighbor's cat"
        }
        return "My neighbor's cat has never once been on time"
      }),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    const restarts: RestartEvent[] = []
    const advances: AdvanceEvent[] = []
    rec.onAdvance = ev => advances.push(ev)
    rec.onRestart = ev => {
      restarts.push(ev)
      restarted = true
    }
    rec.onTake = t => {
      takes.push(t)
      if (!t.flowCut) rec.arm()
    }
    rec.attach()
    rec.setLineWindow(script, 0)
    rec.arm()

    await feedAsync(listener!, segments, t => (simT = t))

    expect(advances).toHaveLength(0)
    expect(restarts).toHaveLength(1)
    expect(restarts[0].lineId).toBe("l1")
    expect(takes).toHaveLength(2)
    expect(takes[0].lineId).toBe("l1")
    expect(takes[0].incomplete).toBe(true)
    expect(takes[0].isRestart).toBe(true)
    expect(takes[1].lineId).toBe("l1")
    expect(takes[1].incomplete).toBe(false)
    // Cut landed near the 0.25s pause at 1.80..2.05s (midpoint ~1.925s).
    expect(Math.abs(takes[0].cutAtSec! - 1.925)).toBeLessThan(0.25)
  })

  it("never advances on noise or unrelated ad-libs in flow mode", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger

    const script: ScriptLine[] = [
      { id: "l1", text: "My neighbour's cat has never once been on time." },
      { id: "l2", text: "Breakfast is at seven." },
    ]
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async () => ""),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    const advances: AdvanceEvent[] = []
    rec.onAdvance = ev => advances.push(ev)
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLineWindow(script, 0)
    rec.arm()

    await feedAsync(listener!, [silence(0.5), voice(1.5), silence(1.3)])

    expect(advances).toHaveLength(0)
    expect(takes).toHaveLength(1)
    expect(takes[0].incomplete).toBe(true)
    expect(takes[0].incompleteReason).toBe("unmatched")
  })

  it("does not split a line containing [pause] on a 1.5 s silence in flow mode", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger

    const script: ScriptLine[] = [
      { id: "l1", text: "Nobody checks [pause] the label." },
      { id: "l2", text: "Next sentence starts here." },
    ]
    let simT = 0
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async () => (simT < 2.8 ? "Nobody checks" : "Nobody checks the label")),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onTake = t => {
      takes.push(t)
      rec.arm()
    }
    rec.attach()
    rec.setLineWindow(script, 0)
    rec.arm()

    // 1.5s mid-line pause is < 2.5s so it stays one take; 2.8s trailing silence finishes it.
    await feedAsync(listener!, [silence(0.4), voice(1.0), silence(1.5), voice(1.0), silence(2.8)], t => (simT = t))

    expect(takes).toHaveLength(1)
    expect(takes[0].incomplete).toBe(false)
    expect(takes[0].durationSec).toBeGreaterThan(3.4)
  })

  it("keeps an audible ending tag ([sigh]) inside the earlier take", async () => {
    let listener: FrameListener | null = null
    const engine = { subscribe: (f: FrameListener) => ((listener = f), () => (listener = null)) } as unknown as AudioEngine
    const tagger = { ready: false } as unknown as SoundTagger

    const script: ScriptLine[] = [
      { id: "l1", text: "So last week, she moved breakfast to eight. [sigh]" },
      { id: "l2", text: "Boom. Seven forty-five. Waiting at the door." },
    ]
    // 0.4s preroll + 1.6s line 1 words (0.4..2.0) + 0.2s gap1 (2.0..2.2) + 0.35s sigh (2.2..2.55)
    // + 0.2s gap2 (2.55..2.75) + 1.5s line 2 (2.75..4.25) + 1.3s trailing silence
    const segments: Segment[] = [
      silence(0.4),
      voice(1.6),
      silence(0.2),
      voice(0.35),
      silence(0.2),
      voice(1.5),
      silence(1.3),
    ]

    let simT = 0
    let idx = 0
    const local = {
      status: { live: "ready (wasm)", words: "not loaded" },
      live: vi.fn(async (_audio: Float32Array, priority = false) => {
        if (priority) return "Boom seven forty five waiting at the door"
        if (idx === 0) {
          if (simT < 3.55) return "So last week she moved breakfast to eight"
          return "So last week she moved breakfast to eight Boom seven forty five"
        }
        return "Boom seven forty five waiting at the door"
      }),
    } as unknown as LocalSTT

    const rec = new Recorder(engine, tagger, local, null, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    const takes: FinishedTake[] = []
    rec.onAdvance = ev => {
      idx = ev.toIndex
      rec.setLineWindow(script, ev.toIndex)
    }
    rec.onTake = t => {
      takes.push(t)
      if (!t.flowCut) rec.arm()
    }
    rec.attach()
    rec.setLineWindow(script, 0)
    rec.arm()

    await feedAsync(listener!, segments, t => (simT = t))

    expect(takes).toHaveLength(2)
    expect(takes[0].lineId).toBe("l1")
    // Cut must land in gap2 (~2.55..2.75s), after the sigh (2.2..2.55s), not in gap1 (~2.1s).
    expect(takes[0].cutAtSec!).toBeGreaterThan(2.45)
    expect(takes[0].cutAtSec!).toBeLessThan(2.85)
  })
})
