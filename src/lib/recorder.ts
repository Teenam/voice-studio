// The take recorder: cuts takes by silence (the script asks for ~1 s between lines),
// follows the words when a speech engine is on, and gathers the meter and sound tags.
import { PitchDetector } from "pitchy"
import type { AudioEngine } from "./audio-engine"
import { FRAME_SIZE } from "./audio-engine"
import type { SoundTagger } from "./sound-tagger"
import type { LocalSTT, BrowserSTT } from "./stt"
import type { MeterSample, SoundEvent } from "./types"
import { concat, resampleTo16k } from "./wav"
import { computeSpeechRecognitionTokenIndex } from "./speech-matcher"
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

export interface FinishedTake {
  samples: Float32Array
  sampleRate: number
  audio16k: Float32Array
  meter: MeterSample[]
  sounds: SoundEvent[]
  liveText: string
  incomplete: boolean
  voicedSec: number
  durationSec: number
}

export interface RecorderOptions {
  silenceSec: number
  soundThreshold: number
  engine: "local" | "browser" | "off"
}

const YAMNET_WIN = 15600 // 0.975 s at 16 kHz
const PREROLL_SEC = 0.4
const TAIL_SEC = 0.35
const MIN_VOICED_SEC = 0.4
const COMPLETE_AT = 0.6

export class Recorder {
  phase: Phase = "idle"
  opts: RecorderOptions
  private unsub: (() => void) | null = null
  private detector = PitchDetector.forFloat32Array(FRAME_SIZE)
  private floor = -60
  private preroll: Float32Array[] = []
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
  private nextLiveAt = 0.7
  private liveText = ""
  private tokens: TextElement[] = []
  private tokenCount = 0
  private tokenIndex = -1
  private recentPitch: { t: number; st: number }[] = []
  private tags: LiveState["tags"] = []
  private energy = 0
  private sr = 48000
  onState: ((s: LiveState) => void) | null = null
  onTake: ((t: FinishedTake) => void) | null = null
  private lastEmit = 0

  constructor(
    private engine: AudioEngine,
    private tagger: SoundTagger,
    private local: LocalSTT | null,
    private browser: BrowserSTT | null,
    opts: RecorderOptions,
  ) {
    this.opts = opts
    if (browser) browser.onText = text => this.setLiveText(text)
  }

  attach() {
    this.unsub?.()
    this.unsub = this.engine.subscribe((f, sr) => this.onFrame(f, sr))
  }

  detach() {
    this.unsub?.()
    this.unsub = null
    this.phase = "idle"
    this.browser?.stop()
  }

  setLine(text: string) {
    this.tokens = lineTokens(text)
    this.tokenCount = this.tokens.filter(t => t.type === "TOKEN").length
    this.tokenIndex = -1
  }

  arm() {
    if (this.phase === "recording" || this.phase === "finishing") return
    this.phase = "armed"
    this.emit(true)
  }

  disarm() {
    if (this.phase === "recording") this.finish(false, true)
    this.phase = "idle"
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
    if (this.phase === "recording") this.finish(true)
  }

  /** Throw the current take away and wait for the line again. */
  discard() {
    if (this.phase === "recording") {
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
    this.nextLiveAt = 0.7
    this.liveText = ""
    this.tokenIndex = -1
    this.recentPitch = []
    this.browser?.reset()
  }

  private begin() {
    this.reset()
    this.phase = "recording"
    for (const p of this.preroll) this.push(p)
    this.preroll = []
    if (this.opts.engine === "browser") this.browser?.start()
    this.emit(true)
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
      this.preroll.push(new Float32Array(frame))
      while (this.preroll.length * dur > PREROLL_SEC) this.preroll.shift()
      this.speakingFrames = speaking ? this.speakingFrames + 1 : 0
      if (this.speakingFrames >= 2) this.begin()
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
      if (this.opts.engine === "local" && t >= this.nextLiveAt) {
        this.nextLiveAt = t + 0.7
        this.runLive()
      }
      if (t - this.lastVoiceT >= this.opts.silenceSec && this.voicedSec >= MIN_VOICED_SEC) {
        this.finish(false)
      } else if (t - this.lastVoiceT >= this.opts.silenceSec + 1.5 && this.voicedSec < MIN_VOICED_SEC) {
        // A click or a cough, not a reading: drop it and keep waiting.
        this.reset()
        this.phase = "armed"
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
      if (score < this.opts.soundThreshold) continue
      this.tags.push({ tag, score, at: performance.now() })
      const prev = [...this.sounds].reverse().find(s => s.label === tag)
      if (prev && start <= prev.end + 0.3) {
        prev.end = round(t, 3)
        prev.score = Math.max(prev.score, round(score, 3))
      } else this.sounds.push({ label: tag, start: round(start, 3), end: round(t, 3), score: round(score, 3) })
    }
  }

  private async runLive() {
    if (!this.local || !this.local.status.live.startsWith("ready")) return
    const audio = this.last16(16000 * 20)
    const text = await this.local.live(new Float32Array(audio))
    if (text !== null && this.phase === "recording") this.setLiveText(text)
  }

  private setLiveText(text: string) {
    this.liveText = text
    if (this.tokenCount && text) {
      this.tokenIndex = computeSpeechRecognitionTokenIndex(digitsToWords(text), this.tokens, 0)
    }
    this.emit(true)
  }

  private progress() {
    if (this.tokenIndex < 0 || !this.tokenCount) return 0
    const done = this.tokens.slice(0, this.tokenIndex + 1).filter(t => t.type === "TOKEN").length
    return done / this.tokenCount
  }

  private hasEngine() {
    if (this.opts.engine === "local") return !!this.local?.status.live.startsWith("ready")
    if (this.opts.engine === "browser") return !!this.browser?.supported
    return false
  }

  private async finish(forcedComplete: boolean, silent = false) {
    this.phase = "finishing"
    this.emit(true)
    const sr = this.sr
    const keep = Math.min(this.t, this.lastVoiceT + TAIL_SEC)
    const all = concat(this.chunks)
    const samples = all.slice(0, Math.floor(keep * sr))
    const audio16k = resampleTo16k(samples, sr)
    if (this.opts.engine === "local" && this.hasEngine()) {
      const text = await this.local!.live(audio16k)
      if (text !== null) this.setLiveText(text)
    }
    if (this.opts.engine === "browser") this.browser?.stop()
    const incomplete = !forcedComplete && this.hasEngine() && this.progress() < COMPLETE_AT
    const take: FinishedTake = {
      samples,
      sampleRate: sr,
      audio16k,
      meter: this.meter.filter(m => m.t <= keep),
      sounds: this.sounds.filter(s => s.start <= keep),
      liveText: this.liveText,
      incomplete,
      voicedSec: this.voicedSec,
      durationSec: round(samples.length / sr, 3),
    }
    this.reset()
    this.phase = "idle"
    if (!silent && take.voicedSec >= MIN_VOICED_SEC) this.onTake?.(take)
    this.emit(true)
  }

  private emit(force: boolean, db = -90, pitchHz: number | null = null) {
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
    this.onState?.({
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
    })
  }
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d
