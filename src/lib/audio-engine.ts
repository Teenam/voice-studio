// One capture pipeline. The mic (or a test file) goes through one AudioWorklet; every
// consumer (take recorder, speech-to-text, sound tags, meter) reads the same frames.
// Browser processing is off so breaths and sighs survive.

const FRAME = 2048

const workletSource = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(${FRAME}); this.n = 0 }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i]
        if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(${FRAME}); this.n = 0 }
      }
    }
    return true
  }
}
registerProcessor("tap", Tap)
`

export type FrameListener = (frame: Float32Array, sampleRate: number) => void

export interface InputInfo {
  label: string
  sampleRate: number
  processingOff: boolean
  settings: MediaTrackSettings | null
}

export class AudioEngine {
  ctx: AudioContext | null = null
  private stream: MediaStream | null = null
  private node: AudioWorkletNode | null = null
  private fileSource: AudioBufferSourceNode | null = null
  private listeners = new Set<FrameListener>()
  info: InputInfo | null = null
  onEnded: (() => void) | null = null

  get sampleRate() {
    return this.ctx?.sampleRate ?? 48000
  }

  get active() {
    return !!(this.stream || this.fileSource || this.ctx)
  }

  subscribe(fn: FrameListener) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private async setup(sampleRate?: number) {
    const ctx = new AudioContext(sampleRate ? { sampleRate, latencyHint: "interactive" } : { latencyHint: "interactive" })
    const url = URL.createObjectURL(new Blob([workletSource], { type: "application/javascript" }))
    await ctx.audioWorklet.addModule(url)
    URL.revokeObjectURL(url)
    const node = new AudioWorkletNode(ctx, "tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" })
    node.port.onmessage = e => {
      const frame = e.data as Float32Array
      for (const l of this.listeners) l(frame, ctx.sampleRate)
    }
    // Keep the graph pulling without making sound.
    const mute = ctx.createGain()
    mute.gain.value = 0
    node.connect(mute).connect(ctx.destination)
    this.ctx = ctx
    this.node = node
    return { ctx, node }
  }

  async startMic(deviceId?: string) {
    await this.stop()
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: { ideal: 48000 },
      },
    })
    const track = stream.getAudioTracks()[0]
    const s = track.getSettings?.() ?? null
    const { ctx, node } = await this.setup(s?.sampleRate || undefined)
    ctx.createMediaStreamSource(stream).connect(node)
    this.stream = stream
    this.info = {
      label: track.label || "Microphone",
      sampleRate: ctx.sampleRate,
      processingOff: !(s?.echoCancellation || s?.noiseSuppression || s?.autoGainControl),
      settings: s,
    }
    if (ctx.state === "suspended") await ctx.resume()
  }

  /** Test mode: push a recorded file through the same pipeline, in real time. */
  async startFile(blob: Blob, monitor = false) {
    await this.stop()
    const { ctx, node } = await this.setup(48000)
    const buffer = await ctx.decodeAudioData(await blob.arrayBuffer())
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(node)
    if (monitor) src.connect(ctx.destination)
    src.onended = () => this.onEnded?.()
    src.start()
    this.fileSource = src
    this.info = { label: "Test file", sampleRate: ctx.sampleRate, processingOff: true, settings: null }
    if (ctx.state === "suspended") await ctx.resume()
  }

  async stop() {
    try {
      this.fileSource?.stop()
    } catch {
      // Already stopped.
    }
    this.fileSource = null
    this.stream?.getTracks().forEach(t => t.stop())
    this.stream = null
    this.node?.disconnect()
    this.node = null
    const ctx = this.ctx
    this.ctx = null
    if (ctx) await ctx.close().catch(() => {})
  }
}

export async function listInputs(): Promise<MediaDeviceInfo[]> {
  const all = await navigator.mediaDevices.enumerateDevices()
  return all.filter(d => d.kind === "audioinput")
}

export const FRAME_SIZE = FRAME
