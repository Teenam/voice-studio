// Non-word sounds from YAMNet (AudioSet, 521 classes) via MediaPipe, on the device.
import { AudioClassifier, FilesetResolver } from "@mediapipe/tasks-audio"

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@1.3.0/wasm"
const MODEL = "https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/latest/yamnet.tflite"

/** YAMNet class name → our tag. */
export const TAG_OF: Record<string, string> = {
  Sigh: "sigh",
  Laughter: "laugh",
  Giggle: "laugh",
  Snicker: "laugh",
  "Belly laugh": "laugh",
  "Chuckle, chortle": "laugh",
  "Baby laughter": "laugh",
  Gasp: "gasp",
  Groan: "groan",
  Grunt: "groan",
  Breathing: "breath",
  Pant: "breath",
  Wheeze: "breath",
  Gargling: "breath",
  Sniff: "sniff",
  Whispering: "whisper",
  Cough: "cough",
  "Throat clearing": "throat",
  Humming: "hum",
  Whistling: "whistle",
  Screaming: "scream",
  Shout: "shout",
  Yell: "shout",
  Crying: "cry",
  "Crying, sobbing": "cry",
}

export const TAG_EMOJI: Record<string, string> = {
  sigh: "😮‍💨",
  laugh: "😂",
  gasp: "😮",
  groan: "😩",
  breath: "🌬️",
  sniff: "👃",
  whisper: "🤫",
  cough: "😷",
  throat: "🗣️",
  hum: "🎵",
  whistle: "😗",
  scream: "😱",
  shout: "📣",
  cry: "😢",
}

export class SoundTagger {
  private classifier: AudioClassifier | null = null
  private loading: Promise<void> | null = null
  status = "not loaded"

  load() {
    if (!this.loading) {
      this.status = "loading"
      this.loading = (async () => {
        const fileset = await FilesetResolver.forAudioTasks(WASM)
        this.classifier = await AudioClassifier.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODEL },
          maxResults: 8,
          scoreThreshold: 0.05,
        })
        this.status = "ready"
      })().catch(err => {
        this.status = "error: " + String(err?.message ?? err)
        this.loading = null
      })
    }
    return this.loading
  }

  get ready() {
    return this.classifier !== null
  }

  /** Classify ~1 s of 16 kHz audio. Returns our tags with scores, plus whether it sounds like speech. */
  classify(audio16k: Float32Array): { tags: { tag: string; score: number }[]; speech: number } {
    if (!this.classifier) return { tags: [], speech: 0 }
    const results = this.classifier.classify(audio16k, 16000)
    const best = new Map<string, number>()
    let speech = 0
    for (const r of results) {
      for (const c of r.classifications?.[0]?.categories ?? []) {
        if (c.categoryName === "Speech") speech = Math.max(speech, c.score)
        const tag = TAG_OF[c.categoryName]
        if (tag) best.set(tag, Math.max(best.get(tag) ?? 0, c.score))
      }
    }
    return { tags: [...best].map(([tag, score]) => ({ tag, score })).sort((a, b) => b.score - a.score), speech }
  }
}
