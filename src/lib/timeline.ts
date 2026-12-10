// timeline.json (schema voice-studio/timeline@1), built from plain data so it can be tested
// without IndexedDB or WebAudio. The JSON Schema is schema/timeline-1.schema.json.
import { lineTags, spokenText } from "./script"
import { findSoundWordsInText } from "./sound-words"
import type { Project, ScriptLine, ScriptVersion, Take } from "./types"

export const TIMELINE_SCHEMA = "voice-studio/timeline@1"

/** The take used for each line: the newest kept take, else the newest complete take, else the newest. */
export function chosenTake(takes: Take[], lineId: string): Take | undefined {
  const mine = takes.filter(t => t.lineId === lineId).sort((a, b) => b.createdAt - a.createdAt || b.n - a.n)
  return mine.find(t => t.kept) ?? mine.find(t => !t.incomplete) ?? mine[0]
}

export function isStale(take: Take, version: ScriptVersion) {
  const line = version.lines.find(l => l.id === take.lineId)
  return !line || line.text !== take.lineText
}

/** One entry of timeline.takes. offsetSec places the take inside full.wav. */
export function timelineTake(take: Take, line: ScriptLine, lineIndex: number, file: string, version: ScriptVersion, offsetSec: number) {
  const voiced = take.meter.filter(m => m.db > -45)
  const pitches = take.meter.map(m => m.pitchHz).filter((p): p is number => p !== null)
  const st = pitches.map(p => 12 * Math.log2(p / 110))
  return {
    lineId: line.id,
    lineIndex,
    takeId: take.id,
    take: take.n,
    file,
    versionId: take.versionId,
    lineTextRead: take.lineText,
    stale: isStale(take, version),
    incomplete: take.incomplete,
    kept: take.kept,
    offsetSec: round(offsetSec),
    durationSec: take.durationSec,
    sampleRate: take.sampleRate,
    transcript: take.transcript,
    wordSource: take.wordSource,
    words: take.words,
    soundWords: take.soundWords.length ? take.soundWords : findSoundWordsInText(take.transcript).map(w => ({ w, start: null, end: null })),
    sounds: take.sounds,
    meter: take.meter,
    meterSummary: {
      meanDb: voiced.length ? round(voiced.reduce((a, m) => a + m.db, 0) / voiced.length) : null,
      peakDb: take.meter.length ? Math.max(...take.meter.map(m => m.db)) : null,
      pitchMeanHz: pitches.length ? round(pitches.reduce((a, b) => a + b, 0) / pitches.length) : null,
      pitchRangeSemitones: st.length ? round(Math.max(...st) - Math.min(...st)) : null,
      wpm: take.wpm,
    },
  }
}

export type TimelineTake = ReturnType<typeof timelineTake>

export function timelineDoc(opts: {
  project: Project
  version: ScriptVersion
  takes: TimelineTake[]
  missing: string[]
  sampleRate: number
  gapSec: number
  durationSec: number
  exportedAt?: Date
}) {
  const { project, version } = opts
  return {
    schema: TIMELINE_SCHEMA,
    episode: project.episode,
    project: project.name,
    exportedAt: (opts.exportedAt ?? new Date()).toISOString(),
    sampleRate: opts.sampleRate,
    timesAre: "seconds from the start of each take's own WAV; offsetSec places the take inside full.wav",
    full: { file: "full.wav", gapSec: opts.gapSec, durationSec: round(opts.durationSec) },
    script: {
      versionId: version.id,
      parentId: version.parentId,
      label: version.label,
      lines: version.lines.map((l, i) => ({ id: l.id, index: i, text: l.text, spoken: spokenText(l.text), tags: lineTags(l.text), note: l.note ?? null })),
    },
    missingLines: opts.missing,
    takes: opts.takes,
  }
}

export const round = (x: number) => Math.round(x * 1000) / 1000
