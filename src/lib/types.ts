// Data model. Everything here lives on the device (IndexedDB), never in the repo.

export interface ScriptLine {
  /** Stable id, assigned once at import or insert, never reused. */
  id: string
  /** What is shown, including [tags]. */
  text: string
  /** Second column of the script table ("On screen"), carried to the timeline. */
  note?: string
}

export interface ScriptVersion {
  id: string
  projectId: string
  parentId: string | null
  createdAt: number
  /** Short description of what changed ("Imported", "Line 4 rewritten"). */
  label: string
  lines: ScriptLine[]
}

export interface Project {
  id: string
  name: string
  /** Folder name of the episode, e.g. 001-what-if-everyone-could-see-heart-rate */
  episode: string
  currentVersionId: string
  createdAt: number
}

export interface Word {
  w: string
  start: number
  end: number
}

export interface SoundEvent {
  label: string
  start: number
  end: number
  score: number
}

export interface MeterSample {
  t: number
  db: number
  pitchHz: number | null
}

/** "parakeet" and "whisper-cpp" are written by scripts/align.py on the Mac. */
export type WordSource = "none" | "live" | "whisper-browser" | "whisper-cpp" | "parakeet"

export interface Take {
  id: string
  projectId: string
  lineId: string
  versionId: string
  /** The line text as it was when this take was read. */
  lineText: string
  n: number
  createdAt: number
  sampleRate: number
  durationSec: number
  /** Live transcript text (for display). */
  transcript: string
  words: Word[]
  wordSource: WordSource
  sounds: SoundEvent[]
  soundWords: Word[]
  meter: MeterSample[]
  /** Words per minute over the voiced part of the take. */
  wpm: number | null
  kept: boolean
  /** Set when the take stopped before the line was finished. */
  incomplete: boolean
}

export interface Settings {
  openrouterKey: string
  model: string
  producerBrief: string
  engine: "local" | "browser" | "off"
  wordTimes: boolean
  autoAdvance: boolean
  silenceSec: number
  soundThreshold: number
  fontSize: number
  deviceId: string
  checklistSeen: boolean
  /** Signed in with Google once on this device: takes go to Drive, and the app renews the token when it opens. */
  googleConnected: boolean
  /** Short-lived Drive access token (about an hour) and when it ends (ms). Kept on this device. */
  googleToken: string
  googleTokenExpires: number
  /** Private repo ("owner/name") that takes upload to, used when Google isn't connected. Empty: off. */
  githubRepo: string
  /** Fine-grained token with Contents read/write on githubRepo only. Kept on this device. */
  githubToken: string
  /** The one-time "speech models are a big download" note was shown. */
  modelNoticeSeen: boolean
  /** The yellow "Add to Home Screen" tip was closed. */
  homeTipDismissed: boolean
  /** One-time phone migration applied (defaults wordTimes off on phones). */
  phoneWordTimesMigrated?: boolean
}

export const defaultSettings: Settings = {
  openrouterKey: "",
  model: "deepseek/deepseek-v4.1-flash",
  producerBrief: "",
  engine: "local",
  wordTimes: true,
  autoAdvance: true,
  silenceSec: 1.0,
  soundThreshold: 0.25,
  fontSize: 34,
  deviceId: "",
  checklistSeen: false,
  googleConnected: false,
  googleToken: "",
  googleTokenExpires: 0,
  githubRepo: "",
  githubToken: "",
  modelNoticeSeen: false,
  homeTipDismissed: false,
}
