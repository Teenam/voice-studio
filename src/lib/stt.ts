import type { Word } from "./types"
import SpeechRecognizer from "./speech-recognizer"

export interface ModelStatus {
  live: string
  words: string
}

type Pending = { resolve: (v: { text: string; chunks: { text: string; timestamp: [number, number | null] }[] } | null) => void }

/** Client for the on-device worker (Moonshine live + Whisper word times). */
export class LocalSTT {
  private worker: Worker
  private pending = new Map<number, Pending>()
  private nextId = 1
  status: ModelStatus = { live: "not loaded", words: "not loaded" }
  onStatus: ((s: ModelStatus) => void) | null = null

  constructor() {
    this.worker = new Worker(new URL("./stt-worker.ts", import.meta.url), { type: "module" })
    this.worker.onmessage = e => {
      const m = e.data
      if (m.type === "progress") {
        const pct = m.total ? Math.round((m.loaded / m.total) * 100) : m.progress ? Math.round(m.progress) : null
        if (m.status === "progress" && pct !== null) this.set(m.kind, `downloading ${pct}%`)
        else if (m.status === "initiate") this.set(m.kind, "downloading")
      } else if (m.type === "ready") this.set(m.kind, `ready (${m.device})`)
      else if (m.type === "error" && !m.id) this.set(m.kind, "error: " + m.message)
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!
        this.pending.delete(m.id)
        p.resolve(m.type === "result" ? { text: m.text, chunks: m.chunks } : null)
      }
    }
  }

  private set(kind: "live" | "words", s: string) {
    this.status = { ...this.status, [kind]: s }
    this.onStatus?.(this.status)
  }

  load(kind: "live" | "words") {
    if (this.status[kind] === "not loaded" || this.status[kind].startsWith("error")) {
      this.set(kind, "loading")
      this.worker.postMessage({ type: "load", kind })
    }
  }

  private run(kind: "live" | "words", audio16k: Float32Array) {
    const id = this.nextId++
    return new Promise<{ text: string; chunks: { text: string; timestamp: [number, number | null] }[] } | null>(resolve => {
      this.pending.set(id, { resolve })
      this.worker.postMessage({ type: "transcribe", id, kind, audio: audio16k })
    })
  }

  async live(audio16k: Float32Array): Promise<string | null> {
    const r = await this.run("live", audio16k)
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
