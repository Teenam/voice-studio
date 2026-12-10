// The take recorder: cuts takes continuously on flow advance/restart when a speech engine is ready,
// falls back to silence cuts (or when the reader pauses), and gathers the meter and sound tags.
import { PitchDetector } from "pitchy"
import type { AudioEngine } from "./audio-engine"
import { FRAME_SIZE } from "./audio-engine"
import type { SoundTagger } from "./sound-tagger"
import type { LocalSTT, BrowserSTT } from "./stt"
import type { MeterSample, ScriptLine, SoundEvent } from "./types"
import { resampleTo16k } from "./wav"
import { matchLiveTokenIndex } from "./speech-matcher"
import { lineTags, lineTokens } from "./script"
import type { TextElement } from "./word-tokenizer"
import { digitsToWords } from "./numbers"
import { matchFlow, splitTranscriptAtWord, type FlowLine, type FlowMatchResult } from "./flow-matcher"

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
  /** Previous attempt's highest tokenIndex shown briefly as a faint ghost on restart (-1 = none). */
  ghostTokenIndex: number
  /** Monotonic counter incremented on each restart. */
  restartSeq: number
}

export interface FinishedTake {
  /** Explicit id of the script line this take belongs to (may no longer be `current`). */
  lineId?: string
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
  /** True when emitted from continuous flow capture (advance or restart) while recording continues. */
  flowCut?: boolean
  /** True when this take is an aborted attempt cut because the reader restarted the same line. */
  isRestart?: boolean
  /** Session timestamp (s) of the retroactive boundary cut (present for flow cuts). */
  cutAtSec?: number
}

export interface AdvanceEvent {
  fromLineId: string
  toLineId: string
  toIndex: number
  tokenIndex: number
  cutAtSec: number
}

export interface RestartEvent {
  lineId: string
  prevTokenIndex: number
  tokenIndex: number
  cutAtSec: number
}

export interface RecorderOptions {
  silenceSec: number
  soundThreshold: number
  engine: "local" | "browser" | "off"
  autoAdvance?: boolean
}

type PrerollFrame = {
  frame: Float32Array
  speaking: boolean
  db: number
  pitchHz: number | null
}

type InternalMeterSample = {
  t: number
  db: number
  pitchHz: number | null
  speaking: boolean
  dur: number
}

const YAMNET_WIN = 15600 // 0.975 s at 16 kHz
const PREROLL_SEC = 0.4
const MAX_PENDING_PREROLL_SEC = 10
const TAIL_SEC = 0.35
const MIN_VOICED_SEC = 0.4
const COMPLETE_AT = 0.5
const LIVE_WIN_SEC = 8
const FINAL_WIN_SEC = 8
const FIRST_LIVE_AT = 0.5
const FINAL_LIVE_TIMEOUT_MS = 6000
const MAX_BUFFER_SEC = 60
const OVERLAP_SEC = 0.15
const PREV_LINE_GRACE_SEC = 2.0
const PAUSE_TAG_SILENCE_SEC = 2.5

const AUDIBLE_TAG = /\b(sigh|laugh|chuckle|giggle|breath|inhale|exhale|gasp|groan|snort|yawn|cough|sniff|huff|scoff)\b/i

function endsWithAudibleTag(text: string): boolean {
  const m = text.trimEnd().match(/\[([^\]]+)\]\s*$/)
  return !!m && AUDIBLE_TAG.test(m[1])
}

export class Recorder {
  phase: Phase = "idle"
  private _opts: RecorderOptions
  private unsub: (() => void) | null = null
  private detector = PitchDetector.forFloat32Array(FRAME_SIZE)
  private floor = -60
  private preroll: PrerollFrame[] = []
  private speechDuringFinish = false

  // Script line window
  private windowLines: FlowLine[] = []
  private windowIndex = 0
  private prevLine: FlowLine | null = null
  private prevLineUntilT = -1
  private lineId = ""
  private lineText = ""
  private tokens: TextElement[] = []
  private tokenCount = 0
  private tokenIndex = -1
  private ghostTokenIndex = -1
  private restartSeq = 0

  // Rolling PCM ring buffer (48k + 16k + meter + sounds)
  private chunks: Float32Array[] = []
  private bufSamples = 0
  private bufStartSample = 0
  private chunks16: Float32Array[] = []
  private bufSamples16 = 0
  private bufStartSample16 = 0
  private internalMeter: InternalMeterSample[] = []
  private sounds: SoundEvent[] = []
  private t = 0

  // Active take bounds within the rolling session timeline
  private takeStartT = 0
  private takeFirstVoiceT = -1
  private takeLastVoiceT = 0
  private takeVoicedSec = 0
  private speakingFrames = 0

  // Scheduling & live STT state
  private nextTagAt = 0.5
  private nextLiveAt = FIRST_LIVE_AT
  private liveInFlight = false
  private lastLiveVoiceT = -1
  private lastLivePollEndT = 0
  private lastMatchedHeardWords = 0
  private takeGen = 0
  private liveText = ""
  private prevLiveText = ""
  private recentPitch: { t: number; st: number }[] = []
  private tags: LiveState["tags"] = []
  private energy = 0
  private sr = 48000

  onState: ((s: LiveState) => void) | null = null
  onPrompterState: ((s: PrompterState) => void) | null = null
  onTake: ((t: FinishedTake) => void) | null = null
  onAdvance: ((e: AdvanceEvent) => void) | null = null
  onRestart: ((e: RestartEvent) => void) | null = null

  private stateListeners = new Set<(s: LiveState) => void>()
  private lastEmit = 0
  private lastPrompterPhase: Phase = "idle"
  private lastPrompterToken = -1
  private lastPrompterGhost = -1
  private lastPrompterRestartSeq = 0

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
        if (this.phase === "recording") this.handleLiveTranscript(text, this.t, this.takeLastVoiceT)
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
    this.prevLine = null
    this.prevLineUntilT = -1
    this.tokenIndex = -1
    this.ghostTokenIndex = -1
    this.browser?.stop()
    this.emit(true)
  }

  /** Set the full script line list and current index so flow mode can look ahead to i+1 / i+2. */
  setLineWindow(lines: ScriptLine[], currentIndex: number) {
    const clamped = lines.length ? Math.max(0, Math.min(lines.length - 1, currentIndex)) : 0
    const next = lines[clamped]
    const nextId = next?.id ?? ""
    const nextText = next?.text ?? ""
    this.windowLines = lines.map(l => ({ id: l.id, text: l.text }))
    this.windowIndex = clamped
    if (nextId === this.lineId && nextText === this.lineText) return
    this.lineId = nextId
    this.lineText = nextText
    this.tokens = lineTokens(nextText)
    this.tokenCount = this.tokens.filter(t => t.type === "TOKEN").length
    this.tokenIndex = -1
    this.prevLine = null
    this.prevLineUntilT = -1
    this.ghostTokenIndex = -1
    this.emitPrompter()
  }

  setLine(text: string, id = "") {
    if (text === this.lineText && id === this.lineId && this.windowLines.length <= 1) return
    this.windowLines = [{ id, text }]
    this.windowIndex = 0
    this.lineId = id
    this.lineText = text
    this.tokens = lineTokens(text)
    this.tokenCount = this.tokens.filter(t => t.type === "TOKEN").length
    this.tokenIndex = -1
    this.prevLine = null
    this.prevLineUntilT = -1
    this.ghostTokenIndex = -1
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
    this.prevLine = null
    this.prevLineUntilT = -1
    this.tokenIndex = -1
    this.ghostTokenIndex = -1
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

  private get bufStartT() {
    return this.bufStartSample / this.sr
  }

  private reset() {
    this.chunks = []
    this.bufSamples = 0
    this.bufStartSample = 0
    this.chunks16 = []
    this.bufSamples16 = 0
    this.bufStartSample16 = 0
    this.internalMeter = []
    this.sounds = []
    this.t = 0
    this.takeStartT = 0
    this.takeFirstVoiceT = -1
    this.takeLastVoiceT = 0
    this.takeVoicedSec = 0
    this.nextTagAt = 0.5
    this.nextLiveAt = FIRST_LIVE_AT
    this.lastLiveVoiceT = -1
    this.lastLivePollEndT = 0
    this.lastMatchedHeardWords = 0
    this.liveText = ""
    this.prevLiveText = ""
    this.tokenIndex = -1
    this.ghostTokenIndex = -1
    this.prevLine = null
    this.prevLineUntilT = -1
    this.recentPitch = []
    this.browser?.reset()
  }

  private begin() {
    this.reset()
    this.takeGen++
    this.phase = "recording"
    this.speechDuringFinish = false
    for (const p of this.preroll) {
      const dur = p.frame.length / this.sr
      this.push(p.frame)
      if (p.speaking) {
        if (this.takeFirstVoiceT < 0) this.takeFirstVoiceT = this.t
        this.takeLastVoiceT = this.t
        this.takeVoicedSec += dur
      }
      this.internalMeter.push({
        t: round(this.t, 3),
        db: round(p.db, 1),
        pitchHz: p.pitchHz ? round(p.pitchHz, 1) : null,
        speaking: p.speaking,
        dur,
      })
      if (p.pitchHz) {
        this.recentPitch.push({ t: this.t, st: 12 * Math.log2(p.pitchHz / 110) })
      }
    }
    this.preroll = []
    this.speakingFrames = 0
    if (this._opts.engine === "browser") this.browser?.start()
    this.emit(true)
    if (this.t - this.takeLastVoiceT >= this.effectiveSilenceSec() && this.takeVoicedSec >= MIN_VOICED_SEC) {
      void this.finish(false)
    }
  }

  private push(frame: Float32Array) {
    const copy = new Float32Array(frame)
    this.chunks.push(copy)
    this.bufSamples += copy.length
    const f16 = resampleTo16k(copy, this.sr)
    this.chunks16.push(f16)
    this.bufSamples16 += f16.length
    this.t = (this.bufStartSample + this.bufSamples) / this.sr
    this.trimToMaxBuffer()
  }

  private pruneBefore(minT: number) {
    const targetSample = Math.floor(Math.max(0, minT) * this.sr)
    while (this.chunks.length > 1 && this.bufStartSample + this.chunks[0].length <= targetSample) {
      const dropped = this.chunks.shift()!
      this.bufStartSample += dropped.length
      this.bufSamples -= dropped.length
      const dropped16 = this.chunks16.shift()
      if (dropped16) {
        this.bufStartSample16 += dropped16.length
        this.bufSamples16 -= dropped16.length
      }
    }
    const floorT = this.bufStartT
    if (this.internalMeter.length && this.internalMeter[0].t < floorT) {
      this.internalMeter = this.internalMeter.filter(m => m.t >= floorT)
    }
    if (this.sounds.length && this.sounds[0].end < floorT) {
      this.sounds = this.sounds.filter(s => s.end >= floorT)
    }
  }

  private trimToMaxBuffer() {
    if (this.t - this.bufStartT > MAX_BUFFER_SEC) {
      this.pruneBefore(this.t - MAX_BUFFER_SEC)
      if (this.takeStartT < this.bufStartT) this.takeStartT = this.bufStartT
    }
  }

  private slice48(fromT: number, toT: number): Float32Array {
    const s0 = Math.max(0, Math.floor(fromT * this.sr) - this.bufStartSample)
    const s1 = Math.min(this.bufSamples, Math.floor(toT * this.sr) - this.bufStartSample)
    if (s1 <= s0) return new Float32Array(0)
    const out = new Float32Array(s1 - s0)
    let pos = 0
    let outPos = 0
    for (const c of this.chunks) {
      const end = pos + c.length
      if (end > s0 && pos < s1) {
        const a = Math.max(0, s0 - pos)
        const b = Math.min(c.length, s1 - pos)
        out.set(c.subarray(a, b), outPos)
        outPos += b - a
      }
      pos = end
      if (pos >= s1) break
    }
    return out
  }

  private slice16(fromT: number, toT: number): Float32Array {
    const s0 = Math.max(0, Math.floor(fromT * 16000) - this.bufStartSample16)
    const s1 = Math.min(this.bufSamples16, Math.floor(toT * 16000) - this.bufStartSample16)
    if (s1 <= s0) return new Float32Array(0)
    const out = new Float32Array(s1 - s0)
    let pos = 0
    let outPos = 0
    for (const c of this.chunks16) {
      const end = pos + c.length
      if (end > s0 && pos < s1) {
        const a = Math.max(0, s0 - pos)
        const b = Math.min(c.length, s1 - pos)
        out.set(c.subarray(a, b), outPos)
        outPos += b - a
      }
      pos = end
      if (pos >= s1) break
    }
    return out
  }

  private last16(n: number): Float32Array {
    const s1 = this.bufSamples16
    const s0 = Math.max(0, s1 - n)
    if (s1 <= s0) return new Float32Array(0)
    const out = new Float32Array(s1 - s0)
    let pos = 0
    let outPos = 0
    for (const c of this.chunks16) {
      const end = pos + c.length
      if (end > s0 && pos < s1) {
        const a = Math.max(0, s0 - pos)
        const b = Math.min(c.length, s1 - pos)
        out.set(c.subarray(a, b), outPos)
        outPos += b - a
      }
      pos = end
      if (pos >= s1) break
    }
    return out
  }

  private recomputeTakeVoiceStats() {
    let first = -1
    let last = -1
    let voiced = 0
    for (const m of this.internalMeter) {
      if (m.t < this.takeStartT) continue
      if (m.speaking) {
        if (first < 0) first = m.t
        last = m.t
        voiced += m.dur
      }
    }
    this.takeFirstVoiceT = first
    this.takeLastVoiceT = last >= 0 ? last : this.t
    this.takeVoicedSec = voiced
  }

  private hasPauseTag(): boolean {
    return lineTags(this.lineText).some(t => /^pause\b/i.test(t))
  }

  private effectiveSilenceSec(): number {
    if (this.hasEngine() && this.hasPauseTag()) {
      return Math.max(this._opts.silenceSec, PAUSE_TAG_SILENCE_SEC)
    }
    return this._opts.silenceSec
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
        if (this.takeFirstVoiceT < 0) this.takeFirstVoiceT = t
        this.takeLastVoiceT = t
        this.takeVoicedSec += dur
      }
      this.internalMeter.push({
        t: round(t, 3),
        db: round(db, 1),
        pitchHz: pitchHz ? round(pitchHz, 1) : null,
        speaking,
        dur,
      })
      if (pitchHz) {
        this.recentPitch.push({ t, st: 12 * Math.log2(pitchHz / 110) })
      }
      this.recentPitch = this.recentPitch.filter(p => p.t > t - 3)
      if (t >= this.nextTagAt) {
        this.nextTagAt = t + 0.5
        this.runTagger(t)
      }
      if (this._opts.engine === "local" && !this.liveInFlight && t >= this.nextLiveAt && this.takeLastVoiceT > this.lastLiveVoiceT) {
        void this.runLive()
      }
      const silSec = this.effectiveSilenceSec()
      if (t - this.takeLastVoiceT >= silSec && this.takeVoicedSec >= MIN_VOICED_SEC) {
        void this.finish(false)
      } else if (t - this.takeLastVoiceT >= silSec + 1.5 && this.takeVoicedSec < MIN_VOICED_SEC) {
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

  private runTagger(t: number) {
    if (!this.tagger.ready || this.bufSamples16 < 8000) return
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
    this.lastLiveVoiceT = this.takeLastVoiceT
    const pollEndT = this.t
    const pollLastVoiceT = this.takeLastVoiceT
    const fromT = Math.max(this.takeStartT, pollEndT - LIVE_WIN_SEC)
    const t0 = performance.now()
    try {
      const audio = this.slice16(fromT, pollEndT)
      if (!audio.length) return
      const text = await this.local.live(audio, false)
      const elapsedSec = (performance.now() - t0) / 1000
      if (gen === this.takeGen && this.phase === "recording") {
        const gap = Math.max(0.2, Math.min(0.5, elapsedSec * 0.25))
        this.nextLiveAt = this.t + gap
        if (text !== null) this.handleLiveTranscript(text, pollEndT, pollLastVoiceT)
      }
    } finally {
      this.liveInFlight = false
    }
  }

  private handleLiveTranscript(text: string, pollEndT: number, pollLastVoiceT: number) {
    if (!this.hasEngine()) return
    const prevText = this.liveText
    const prevToken = this.tokenIndex

    const window = {
      prev: this.prevLine && this.t <= this.prevLineUntilT ? this.prevLine : null,
      current: { id: this.lineId, text: this.lineText, tokens: this.tokens },
      next: this._opts.autoAdvance !== false ? this.windowLines.slice(this.windowIndex + 1, this.windowIndex + 3) : [],
    }
    const res = matchFlow(text, window, { tokenIndex: this.tokenIndex, progress: this.progress() })

    if (res.event === "advance" && this.windowIndex + res.targetOffset < this.windowLines.length) {
      this.commitFlowAdvance(text, res, pollEndT, pollLastVoiceT)
      return
    }
    if (res.event === "restart") {
      this.commitFlowRestart(text, res, pollEndT, pollLastVoiceT)
      return
    }

    // Only advance the pre-trigger poll timestamp up to the end of the matched current-line words,
    // subtracting estimated time for any trailing unmatched words (e.g. first word of the next line).
    const heardCount = res.heardWordCount ?? 0
    const tailWords = res.unmatchedTail ?? 0
    if (res.event === "progress") {
      const adjPollT = Math.max(this.takeStartT, pollEndT - tailWords * 0.35)
      this.lastLivePollEndT = Math.max(this.lastLivePollEndT, adjPollT)
      this.lastMatchedHeardWords = Math.max(this.lastMatchedHeardWords, heardCount - tailWords)
    } else if (heardCount <= this.lastMatchedHeardWords) {
      this.lastLivePollEndT = pollEndT
    }

    this.prevLiveText = this.liveText
    this.liveText = text
    if (res.event === "progress" && res.tokenIndex > this.tokenIndex) {
      this.tokenIndex = res.tokenIndex
    }
    if (this.liveText !== prevText || this.tokenIndex !== prevToken) {
      this.emit(true)
    }
  }

  private computeCutTime(
    pollEndT: number,
    pollLastVoiceT: number,
    k: number,
    audibleEndTag: boolean,
    skippedFirstWord = false,
  ): number {
    const tFirstNewWords = Math.min(pollEndT, pollLastVoiceT > this.takeStartT ? pollLastVoiceT : pollEndT)
    const minAfterVoice = this.takeFirstVoiceT >= 0 ? this.takeFirstVoiceT + 0.25 : this.takeStartT + 0.25
    const skipPad = skippedFirstWord ? 0.35 : 0
    const wordSpanLo = tFirstNewWords - k * 0.45 - skipPad - 0.35
    let bracketLo = Math.max(minAfterVoice, Math.min(this.lastLivePollEndT - 0.35, wordSpanLo))
    let bracketHi = Math.min(pollEndT, tFirstNewWords - k * 0.22 - skipPad + (audibleEndTag ? 0.25 : 0.15))
    if (bracketHi < bracketLo + 0.15) {
      const est = Math.max(minAfterVoice, Math.min(pollEndT, tFirstNewWords - k * 0.22))
      bracketLo = Math.max(minAfterVoice, Math.min(bracketLo, est - 0.35))
      bracketHi = Math.min(pollEndT, Math.max(bracketHi, est + 0.25))
    }

    const dip = this.findDip(bracketLo, bracketHi, audibleEndTag)
    const dipIsQuiet = dip !== null && dip.db <= this.floor + 12
    if (dip && dipIsQuiet) return dip.t

    // Fallback: if fast speech pushed the true dip slightly past bracketHi, widen slightly right.
    const widerHi = Math.min(pollEndT, tFirstNewWords - Math.min(k, 2) * 0.12 + 0.15)
    if (widerHi > bracketHi) {
      const widerDip = this.findDip(bracketLo, widerHi, audibleEndTag)
      if (widerDip && (!dip || widerDip.db < dip.db - 3)) return widerDip.t
    }
    if (dip) return dip.t
    return Math.max(this.takeStartT, Math.min(pollEndT, (bracketLo + bracketHi) / 2))
  }

  private findDip(lo: number, hi: number, audibleEndTag: boolean): { t: number; db: number } | null {
    const m = this.internalMeter
    if (!m.length) return null
    const candidates: { t: number; sdb: number }[] = []
    for (let i = 0; i < m.length; i++) {
      if (m[i].t < lo) continue
      if (m[i].t > hi) break
      const prev = m[Math.max(0, i - 1)].db
      const cur = m[i].db
      const next = m[Math.min(m.length - 1, i + 1)].db
      candidates.push({ t: m[i].t, sdb: (prev + cur + next) / 3 })
    }
    if (!candidates.length) return null

    let minDb = Infinity
    for (const c of candidates) if (c.sdb < minDb) minDb = c.sdb

    if (audibleEndTag) {
      // Keep audible ending tag ([sigh], [laugh], [breath]) in the earlier take:
      // snap to the latest low-energy dip just before the next line's first word.
      const dipThr = Math.max(this.floor + 10, minDb + 6)
      let lastRunEnd = -1
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].sdb <= dipThr) {
          lastRunEnd = i
          break
        }
      }
      if (lastRunEnd >= 0) {
        let lastRunStart = lastRunEnd
        while (lastRunStart > 0 && candidates[lastRunStart - 1].sdb <= dipThr) lastRunStart--
        let best = lastRunEnd
        for (let i = lastRunStart; i <= lastRunEnd; i++) {
          if (candidates[i].sdb <= candidates[best].sdb) best = i
        }
        return { t: candidates[best].t, db: candidates[best].sdb }
      }
    }

    // Center of the longest near-minimum plateau (within +2 dB of minDb).
    let bestStart = -1
    let bestEnd = -1
    let bestLen = -1
    let i = 0
    while (i < candidates.length) {
      if (candidates[i].sdb <= minDb + 2) {
        const start = i
        while (i < candidates.length && candidates[i].sdb <= minDb + 2) i++
        const len = i - start
        if (len > bestLen) {
          bestLen = len
          bestStart = start
          bestEnd = i - 1
        }
      } else {
        i++
      }
    }
    if (bestStart < 0) return { t: candidates[0].t, db: candidates[0].sdb }
    const mid = Math.floor((bestStart + bestEnd) / 2)
    return { t: candidates[mid].t, db: candidates[mid].sdb }
  }

  private buildTakeSlice(
    fromT: number,
    toT: number,
    meta: {
      lineId?: string
      liveText: string
      incomplete: boolean
      incompleteReason?: FinishedTake["incompleteReason"]
      flowCut: boolean
      isRestart: boolean
      cutAtSec?: number
    },
  ): FinishedTake {
    const samples = this.slice48(fromT, toT)
    const audio16k = resampleTo16k(samples, this.sr)
    const meter: MeterSample[] = []
    let voicedSec = 0
    for (const m of this.internalMeter) {
      if (m.t < fromT) continue
      if (m.t > toT) break
      meter.push({ t: round(m.t - fromT, 3), db: m.db, pitchHz: m.pitchHz })
      if (m.speaking) voicedSec += m.dur
    }
    const sounds: SoundEvent[] = []
    for (const s of this.sounds) {
      if (s.end < fromT || s.start > toT) continue
      sounds.push({
        label: s.label,
        start: round(Math.max(0, s.start - fromT), 3),
        end: round(Math.min(toT - fromT, s.end - fromT), 3),
        score: s.score,
      })
    }
    return {
      lineId: meta.lineId || undefined,
      samples,
      sampleRate: this.sr,
      audio16k,
      meter,
      sounds,
      liveText: meta.liveText,
      incomplete: meta.incomplete,
      incompleteReason: meta.incompleteReason,
      voicedSec,
      durationSec: round(samples.length / this.sr, 3),
      flowCut: meta.flowCut,
      isRestart: meta.isRestart,
      cutAtSec: meta.cutAtSec,
    }
  }

  private commitFlowAdvance(rawText: string, res: FlowMatchResult, pollEndT: number, pollLastVoiceT: number) {
    const fromLineId = this.lineId
    const fromLineText = this.lineText
    const fromTokens = this.tokens
    const fromTokenCount = this.tokenCount
    const toIndex = this.windowIndex + res.targetOffset
    const toLine = this.windowLines[toIndex]
    if (!toLine) return

    const k = res.triggerPrefixLen ?? res.triggerWordCount ?? 2
    const cutT = this.computeCutTime(pollEndT, pollLastVoiceT, k, endsWithAudibleTag(fromLineText), !!res.skippedFirstWord)
    const takeEndT = Math.min(this.t, cutT + OVERLAP_SEC)
    const takeStartT = this.takeStartT

    const split =
      res.triggerStartWord !== undefined
        ? splitTranscriptAtWord(rawText, res.triggerStartWord)
        : { before: this.prevLiveText, after: rawText }
    const finishText = split.before || this.prevLiveText

    let finishTokenIndex = this.tokenIndex
    if (fromTokenCount && finishText) {
      finishTokenIndex = matchLiveTokenIndex(digitsToWords(finishText), fromTokens, finishTokenIndex)
    }
    const heardTokens = finishText ? lineTokens(digitsToWords(finishText)).filter(t => t.type === "TOKEN") : []
    const hasUsableText = heardTokens.length > 0 && finishTokenIndex >= 0
    const prog = progressOf(fromTokens, fromTokenCount, finishTokenIndex)
    let incomplete = false
    let incompleteReason: FinishedTake["incompleteReason"]
    if (fromTokenCount > 0 && !hasUsableText) {
      incomplete = true
      incompleteReason = "unmatched"
    } else if (fromTokenCount >= 3 && prog < COMPLETE_AT && heardTokens.length < fromTokenCount * 0.6) {
      incomplete = true
      incompleteReason = "early"
    }

    const finishedTake = this.buildTakeSlice(takeStartT, takeEndT, {
      lineId: fromLineId,
      liveText: finishText,
      incomplete,
      incompleteReason,
      flowCut: true,
      isRestart: false,
      cutAtSec: round(cutT, 3),
    })

    // Move recorder immediately onto the next line; the new take starts at the cut (with overlap).
    this.prevLine = { id: fromLineId, text: fromLineText, tokens: fromTokens }
    this.prevLineUntilT = this.t + PREV_LINE_GRACE_SEC
    this.windowIndex = toIndex
    this.lineId = toLine.id
    this.lineText = toLine.text
    this.tokens = lineTokens(toLine.text)
    this.tokenCount = this.tokens.filter(t => t.type === "TOKEN").length
    this.tokenIndex = res.tokenIndex
    this.ghostTokenIndex = -1
    this.takeStartT = Math.max(this.bufStartT, Math.min(this.t, cutT - OVERLAP_SEC))
    this.recomputeTakeVoiceStats()
    this.liveText = split.after
    this.prevLiveText = split.after
    this.lastLivePollEndT = pollEndT
    this.lastMatchedHeardWords = res.triggerWordCount ?? 0
    this.pruneBefore(this.takeStartT - 0.5)
    if (this._opts.engine === "browser") this.browser?.reset()

    this.onAdvance?.({
      fromLineId,
      toLineId: toLine.id,
      toIndex,
      tokenIndex: this.tokenIndex,
      cutAtSec: round(cutT, 3),
    })
    if (finishedTake.voicedSec >= MIN_VOICED_SEC) {
      this.onTake?.(finishedTake)
    }
    this.emit(true)
  }

  private commitFlowRestart(rawText: string, res: FlowMatchResult, pollEndT: number, pollLastVoiceT: number) {
    const k = res.triggerPrefixLen ?? res.triggerWordCount ?? 2
    const cutT = this.computeCutTime(pollEndT, pollLastVoiceT, k, false, !!res.skippedFirstWord)
    const takeEndT = Math.min(this.t, cutT + OVERLAP_SEC)
    const takeStartT = this.takeStartT

    const split =
      res.triggerStartWord !== undefined
        ? splitTranscriptAtWord(rawText, res.triggerStartWord)
        : { before: this.prevLiveText, after: rawText }
    const finishText = split.before || this.prevLiveText

    let prevTokenIndex = this.tokenIndex
    if (this.tokenCount && finishText) {
      prevTokenIndex = matchLiveTokenIndex(digitsToWords(finishText), this.tokens, prevTokenIndex)
    }

    const abortedTake = this.buildTakeSlice(takeStartT, takeEndT, {
      lineId: this.lineId,
      liveText: finishText,
      incomplete: true,
      incompleteReason: "early",
      flowCut: true,
      isRestart: true,
      cutAtSec: round(cutT, 3),
    })

    // Start a fresh attempt on the same line from the cut, keeping the previous attempt's reach as a ghost.
    this.takeStartT = Math.max(this.bufStartT, Math.min(this.t, cutT - OVERLAP_SEC))
    this.recomputeTakeVoiceStats()
    this.tokenIndex = res.tokenIndex
    this.ghostTokenIndex = Math.max(prevTokenIndex, res.tokenIndex)
    this.restartSeq++
    this.liveText = split.after
    this.prevLiveText = split.after
    this.lastLivePollEndT = pollEndT
    this.lastMatchedHeardWords = res.triggerWordCount ?? 0
    this.pruneBefore(this.takeStartT - 0.5)
    if (this._opts.engine === "browser") this.browser?.reset()

    if (abortedTake.voicedSec >= MIN_VOICED_SEC) {
      this.onTake?.(abortedTake)
    }
    this.onRestart?.({
      lineId: this.lineId,
      prevTokenIndex,
      tokenIndex: this.tokenIndex,
      cutAtSec: round(cutT, 3),
    })
    this.emit(true)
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
    const takeStartT = this.takeStartT
    const keep = Math.min(this.t, this.takeLastVoiceT + TAIL_SEC)
    const samples = this.slice48(takeStartT, keep)
    const audio16k = resampleTo16k(samples, sr)
    const meter: MeterSample[] = []
    for (const m of this.internalMeter) {
      if (m.t < takeStartT) continue
      if (m.t > keep) break
      meter.push({ t: round(m.t - takeStartT, 3), db: m.db, pitchHz: m.pitchHz })
    }
    const sounds: SoundEvent[] = []
    for (const s of this.sounds) {
      if (s.end < takeStartT || s.start > keep) continue
      sounds.push({
        label: s.label,
        start: round(Math.max(0, s.start - takeStartT), 3),
        end: round(Math.min(keep - takeStartT, s.end - takeStartT), 3),
        score: s.score,
      })
    }
    const voicedSec = this.takeVoicedSec
    const snapLineId = this.lineId || undefined
    const snapTokens = this.tokens
    const snapTokenCount = this.tokenCount
    let snapLiveText = this.liveText
    let snapTokenIndex = this.tokenIndex

    // Seed preroll with trailing silent frames after `keep` so speech starting immediately
    // during finishing still gets room-tone preroll before the first word.
    const keepSampleOffset = Math.max(0, Math.ceil(keep * sr) - this.bufStartSample)
    const keepChunkIdx = Math.ceil(keepSampleOffset / FRAME_SIZE)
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
          this.onTake?.({
            lineId: snapLineId,
            samples,
            sampleRate: sr,
            audio16k,
            meter,
            sounds,
            liveText,
            incomplete: false,
            voicedSec,
            durationSec: round(samples.length / sr, 3),
          })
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
      lineId: snapLineId,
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
    if (
      this.phase !== this.lastPrompterPhase ||
      this.tokenIndex !== this.lastPrompterToken ||
      this.ghostTokenIndex !== this.lastPrompterGhost ||
      this.restartSeq !== this.lastPrompterRestartSeq
    ) {
      this.lastPrompterPhase = this.phase
      this.lastPrompterToken = this.tokenIndex
      this.lastPrompterGhost = this.ghostTokenIndex
      this.lastPrompterRestartSeq = this.restartSeq
      this.onPrompterState?.({
        phase: this.phase,
        tokenIndex: this.tokenIndex,
        ghostTokenIndex: this.ghostTokenIndex,
        restartSeq: this.restartSeq,
      })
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
      wpm: this.takeVoicedSec > 1 && words ? Math.round((words / this.takeVoicedSec) * 60) : null,
      elapsed: Math.max(0, this.t - this.takeStartT),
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
