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

type DownloadTracker = {
  sawTotal: boolean
  files: Map<string, { loaded: number; total: number }>
  lastPct: number | null
}

/** Client for the on-device workers (Moonshine live + Whisper word times). */
export class LocalSTT {
  private workers: Partial<Record<"live" | "words", Worker>> = {}
  private pending = new Map<number, Pending>()
  private downloads: Partial<Record<"live" | "words", DownloadTracker>> = {}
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

  private trackerFor(kind: "live" | "words"): DownloadTracker {
    let t = this.downloads[kind]
    if (!t) {
      t = { sawTotal: false, files: new Map(), lastPct: null }
      this.downloads[kind] = t
    }
    return t
  }

  private resetTracker(kind: "live" | "words") {
    delete this.downloads[kind]
  }

  private handleProgress(
    kind: "live" | "words",
    m: { status?: string; file?: string; progress?: number; loaded?: number; total?: number },
  ) {
    if (m.status === "reset") {
      this.resetTracker(kind)
      this.set(kind, "loading")
      return
    }
    const tracker = this.trackerFor(kind)
    const hasBytes = typeof m.total === "number" && m.total > 0 && typeof m.loaded === "number"
    const hasPct = m.total == null && typeof m.progress === "number" && Number.isFinite(m.progress)

    if (m.status === "progress_total") {
      const raw = hasBytes ? (m.loaded! / m.total!) * 100 : hasPct ? m.progress! : null
      if (raw !== null) {
        tracker.sawTotal = true
        const pct = Math.min(100, Math.max(0, Math.round(raw)))
        tracker.lastPct = pct
        this.set(kind, `downloading ${pct}%`)
      } else if (tracker.lastPct === null) {
        this.set(kind, "downloading")
      }
      return
    }

    if (m.status === "progress") {
      if (tracker.sawTotal) return
      if (m.file && hasBytes) {
        tracker.files.set(m.file, { loaded: Math.min(m.loaded!, m.total!), total: m.total! })
      } else if (m.file && hasPct) {
        tracker.files.set(m.file, { loaded: Math.min(100, Math.max(0, m.progress!)), total: 100 })
      }
      if (tracker.files.size > 0) {
        let loaded = 0
        let total = 0
        for (const f of tracker.files.values()) {
          loaded += f.loaded
          total += f.total
        }
        if (total > 0) {
          const pct = Math.min(100, Math.max(0, Math.round((loaded / total) * 100)))
          tracker.lastPct = pct
          this.set(kind, `downloading ${pct}%`)
        }
      } else {
        const raw = hasBytes ? (m.loaded! / m.total!) * 100 : hasPct ? m.progress! : null
        if (raw !== null) {
          const pct = Math.min(100, Math.max(0, Math.round(raw)))
          tracker.lastPct = pct
          this.set(kind, `downloading ${pct}%`)
        }
      }
      return
    }

    if (m.status === "done") {
      if (!tracker.sawTotal && m.file && tracker.files.has(m.file)) {
        const prev = tracker.files.get(m.file)!
        tracker.files.set(m.file, { loaded: prev.total, total: prev.total })
        let loaded = 0
        let total = 0
        for (const f of tracker.files.values()) {
          loaded += f.loaded
          total += f.total
        }
        if (total > 0) {
          const pct = Math.min(100, Math.max(0, Math.round((loaded / total) * 100)))
          tracker.lastPct = pct
          this.set(kind, `downloading ${pct}%`)
        }
      }
      return
    }

    if (m.status === "initiate" || m.status === "download") {
      if (tracker.lastPct === null) this.set(kind, "downloading")
    }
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
    this.resetTracker(kind)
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
          this.handleProgress(m.kind, m)
        } else if (m.type === "ready") {
          this.resetTracker(m.kind)
          this.set(m.kind, `ready (${m.device})`)
        } else if (m.type === "error" && !m.id) {
          this.resetTracker(m.kind)
          this.set(m.kind, "error: " + m.message)
        }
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
    if (this.status[kind] === s) return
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
      this.resetTracker(kind)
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
