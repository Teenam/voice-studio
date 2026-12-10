// Speech-to-text on the device, in a worker. Two jobs:
//  - "live": Moonshine base, re-run on the take-so-far every ~0.7 s to follow the reader.
//  - "words": Whisper base.en (timestamped) after a take, for word start/end times.
import { pipeline, env, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers"

env.allowLocalModels = false

type Kind = "live" | "words"
const MODELS: Record<Kind, string> = {
  live: "onnx-community/moonshine-base-ONNX",
  words: "onnx-community/whisper-base.en_timestamped",
}

const pipes: Partial<Record<Kind, Promise<AutomaticSpeechRecognitionPipeline>>> = {}

async function hasWebGPU() {
  try {
    const nav = navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }
    return !!(nav.gpu && (await nav.gpu.requestAdapter()))
  } catch {
    return false
  }
}

function load(kind: Kind) {
  if (!pipes[kind]) {
    pipes[kind] = (async () => {
      const gpu = kind === "live" && (await hasWebGPU())
      const device = gpu ? "webgpu" : "wasm"
      const dtype = gpu ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8"
      const p = await pipeline("automatic-speech-recognition", MODELS[kind], {
        device,
        dtype: dtype as never,
        progress_callback: (x: { status: string; file?: string; progress?: number; loaded?: number; total?: number }) => {
          self.postMessage({ type: "progress", kind, status: x.status, file: x.file, progress: x.progress, loaded: x.loaded, total: x.total })
        },
      })
      self.postMessage({ type: "ready", kind, device })
      return p as AutomaticSpeechRecognitionPipeline
    })()
    pipes[kind]!.catch(err => {
      delete pipes[kind]
      self.postMessage({ type: "error", kind, message: String(err?.message ?? err) })
    })
  }
  return pipes[kind]!
}

type Job = { id: number; audio: Float32Array }

let busyLive = false
const liveQueue: Job[] = []
let busyWords = false
const wordsQueue: Job[] = []

async function runJob(kind: Kind, job: Job) {
  try {
    const p = await load(kind)
    const out = (await p(job.audio, kind === "words" ? { return_timestamps: "word" } : {})) as {
      text: string
      chunks?: { text: string; timestamp: [number, number | null] }[]
    }
    self.postMessage({ type: "result", id: job.id, kind, text: out.text ?? "", chunks: out.chunks ?? [] })
  } catch (err) {
    self.postMessage({ type: "error", id: job.id, kind, message: String((err as Error)?.message ?? err) })
  }
}

async function drainLive() {
  busyLive = true
  try {
    while (liveQueue.length > 0) {
      await runJob("live", liveQueue.shift()!)
    }
  } finally {
    busyLive = false
  }
}

async function drainWords() {
  busyWords = true
  try {
    while (wordsQueue.length > 0) {
      await runJob("words", wordsQueue.shift()!)
    }
  } finally {
    busyWords = false
  }
}

self.onmessage = (e: MessageEvent) => {
  const msg = e.data
  if (msg.type === "load") {
    load(msg.kind as Kind).catch(() => {})
    return
  }
  if (msg.type === "transcribe") {
    const kind = msg.kind as Kind
    if (kind === "live") {
      if (!msg.priority && (busyLive || liveQueue.length > 0)) {
        self.postMessage({ type: "skipped", id: msg.id, kind })
        return
      }
      liveQueue.push({ id: msg.id, audio: msg.audio as Float32Array })
      if (!busyLive) void drainLive()
    } else {
      wordsQueue.push({ id: msg.id, audio: msg.audio as Float32Array })
      if (!busyWords) void drainWords()
    }
  }
}
