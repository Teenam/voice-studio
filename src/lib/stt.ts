import type { Word } from "./types"
import SpeechRecognizer from "./speech-recognizer"

export const LIVE_MODEL_DESKTOP = "onnx-community/moonshine-base-ONNX"
export const LIVE_MODEL_PHONE = "onnx-community/moonshine-tiny-ONNX"

export interface ModelStatus {
  live: string
  words: string
}

export interface LocalSTTOptions {
  mobile?: boolean
  createWorker?: (kind: "live" | "words") => Worker
}

type Pending = {
  resolve: (v: { text: string; chunks: { text: string; timestamp: [number, number | null] }[] } | null) => void
  kind: "live" | "words"
  priority: boolean
  startedAt: number
}

/** Client for the on-device workers (Moonshine live + Whisper word times). */
export class LocalSTT {
  private workers: Partial<Record<"live" | "words", Worker>> = {}
  private pending = new Map<number, Pending>()
  private nextId = 1
  private readonly mobile: boolean
  private readonly createWorker: (kind: "live" | "words") => Worker
  status: ModelStatus = { live: "not loaded", words: "not loaded" }
  onStatus: ((s: ModelStatus) => void) | null = null
  skipCount = 0
  lastLiveMs = 0

  constructor(opts: LocalSTTOptions = {}) {
    this.mobile = !!opts.mobile
    this.createWorker = opts.createWorker ?? (() => new Worker(new URL("./stt-worker.ts", import.meta.url), { type: "module" }))
  }

  private configFor(kind: "live" | "words") {
    if (kind !== "live") return {}
    return {
      model: this.mobile ? LIVE_MODEL_PHONE : LIVE_MODEL_DESKTOP,
      forceWasm: this.mobile,
    }
  }

  private failWorker(kind: "live" | "words", message: string, worker?: Worker) {
    if (worker && this.workers[kind] !== worker) return
    const cur = this.workers[kind]
    if (cur) {
      delete this.workers[kind]
      cur.terminate()
    }
    this.set(kind, "error: " + message)
    for (const [id, p] of this.pending) {
      if (p.kind === kind) {
        this.pending.delete(id)
        p.resolve(null)
      }
    }
  }

  private workerFor(kind: "live" | "words"): Worker {
    let w = this.workers[kind]
    if (!w) {
      w = this.createWorker(kind)
      const current = w
      w.onmessage = e => {
        if (this.workers[kind] !== current) return
        const m = e.data
        if (m.type === "progress") {
          const raw = m.total ? (m.loaded / m.total) * 100 : typeof m.progress === "number" ? m.progress : null
          const pct = raw !== null ? Math.min(100, Math.max(0, Math.round(raw))) : null
          if (m.status === "progress" && pct !== null) this.set(m.kind, `downloading ${pct}%`)
          else if (m.status === "initiate") this.set(m.kind, "downloading")
        } else if (m.type === "ready") this.set(m.kind, `ready (${m.device})`)
        else if (m.type === "error" && !m.id) this.set(m.kind, "error: " + m.message)
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id)!
          this.pending.delete(m.id)
          if (m.type === "skipped") {
            this.skipCount++
            if (import.meta.env.DEV) console.log(`[stt] live skipped (skips=${this.skipCount})`)
            p.resolve(null)
          } else if (m.type === "result") {
            const ms = performance.now() - p.startedAt
            if (p.kind === "live") {
              this.lastLiveMs = ms
              if (import.meta.env.DEV) {
                console.log(`[stt] live${p.priority ? " (final)" : ""}: ${Math.round(ms)}ms (skips=${this.skipCount})`)
              }
            }
            p.resolve({ text: m.text, chunks: m.chunks })
          } else {
            p.resolve(null)
          }
        }
      }
      w.onerror = e => {
        const msg = (e as ErrorEvent)?.message || "worker error"
        this.failWorker(kind, msg, current)
      }
      w.onmessageerror = () => {
        this.failWorker(kind, "worker message error", current)
      }
      this.workers[kind] = w
    }
    return w
  }

  private set(kind: "live" | "words", s: string) {
    this.status = { ...this.status, [kind]: s }
    this.onStatus?.(this.status)
  }

  load(kind: "live" | "words") {
    if (this.status[kind] === "not loaded" || this.status[kind].startsWith("error")) {
      if (this.status[kind].startsWith("error") && this.workers[kind]) {
        const old = this.workers[kind]!
        delete this.workers[kind]
        old.terminate()
      }
      this.set(kind, "loading")
      try {
        this.workerFor(kind).postMessage({ type: "load", kind, ...this.configFor(kind) })
      } catch (err) {
        this.failWorker(kind, String((err as Error)?.message ?? err))
      }
    }
  }

  private run(kind: "live" | "words", audio16k: Float32Array, priority = false) {
    const id = this.nextId++
    const startedAt = performance.now()
    return new Promise<{ text: string; chunks: { text: string; timestamp: [number, number | null] }[] } | null>(resolve => {
      this.pending.set(id, { resolve, kind, priority, startedAt })
      try {
        this.workerFor(kind).postMessage({ type: "transcribe", id, kind, audio: audio16k, priority, ...this.configFor(kind) })
      } catch (err) {
        this.failWorker(kind, String((err as Error)?.message ?? err))
      }
    })
  }

  async live(audio16k: Float32Array, priority = false): Promise<string | null> {
    const r = await this.run("live", audio16k, priority)
    return r ? r.text.trim() : null
  }

  async words(audio16k: Float32Array): Promise<Word[] | null> {
    const r = await this.run("words", audio16k)
    if (!r) return null
    return r.chunks
      .map(c => ({ w: c.text.trim(), start: c.timestamp[0] ?? 0, end: c.timestamp[1] ?? c.timestamp[0] ?? 0 }))
      .filter(w => w.w.length > 0)
  }
}

/** The browser's own engine (Apple/Google servers). Opens its own mic, so it is a fallback. */
export class BrowserSTT {
  private rec: SpeechRecognizer
  private finalText = ""
  onText: ((text: string) => void) | null = null
  constructor() {
    this.rec = new SpeechRecognizer("en-US")
    this.rec.onresult((fin, interim) => {
      if (fin) this.finalText += " " + fin
      this.onText?.((this.finalText + " " + interim).trim())
    })
  }
  get supported() {
    return this.rec.getIsSupported()
  }
  reset() {
    this.finalText = ""
  }
  start() {
    this.rec.start()
  }
  stop() {
    this.rec.stop()
  }
}
