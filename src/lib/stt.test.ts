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
})
