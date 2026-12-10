import { describe, expect, it, vi } from "vitest"
import { PlaybackController, setAudioSessionType, type AudioSessionType, type PlayableAudio } from "./playback"
import { Recorder, type PrompterState } from "./recorder"
import type { AudioEngine, FrameListener } from "./audio-engine"
import type { SoundTagger } from "./sound-tagger"
import { frames, render, silence, voice } from "../test/signals"

function fakeAudio(): PlayableAudio & { paused: number } {
  return {
    muted: true,
    volume: 0.2,
    paused: 0,
    pause() {
      this.paused++
    },
  }
}

describe("setAudioSessionType", () => {
  it("returns false cleanly when navigator.audioSession is unavailable", () => {
    expect(setAudioSessionType("playback", {})).toBe(false)
    expect(setAudioSessionType("auto", undefined)).toBe(false)
  })

  it("sets audioSession.type when supported", () => {
    const nav = { audioSession: { type: "auto" as AudioSessionType } }
    expect(setAudioSessionType("playback", nav)).toBe(true)
    expect(nav.audioSession.type).toBe("playback")
    expect(setAudioSessionType("auto", nav)).toBe(true)
    expect(nav.audioSession.type).toBe("auto")
  })
})

describe("PlaybackController", () => {
  it("stops the mic, notifies UI, unmutes audio, and switches audioSession to playback and back", async () => {
    let micOn = true
    const nav = { audioSession: { type: "auto" as AudioSessionType } }
    const stopMic = vi.fn(async () => {
      micOn = false
    })
    const onMicStoppedForPlayback = vi.fn()
    const ctrl = new PlaybackController({
      isMicOn: () => micOn,
      stopMic,
      onMicStoppedForPlayback,
      nav,
    })

    const el = fakeAudio()
    await ctrl.handlePlay(el)

    expect(el.muted).toBe(false)
    expect(el.volume).toBe(1)
    expect(stopMic).toHaveBeenCalledTimes(1)
    expect(onMicStoppedForPlayback).toHaveBeenCalledTimes(1)
    expect(micOn).toBe(false)
    expect(nav.audioSession.type).toBe("playback")

    ctrl.handleStop(el)
    expect(nav.audioSession.type).toBe("auto")
  })

  it("does not stop mic or show mic-off notice when mic is already off", async () => {
    const nav = { audioSession: { type: "auto" as AudioSessionType } }
    const stopMic = vi.fn()
    const onMicStoppedForPlayback = vi.fn()
    const ctrl = new PlaybackController({
      isMicOn: () => false,
      stopMic,
      onMicStoppedForPlayback,
      nav,
    })

    const el = fakeAudio()
    await ctrl.handlePlay(el)

    expect(stopMic).not.toHaveBeenCalled()
    expect(onMicStoppedForPlayback).not.toHaveBeenCalled()
    expect(el.muted).toBe(false)
    expect(el.volume).toBe(1)
    expect(nav.audioSession.type).toBe("playback")

    ctrl.handleStop(el)
    expect(nav.audioSession.type).toBe("auto")
  })

  it("pauses previous take and keeps playback session when switching takes", async () => {
    const nav = { audioSession: { type: "auto" as AudioSessionType } }
    const ctrl = new PlaybackController({ isMicOn: () => false, stopMic: vi.fn(), nav })

    const a = fakeAudio()
    const b = fakeAudio()
    await ctrl.handlePlay(a)
    expect(nav.audioSession.type).toBe("playback")

    await ctrl.handlePlay(b)
    expect(a.paused).toBe(1)
    // Pause event from take A arrives after B starts — must not drop session to "auto".
    ctrl.handleStop(a)
    expect(nav.audioSession.type).toBe("playback")

    ctrl.handleStop(b)
    expect(nav.audioSession.type).toBe("auto")
  })

  it("does not restore playback session if take stops while stopMic is still resolving", async () => {
    let resolveStop!: () => void
    const stopMic = vi.fn(
      () =>
        new Promise<void>(r => {
          resolveStop = r
        }),
    )
    const nav = { audioSession: { type: "auto" as AudioSessionType } }
    const ctrl = new PlaybackController({ isMicOn: () => true, stopMic, nav })

    const el = fakeAudio()
    const playPromise = ctrl.handlePlay(el)
    expect(nav.audioSession.type).toBe("playback")

    ctrl.handleStop(el)
    expect(nav.audioSession.type).toBe("auto")

    resolveStop()
    await playPromise
    expect(nav.audioSession.type).toBe("auto")
  })

  it("stopAll pauses active takes and resets audioSession to auto", async () => {
    const nav = { audioSession: { type: "auto" as AudioSessionType } }
    const ctrl = new PlaybackController({ isMicOn: () => false, stopMic: vi.fn(), nav })
    const el = fakeAudio()
    await ctrl.handlePlay(el)
    expect(nav.audioSession.type).toBe("playback")

    ctrl.stopAll()
    expect(el.paused).toBe(1)
    expect(ctrl.playingCount).toBe(0)
    expect(nav.audioSession.type).toBe("auto")
  })

  it("cleanly resets Recorder and Prompter state when playback interrupts an active recording", async () => {
    const SR = 48000
    let listener: FrameListener | null = null
    const engine = {
      sampleRate: SR,
      subscribe: (fn: FrameListener) => {
        listener = fn
        return () => {
          listener = null
        }
      },
      stop: vi.fn(async () => {}),
    } as unknown as AudioEngine
    const tagger = { ready: false, classify: () => [] } as unknown as SoundTagger
    const rec = new Recorder(engine, tagger, null, null, { silenceSec: 1, soundThreshold: 0.25, engine: "off" })
    const prompterStates: PrompterState[] = []
    rec.onPrompterState = s => prompterStates.push(s)
    rec.setLine("Hello world this is a test line", "l1")
    rec.attach()
    rec.arm()

    // Drive Recorder into active recording phase.
    for (const f of frames(render([silence(0.5), voice(0.6)]))) listener!(f, SR)
    expect(rec.phase).toBe("recording")

    let micOn = true
    const nav = { audioSession: { type: "auto" as AudioSessionType } }
    const ctrl = new PlaybackController({
      isMicOn: () => micOn,
      stopMic: async () => {
        rec.disarm()
        rec.detach()
        micOn = false
        await engine.stop()
      },
      nav,
    })

    const el = fakeAudio()
    await ctrl.handlePlay(el)

    expect(micOn).toBe(false)
    expect(rec.phase).toBe("idle")
    expect(listener).toBeNull()
    expect(prompterStates[prompterStates.length - 1]).toMatchObject({ phase: "idle", tokenIndex: -1, ghostTokenIndex: -1 })
    expect(nav.audioSession.type).toBe("playback")
  })
})
