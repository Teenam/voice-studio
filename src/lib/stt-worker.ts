// Speech-to-text on the device, in a worker. Two jobs:
//  - "live": Moonshine (tiny on phones, base on desktop), re-run on the take-so-far to follow the reader.
//  - "words": Whisper base.en (timestamped) after a take, for word start/end times.
import { pipeline, env, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers"

env.allowLocalModels = false

type Kind = "live" | "words"
const DEFAULT_MODELS: Record<Kind, string> = {
  live: "onnx-community/moonshine-base-ONNX",
  words: "onnx-community/whisper-base.en_timestamped",
}

const pipes: Partial<Record<Kind, Promise<AutomaticSpeechRecognitionPipeline>>> = {}
let liveModel = DEFAULT_MODELS.live
let liveForceWasm = false

async function hasWebGPU() {
  try {
    const nav = navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }
    return !!(nav.gpu && (await nav.gpu.requestAdapter()))
  } catch {
    return false
  }
}

function useNonAsyncifyWasm() {
  const onnx = env.backends.onnx
  const version = onnx?.versions?.web
  if (version && onnx?.wasm) {
    const prefix = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${version}/dist/`
    onnx.wasm.wasmPaths = {
      mjs: `${prefix}ort-wasm-simd-threaded.mjs`,
      wasm: `${prefix}ort-wasm-simd-threaded.wasm`,
    }
  }
}

function load(kind: Kind) {
  if (!pipes[kind]) {
    pipes[kind] = (async () => {
      const model = kind === "live" ? liveModel : DEFAULT_MODELS.words
      const progress_callback = (x: { status: string; file?: string; progress?: number; loaded?: number; total?: number }) => {
        self.postMessage({ type: "progress", kind, status: x.status, file: x.file, progress: x.progress, loaded: x.loaded, total: x.total })
      }
      const create = async (device: "webgpu" | "wasm", dtype: unknown) => {
        if (device === "wasm") useNonAsyncifyWasm()
        return (await pipeline("automatic-speech-recognition", model, {
          device,
          dtype: dtype as never,
          progress_callback,
        })) as AutomaticSpeechRecognitionPipeline
      }

      const tryGpu = kind === "live" && !liveForceWasm && (await hasWebGPU())
      let device: "webgpu" | "wasm" = tryGpu ? "webgpu" : "wasm"
      let p: AutomaticSpeechRecognitionPipeline
      if (tryGpu) {
        try {
          p = await create("webgpu", { encoder_model: "fp32", decoder_model_merged: "q4" })
        } catch {
          device = "wasm"
          self.postMessage({ type: "progress", kind, status: "reset" })
          p = await create("wasm", "q8")
        }
      } else {
        p = await create("wasm", "q8")
      }
      self.postMessage({ type: "ready", kind, device })
      return p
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
  if (msg.kind === "live") {
    if (typeof msg.model === "string") liveModel = msg.model
    if (typeof msg.forceWasm === "boolean") liveForceWasm = msg.forceWasm
  }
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
