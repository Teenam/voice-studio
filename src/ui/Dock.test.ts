import { describe, expect, it } from "vitest"
import { formatModelStatus } from "./Dock"

describe("formatModelStatus", () => {
  it("hides status when not loaded or ready", () => {
    expect(formatModelStatus("")).toBeNull()
    expect(formatModelStatus("not loaded")).toBeNull()
    expect(formatModelStatus("ready (wasm)")).toBeNull()
    expect(formatModelStatus("ready (webgpu)")).toBeNull()
  })

  it("returns text without percentage when percentage is unknown", () => {
    expect(formatModelStatus("loading")).toEqual({ text: "Loading voice model…", pct: null, failed: false })
    expect(formatModelStatus("downloading")).toEqual({ text: "Loading voice model…", pct: null, failed: false })
  })

  it("extracts determinate percentage clamped to 0..100", () => {
    expect(formatModelStatus("downloading 0%")).toEqual({ text: "Loading voice model 0%", pct: 0, failed: false })
    expect(formatModelStatus("downloading 64%")).toEqual({ text: "Loading voice model 64%", pct: 64, failed: false })
    expect(formatModelStatus("downloading 100%")).toEqual({ text: "Loading voice model 100%", pct: 100, failed: false })
    expect(formatModelStatus("downloading 140%")).toEqual({ text: "Loading voice model 100%", pct: 100, failed: false })
  })

  it("keeps failed state with null percentage for retry", () => {
    expect(formatModelStatus("error: network offline")).toEqual({ text: "Voice model failed", pct: null, failed: true })
  })
})
