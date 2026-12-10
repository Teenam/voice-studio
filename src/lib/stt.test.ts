import { describe, expect, it, vi } from "vitest"
import { LIVE_MODEL_DESKTOP, LIVE_MODEL_PHONE, LocalSTT } from "./stt"

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: ((e: ErrorEvent) => void) | null = null
  onmessageerror: ((e: MessageEvent) => void) | null = null
  posted: unknown[] = []
  terminated = false

  postMessage(msg: unknown) {
    this.posted.push(msg)
  }

  terminate() {
    this.terminated = true
  }

  emitError(message: string) {
    this.onerror?.({ message } as ErrorEvent)
  }

  emitMessageError() {
    this.onmessageerror?.({} as MessageEvent)
  }

  emitMessage(data: unknown) {
    this.onmessage?.({ data } as MessageEvent)
  }
}

describe("LocalSTT", () => {
  it("resolves pending live() with null on worker error and recreates worker on retry", async () => {
    const workers: FakeWorker[] = []
    const stt = new LocalSTT({
      mobile: true,
      createWorker: () => {
        const w = new FakeWorker()
        workers.push(w)
        return w as unknown as Worker
      },
    })
    const statuses: string[] = []
    stt.onStatus = s => statuses.push(s.live)

    stt.load("live")
    expect(workers).toHaveLength(1)
    expect(workers[0].posted[0]).toEqual({
      type: "load",
      kind: "live",
      model: LIVE_MODEL_PHONE,
      forceWasm: true,
    })

    workers[0].emitMessage({ type: "ready", kind: "live", device: "wasm" })
    expect(stt.status.live).toBe("ready (wasm)")

    const pending = stt.live(new Float32Array(1600), true)
    workers[0].emitError("Out of memory")

    await expect(pending).resolves.toBeNull()
    expect(stt.status.live).toBe("error: Out of memory")
    expect(workers[0].terminated).toBe(true)

    // Retry via load() creates a fresh worker.
    stt.load("live")
    expect(workers).toHaveLength(2)
    expect(stt.status.live).toBe("loading")
    expect(statuses).toContain("error: Out of memory")
  })

  it("handles worker onmessageerror by setting error status and resolving pending promises", async () => {
    const workers: FakeWorker[] = []
    const stt = new LocalSTT({
      mobile: false,
      createWorker: () => {
        const w = new FakeWorker()
        workers.push(w)
        return w as unknown as Worker
      },
    })

    stt.load("live")
    expect(workers[0].posted[0]).toEqual({
      type: "load",
      kind: "live",
      model: LIVE_MODEL_DESKTOP,
      forceWasm: false,
    })

    const p = stt.live(new Float32Array(1600), false)
    workers[0].emitMessageError()

    await expect(p).resolves.toBeNull()
    expect(stt.status.live).toMatch(/^error:/)
    expect(workers[0].terminated).toBe(true)
  })

  it("recreates worker on retry after a soft worker error message", () => {
    const workers: FakeWorker[] = []
    const createWorker = vi.fn(() => {
      const w = new FakeWorker()
      workers.push(w)
      return w as unknown as Worker
    })
    const stt = new LocalSTT({ mobile: true, createWorker })

    stt.load("live")
    workers[0].emitMessage({ type: "error", kind: "live", message: "network offline" })
    expect(stt.status.live).toBe("error: network offline")

    stt.load("live")
    expect(workers[0].terminated).toBe(true)
    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(stt.status.live).toBe("loading")
  })

  it("uses progress_total on the phone path without resetting per file or clobbering on initiate", () => {
    const workers: FakeWorker[] = []
    const stt = new LocalSTT({
      mobile: true,
      createWorker: () => {
        const w = new FakeWorker()
        workers.push(w)
        return w as unknown as Worker
      },
    })
    const statuses: string[] = []
    stt.onStatus = s => statuses.push(s.live)

    stt.load("live")
    expect(workers[0].posted[0]).toEqual({
      type: "load",
      kind: "live",
      model: LIVE_MODEL_PHONE,
      forceWasm: true,
    })

    // File 1 initiates and progresses; transformers.js emits progress_total before per-file progress.
    workers[0].emitMessage({ type: "progress", kind: "live", status: "initiate", file: "onnx/encoder_model_quantized.onnx" })
    expect(stt.status.live).toBe("downloading")

    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress_total", loaded: 4_000_000, total: 28_000_000, progress: 14.28 })
    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress", file: "onnx/encoder_model_quantized.onnx", loaded: 4_000_000, total: 8_000_000, progress: 50 })
    expect(stt.status.live).toBe("downloading 14%")

    // File 1 finishes, File 2 initiates — must NOT clobber "downloading 29%" back to "downloading" or reset to 0%.
    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress_total", loaded: 8_000_000, total: 28_000_000, progress: 28.57 })
    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress", file: "onnx/encoder_model_quantized.onnx", loaded: 8_000_000, total: 8_000_000, progress: 100 })
    expect(stt.status.live).toBe("downloading 29%")

    workers[0].emitMessage({ type: "progress", kind: "live", status: "initiate", file: "onnx/decoder_model_merged_quantized.onnx" })
    expect(stt.status.live).toBe("downloading 29%")

    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress_total", loaded: 18_000_000, total: 28_000_000, progress: 64.28 })
    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress", file: "onnx/decoder_model_merged_quantized.onnx", loaded: 10_000_000, total: 20_000_000, progress: 50 })
    expect(stt.status.live).toBe("downloading 64%")

    workers[0].emitMessage({ type: "ready", kind: "live", device: "wasm" })
    expect(stt.status.live).toBe("ready (wasm)")
    expect(statuses).toEqual(["loading", "downloading", "downloading 14%", "downloading 29%", "downloading 64%", "ready (wasm)"])
  })

  it("aggregates per-file progress when progress_total is absent instead of resetting per file", () => {
    const workers: FakeWorker[] = []
    const stt = new LocalSTT({
      mobile: true,
      createWorker: () => {
        const w = new FakeWorker()
        workers.push(w)
        return w as unknown as Worker
      },
    })

    stt.load("live")
    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress", file: "encoder.onnx", loaded: 5_000_000, total: 10_000_000 })
    expect(stt.status.live).toBe("downloading 50%")

    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress", file: "encoder.onnx", loaded: 10_000_000, total: 10_000_000 })
    workers[0].emitMessage({ type: "progress", kind: "live", status: "done", file: "encoder.onnx" })
    expect(stt.status.live).toBe("downloading 100%")

    // Second file begins at 2 MB / 10 MB: aggregate is 12 / 20 = 60%, NOT 20% or 0%.
    workers[0].emitMessage({ type: "progress", kind: "live", status: "initiate", file: "decoder.onnx" })
    expect(stt.status.live).toBe("downloading 100%")
    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress", file: "decoder.onnx", loaded: 2_000_000, total: 10_000_000 })
    expect(stt.status.live).toBe("downloading 60%")

    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress", file: "decoder.onnx", loaded: 10_000_000, total: 10_000_000 })
    expect(stt.status.live).toBe("downloading 100%")
  })

  it("does not emit a fake 0% when total size is unknown and resets cleanly on fallback", () => {
    const workers: FakeWorker[] = []
    const stt = new LocalSTT({
      mobile: false,
      createWorker: () => {
        const w = new FakeWorker()
        workers.push(w)
        return w as unknown as Worker
      },
    })

    stt.load("live")
    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress_total", loaded: 0, total: 0, progress: 0 })
    expect(stt.status.live).toBe("downloading")

    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress_total", loaded: 50, total: 100, progress: 50 })
    expect(stt.status.live).toBe("downloading 50%")

    // WebGPU fallback to WASM sends reset.
    workers[0].emitMessage({ type: "progress", kind: "live", status: "reset" })
    expect(stt.status.live).toBe("loading")

    workers[0].emitMessage({ type: "progress", kind: "live", status: "progress_total", loaded: 25, total: 100, progress: 25 })
    expect(stt.status.live).toBe("downloading 25%")
  })
})
