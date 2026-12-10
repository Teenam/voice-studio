// The take recorder: cuts takes by silence (the script asks for ~1 s between lines),
// follows the words when a speech engine is on, and gathers the meter and sound tags.
import { PitchDetector } from "pitchy"
import type { AudioEngine } from "./audio-engine"
import { FRAME_SIZE } from "./audio-engine"
import type { SoundTagger } from "./sound-tagger"
import type { LocalSTT, BrowserSTT } from "./stt"
import type { MeterSample, SoundEvent } from "./types"
import { concat, resampleTo16k } from "./wav"
import { matchLiveTokenIndex } from "./speech-matcher"
import { lineTokens } from "./script"
import type { TextElement } from "./word-tokenizer"
import { digitsToWords } from "./numbers"

export type Phase = "idle" | "armed" | "recording" | "finishing"

export interface LiveState {
  phase: Phase
  db: number
  floor: number
  pitchHz: number | null
  energy: number
  lively: number
  wpm: number | null
  elapsed: number
  liveText: string
  /** Index into the line's tokens of the last word matched. -1 = none. */
  tokenIndex: number
  progress: number
  tags: { tag: string; score: number; at: number }[]
}

export interface PrompterState {
  phase: Phase
  tokenIndex: number
}

export interface FinishedTake {
  samples: Float32Array
  sampleRate: number
  audio16k: Float32Array
  meter: MeterSample[]
  sounds: SoundEvent[]
  liveText: string
  incomplete: boolean
  incompleteReason?: "loading" | "unmatched" | "early"
  voicedSec: number
  durationSec: number
}

export interface RecorderOptions {
  silenceSec: number
  soundThreshold: number
  engine: "local" | "browser" | "off"
}

type PrerollFrame = {
  frame: Float32Array
  speaking: boolean
  db: number
  pitchHz: number | null
}

const YAMNET_WIN = 15600 // 0.975 s at 16 kHz
const PREROLL_SEC = 0.4
const MAX_PENDING_PREROLL_SEC = 10
const TAIL_SEC = 0.35
const MIN_VOICED_SEC = 0.4
const COMPLETE_AT = 0.5
const LIVE_WIN_SEC = 7
const FINAL_WIN_SEC = 8
const FIRST_LIVE_AT = 0.5
const FINAL_LIVE_TIMEOUT_MS = 6000

export class Recorder {
  phase: Phase = "idle"
  private _opts: RecorderOptions
  private unsub: (() => void) | null = null
  private detector = PitchDetector.forFloat32Array(FRAME_SIZE)
  private floor = -60
  private preroll: PrerollFrame[] = []
  private speechDuringFinish = false
  private lineText = ""
  private chunks: Float32Array[] = []
  private chunks16: Float32Array[] = []
  private len16 = 0
  private t = 0
  private lastVoiceT = 0
  private voicedSec = 0
  private speakingFrames = 0
  private meter: MeterSample[] = []
  private sounds: SoundEvent[] = []
  private nextTagAt = 0.5
  private nextLiveAt = FIRST_LIVE_AT
  private liveInFlight = false
  private lastLiveVoiceT = -1
  private takeGen = 0
  private liveText = ""
  private tokens: TextElement[] = []
  private tokenCount = 0
  private tokenIndex = -1
  private recentPitch: { t: number; st: number }[] = []
  private tags: LiveState["tags"] = []
  private energy = 0
  private sr = 48000
  onState: ((s: LiveState) => void) | null = null
  onPrompterState: ((s: PrompterState) => void) | null = null
  onTake: ((t: FinishedTake) => void) | null = null
  private stateListeners = new Set<(s: LiveState) => void>()
  private lastEmit = 0
  private lastPrompterPhase: Phase = "idle"
  private lastPrompterToken = -1

  constructor(
    private engine: AudioEngine,
    private tagger: SoundTagger,
    private local: LocalSTT | null,
    private browser: BrowserSTT | null,
    opts: RecorderOptions,
  ) {
    this._opts = opts
    if (browser) {
      browser.onText = text => {
        if (this.phase === "recording") this.setLiveText(text)
      }
    }
  }

  get opts(): RecorderOptions {
    return this._opts
  }

  set opts(next: RecorderOptions) {
    const prev = this._opts
    this._opts = next
    if (prev.engine === "browser" && next.engine !== "browser") {
      this.browser?.stop()
    } else if (prev.engine !== "browser" && next.engine === "browser" && (this.phase === "armed" || this.phase === "recording")) {
      this.browser?.start()
    }
  }

  subscribeState(fn: (s: LiveState) => void) {
    this.stateListeners.add(fn)
    return () => {
      this.stateListeners.delete(fn)
    }
  }

  attach() {
    this.unsub?.()
    this.unsub = this.engine.subscribe((f, sr) => this.onFrame(f, sr))
  }

  detach() {
    this.unsub?.()
    this.unsub = null
    this.takeGen++
    this.phase = "idle"
    this.preroll = []
    this.speakingFrames = 0
    this.speechDuringFinish = false
    this.browser?.stop()
    this.emit(true)
  }

  setLine(text: string) {
    if (text === this.lineText) return
    this.lineText = text
    this.tokens = lineTokens(text)
    this.tokenCount = this.tokens.filter(t => t.type === "TOKEN").length
    this.tokenIndex = -1
    this.emitPrompter()
  }

  arm() {
    if (!this.unsub || this.phase === "recording" || this.phase === "finishing") return
    this.phase = "armed"
    if (this._opts.engine === "browser") this.browser?.start()
    if (this.speechDuringFinish) {
      this.speechDuringFinish = false
      this.begin()
      return
    }
    this.emit(true)
  }

  disarm() {
    if (this.phase === "recording") void this.finish(false, true)
    this.takeGen++
    this.phase = "idle"
    this.preroll = []
    this.speakingFrames = 0
    this.speechDuringFinish = false
    this.browser?.stop()
    this.emit(true)
  }

  /** Start a take now, without waiting for speech. */
  forceStart() {
    if (this.phase === "recording") return
    this.begin()
  }

  /** End the take now and count it as complete. */
  forceStop() {
    if (this.phase === "recording") void this.finish(true)
  }

  /** Throw the current take away and wait for the line again. */
  discard() {
    if (this.phase === "recording") {
      this.takeGen++
      this.reset()
      this.phase = "armed"
      this.emit(true)
    }
  }

  private reset() {
    this.chunks = []
    this.chunks16 = []
    this.len16 = 0
    this.t = 0
    this.lastVoiceT = 0
    this.voicedSec = 0
    this.meter = []
    this.sounds = []
    this.nextTagAt = 0.5
    this.nextLiveAt = FIRST_LIVE_AT
    this.lastLiveVoiceT = -1
    this.liveText = ""
    this.tokenIndex = -1
    this.recentPitch = []
    this.browser?.reset()
  }

  private begin() {
    this.reset()
    this.takeGen++
    this.phase = "recording"
    this.speechDuringFinish = false
    for (const p of this.preroll) {
      this.push(p.frame)
      if (p.speaking) {
        this.lastVoiceT = this.t
        this.voicedSec += p.frame.length / this.sr
      }
      this.meter.push({ t: round(this.t, 3), db: round(p.db, 1), pitchHz: p.pitchHz ? round(p.pitchHz, 1) : null })
      if (p.pitchHz) {
        this.recentPitch.push({ t: this.t, st: 12 * Math.log2(p.pitchHz / 110) })
      }
    }
    this.preroll = []
    this.speakingFrames = 0
    if (this._opts.engine === "browser") this.browser?.start()
    this.emit(true)
    if (this.t - this.lastVoiceT >= this._opts.silenceSec && this.voicedSec >= MIN_VOICED_SEC) {
      void this.finish(false)
    }
  }

  private push(frame: Float32Array) {
    const copy = new Float32Array(frame)
    this.chunks.push(copy)
    const f16 = resampleTo16k(copy, this.sr)
    this.chunks16.push(f16)
    this.len16 += f16.length
    this.t += copy.length / this.sr
  }

  private onFrame(frame: Float32Array, sr: number) {
    this.sr = sr
    const dur = frame.length / sr
    let sum = 0
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
    const db = 10 * Math.log10(sum / frame.length + 1e-12)
    const thr = Math.max(this.floor + 12, -52)
    const speaking = db > thr
    if (!speaking && db < this.floor + 6) this.floor = this.floor * 0.97 + db * 0.03
    if (db < this.floor) this.floor = this.floor * 0.8 + db * 0.2

    let pitchHz: number | null = null
    if (speaking) {
      const [p, clarity] = this.detector.findPitch(frame, sr)
      if (clarity > 0.85 && p > 60 && p < 600) pitchHz = p
    }
    const target = Math.max(0, Math.min(1, (db - (this.floor + 8)) / 40))
    this.energy = this.energy * 0.8 + target * 0.2

    if (this.phase === "armed") {
      this.preroll.push({ frame: new Float32Array(frame), speaking, db, pitchHz })
      while (this.preroll.length * dur > PREROLL_SEC) this.preroll.shift()
      this.speakingFrames = speaking ? this.speakingFrames + 1 : 0
      if (this.speakingFrames >= 2) this.begin()
    } else if (this.phase === "finishing" || (this.phase === "idle" && this.speechDuringFinish)) {
      this.preroll.push({ frame: new Float32Array(frame), speaking, db, pitchHz })
      if (!this.speechDuringFinish) {
        while (this.preroll.length * dur > PREROLL_SEC) this.preroll.shift()
        this.speakingFrames = speaking ? this.speakingFrames + 1 : 0
        if (this.speakingFrames >= 2) this.speechDuringFinish = true
      } else {
        while (this.preroll.length * dur > MAX_PENDING_PREROLL_SEC) this.preroll.shift()
      }
    } else if (this.phase === "idle") {
      this.preroll.push({ frame: new Float32Array(frame), speaking, db, pitchHz })
      while (this.preroll.length * dur > PREROLL_SEC) this.preroll.shift()
    } else if (this.phase === "recording") {
      this.push(frame)
      const t = this.t
      if (speaking) {
        this.lastVoiceT = t
        this.voicedSec += dur
      }
      this.meter.push({ t: round(t, 3), db: round(db, 1), pitchHz: pitchHz ? round(pitchHz, 1) : null })
      if (pitchHz) {
        this.recentPitch.push({ t, st: 12 * Math.log2(pitchHz / 110) })
      }
      this.recentPitch = this.recentPitch.filter(p => p.t > t - 3)
      if (t >= this.nextTagAt) {
        this.nextTagAt = t + 0.5
        this.runTagger(t)
      }
      if (this._opts.engine === "local" && !this.liveInFlight && t >= this.nextLiveAt && this.lastVoiceT > this.lastLiveVoiceT) {
        void this.runLive()
      }
      if (t - this.lastVoiceT >= this._opts.silenceSec && this.voicedSec >= MIN_VOICED_SEC) {
        void this.finish(false)
      } else if (t - this.lastVoiceT >= this._opts.silenceSec + 1.5 && this.voicedSec < MIN_VOICED_SEC) {
        // A click or a cough, not a reading: drop it and keep waiting.
        this.takeGen++
        this.reset()
        this.phase = "armed"
        this.emit(true)
      }
    }
    this.tags = this.tags.filter(x => performance.now() - x.at < 2500)
    this.emit(false, db, pitchHz)
  }

  private last16(n: number) {
    const all = concat(this.chunks16)
    this.chunks16 = [all]
    return all.subarray(Math.max(0, all.length - n))
  }

  private runTagger(t: number) {
    if (!this.tagger.ready || this.len16 < 8000) return
    const win = this.last16(YAMNET_WIN)
    const { tags } = this.tagger.classify(win)
    const start = Math.max(0, t - win.length / 16000)
    for (const { tag, score } of tags) {
      if (score < this._opts.soundThreshold) continue
      this.tags.push({ tag, score, at: performance.now() })
      const prev = [...this.sounds].reverse().find(s => s.label === tag)
      if (prev && start <= prev.end + 0.3) {
        prev.end = round(t, 3)
        prev.score = Math.max(prev.score, round(score, 3))
      } else this.sounds.push({ label: tag, start: round(start, 3), end: round(t, 3), score: round(score, 3) })
    }
  }

  private async runLive() {
    if (!this.local || !this.local.status.live.startsWith("ready") || this.liveInFlight) return
    const gen = this.takeGen
    this.liveInFlight = true
    this.lastLiveVoiceT = this.lastVoiceT
    const t0 = performance.now()
    try {
      const audio = this.last16(16000 * LIVE_WIN_SEC).slice()
      const text = await this.local.live(audio, false)
      const elapsedSec = (performance.now() - t0) / 1000
      if (gen === this.takeGen && this.phase === "recording") {
        const gap = Math.max(0.2, Math.min(0.5, elapsedSec * 0.25))
        this.nextLiveAt = this.t + gap
        if (text !== null) this.setLiveText(text)
      }
    } finally {
      this.liveInFlight = false
    }
  }

  private setLiveText(text: string) {
    const prevText = this.liveText
    const prevToken = this.tokenIndex
    this.liveText = text
    if (this.tokenCount && text) {
      this.tokenIndex = matchLiveTokenIndex(digitsToWords(text), this.tokens, this.tokenIndex)
    }
    if (this.liveText !== prevText || this.tokenIndex !== prevToken) {
      this.emit(true)
    }
  }

  private progress() {
    return progressOf(this.tokens, this.tokenCount, this.tokenIndex)
  }

  private hasEngine() {
    if (this._opts.engine === "local") return !!this.local?.status.live.startsWith("ready")
    if (this._opts.engine === "browser") return !!this.browser?.supported
    return false
  }

  private async finish(forcedComplete: boolean, silent = false) {
    if (silent) {
      this.takeGen++
      this.reset()
      this.phase = "idle"
      this.emit(true)
      return
    }

    const gen = ++this.takeGen
    const sr = this.sr
    const keep = Math.min(this.t, this.lastVoiceT + TAIL_SEC)
    const all = concat(this.chunks)
    const samples = all.slice(0, Math.floor(keep * sr))
    const audio16k = resampleTo16k(samples, sr)
    const meter = this.meter.filter(m => m.t <= keep)
    const sounds = this.sounds.filter(s => s.start <= keep)
    const voicedSec = this.voicedSec
    const snapTokens = this.tokens
    const snapTokenCount = this.tokenCount
    let snapLiveText = this.liveText
    let snapTokenIndex = this.tokenIndex

    // Seed preroll with trailing silent frames after `keep` so speech starting immediately
    // during finishing still gets room-tone preroll before the first word.
    const keepChunkIdx = Math.ceil((keep * sr) / FRAME_SIZE)
    const trailing = this.chunks.slice(keepChunkIdx)
    const maxPrerollFrames = Math.max(1, Math.floor((PREROLL_SEC * sr) / FRAME_SIZE))
    this.preroll = trailing.slice(-maxPrerollFrames).map(frame => ({
      frame,
      speaking: false,
      db: this.floor,
      pitchHz: null,
    }))
    this.speakingFrames = 0
    this.speechDuringFinish = false

    this.phase = "finishing"
    this.emit(true)

    if (this._opts.engine === "local" && this.hasEngine()) {
      const maxFinal = 16000 * FINAL_WIN_SEC
      const finalAudio = audio16k.length > maxFinal ? audio16k.subarray(audio16k.length - maxFinal).slice() : audio16k
      const text = await withTimeout(this.local!.live(finalAudio, true), FINAL_LIVE_TIMEOUT_MS)
      if (this.phase !== "finishing" || this.takeGen !== gen) {
        // Mic turned off while the last transcription ran: the take was already complete, keep it.
        if (voicedSec >= MIN_VOICED_SEC) {
          const liveText = text ?? snapLiveText
          this.onTake?.({ samples, sampleRate: sr, audio16k, meter, sounds, liveText, incomplete: false, voicedSec, durationSec: round(samples.length / sr, 3) })
        }
        return
      }
      if (text !== null) {
        snapLiveText = text
        this.liveText = text
        if (snapTokenCount && text) {
          snapTokenIndex = matchLiveTokenIndex(digitsToWords(text), snapTokens, snapTokenIndex)
          this.tokenIndex = snapTokenIndex
        }
        this.emit(true)
      }
    }

    const heardTokens = snapLiveText ? lineTokens(digitsToWords(snapLiveText)).filter(t => t.type === "TOKEN") : []
    const hasUsableText = heardTokens.length > 0 && snapTokenIndex >= 0
    const prog = progressOf(snapTokens, snapTokenCount, snapTokenIndex)
    let incomplete = false
    let incompleteReason: FinishedTake["incompleteReason"]
    if (!forcedComplete && this._opts.engine !== "off") {
      if (!this.hasEngine()) {
        incomplete = true
        incompleteReason = "loading"
      } else if (snapTokenCount > 0 && !hasUsableText) {
        incomplete = true
        incompleteReason = "unmatched"
      } else if (snapTokenCount >= 3 && prog < COMPLETE_AT && heardTokens.length < snapTokenCount * 0.6) {
        incomplete = true
        incompleteReason = "early"
      }
    }

    const take: FinishedTake = {
      samples,
      sampleRate: sr,
      audio16k,
      meter,
      sounds,
      liveText: snapLiveText,
      incomplete,
      incompleteReason,
      voicedSec,
      durationSec: round(samples.length / sr, 3),
    }

    this.reset()
    this.phase = "idle"
    if (take.voicedSec >= MIN_VOICED_SEC) this.onTake?.(take)
    this.emit(true)
  }

  private emitPrompter() {
    if (this.phase !== this.lastPrompterPhase || this.tokenIndex !== this.lastPrompterToken) {
      this.lastPrompterPhase = this.phase
      this.lastPrompterToken = this.tokenIndex
      this.onPrompterState?.({ phase: this.phase, tokenIndex: this.tokenIndex })
    }
  }

  private emit(force: boolean, db = -90, pitchHz: number | null = null) {
    this.emitPrompter()
    const now = performance.now()
    if (!force && now - this.lastEmit < 50) return
    this.lastEmit = now
    const st = this.recentPitch.map(p => p.st)
    let lively = 0
    if (st.length > 4) {
      const mean = st.reduce((a, b) => a + b, 0) / st.length
      const sd = Math.sqrt(st.reduce((a, b) => a + (b - mean) ** 2, 0) / st.length)
      lively = Math.min(1, sd / 5)
    }
    const words = this.liveText ? this.liveText.split(/\s+/).length : 0
    const state: LiveState = {
      phase: this.phase,
      db,
      floor: this.floor,
      pitchHz,
      energy: this.energy,
      lively,
      wpm: this.voicedSec > 1 && words ? Math.round((words / this.voicedSec) * 60) : null,
      elapsed: this.t,
      liveText: this.liveText,
      tokenIndex: this.tokenIndex,
      progress: this.progress(),
      tags: this.tags,
    }
    this.onState?.(state)
    for (const fn of this.stateListeners) fn(state)
  }
}

function progressOf(tokens: TextElement[], tokenCount: number, tokenIndex: number) {
  if (tokenIndex < 0 || !tokenCount) return 0
  const done = tokens.slice(0, tokenIndex + 1).filter(t => t.type === "TOKEN").length
  return done / tokenCount
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then(
      v => {
        clearTimeout(timer)
        resolve(v)
      },
      () => {
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d
