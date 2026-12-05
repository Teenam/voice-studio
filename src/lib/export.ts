// Export: one WAV per chosen take, full.wav (takes joined with a gap), and timeline.json.
// Mac Chrome: written straight into <episode folder>/vo/. Elsewhere: a zip (share sheet or download).
import { zipSync } from "fflate"
import { db } from "./storage"
import { lineTags, spokenText } from "./script"
import { findSoundWordsInText } from "./sound-words"
import type { Project, ScriptVersion, Take } from "./types"
import { decodeToMono, encodeWav } from "./wav"

export const GAP_SEC = 0.6

/** The take used for each line: the newest kept take, else the newest complete take, else the newest. */
export function chosenTake(takes: Take[], lineId: string): Take | undefined {
  const mine = takes.filter(t => t.lineId === lineId).sort((a, b) => b.createdAt - a.createdAt)
  return mine.find(t => t.kept) ?? mine.find(t => !t.incomplete) ?? mine[0]
}

export function isStale(take: Take, version: ScriptVersion) {
  const line = version.lines.find(l => l.id === take.lineId)
  return !line || line.text !== take.lineText
}

const pad = (n: number) => String(n).padStart(2, "0")

export async function buildExport(project: Project, version: ScriptVersion, takes: Take[]) {
  const files: Record<string, Uint8Array> = {}
  const timelineTakes: unknown[] = []
  const fullParts: Float32Array[] = []
  let offset = 0
  let sampleRate = 48000
  const missing: string[] = []

  for (const [i, line] of version.lines.entries()) {
    const take = chosenTake(takes, line.id)
    if (!take) {
      missing.push(`${i + 1}`)
      continue
    }
    const blob = await db.wav(take.id)
    if (!blob) continue
    const file = `${pad(i + 1)}-${line.id}-take${take.n}.wav`
    files[file] = new Uint8Array(await blob.arrayBuffer())
    const { samples, sampleRate: sr } = await decodeToMono(blob)
    sampleRate = take.sampleRate || sr
    if (fullParts.length) {
      fullParts.push(new Float32Array(Math.round(GAP_SEC * sr)))
      offset += GAP_SEC
    }
    fullParts.push(samples)
    const voiced = take.meter.filter(m => m.db > -45)
    const pitches = take.meter.map(m => m.pitchHz).filter((p): p is number => p !== null)
    const st = pitches.map(p => 12 * Math.log2(p / 110))
    timelineTakes.push({
      lineId: line.id,
      lineIndex: i,
      takeId: take.id,
      take: take.n,
      file,
      versionId: take.versionId,
      lineTextRead: take.lineText,
      stale: isStale(take, version),
      incomplete: take.incomplete,
      kept: take.kept,
      offsetSec: round(offset),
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
    })
    offset += samples.length / sr
  }

  if (fullParts.length) {
    const len = fullParts.reduce((a, p) => a + p.length, 0)
    const full = new Float32Array(len)
    let o = 0
    for (const p of fullParts) {
      full.set(p, o)
      o += p.length
    }
    files["full.wav"] = new Uint8Array(await encodeWav(full, sampleRate).arrayBuffer())
  }

  const timeline = {
    schema: "voice-studio/timeline@1",
    episode: project.episode,
    project: project.name,
    exportedAt: new Date().toISOString(),
    sampleRate,
    timesAre: "seconds from the start of each take's own WAV; offsetSec places the take inside full.wav",
    full: { file: "full.wav", gapSec: GAP_SEC, durationSec: round(offset) },
    script: {
      versionId: version.id,
      parentId: version.parentId,
      label: version.label,
      lines: version.lines.map((l, i) => ({ id: l.id, index: i, text: l.text, spoken: spokenText(l.text), tags: lineTags(l.text), note: l.note ?? null })),
    },
    missingLines: missing,
    takes: timelineTakes,
  }
  files["timeline.json"] = new TextEncoder().encode(JSON.stringify(timeline, null, 2))
  return { files, missing }
}

export const canWriteFolders = () => typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function"

/** Mac Chrome: pick the episode folder once; files go into its vo/ subfolder. */
export async function writeToFolder(files: Record<string, Uint8Array>, pickNew = false) {
  type Picker = (o?: object) => Promise<FileSystemDirectoryHandle>
  let dir = pickNew ? undefined : await db.exportDir()
  if (dir) {
    const perm = await (dir as unknown as { requestPermission(o: object): Promise<string> }).requestPermission({ mode: "readwrite" })
    if (perm !== "granted") dir = undefined
  }
  if (!dir) {
    dir = await (window as unknown as { showDirectoryPicker: Picker }).showDirectoryPicker({ mode: "readwrite", id: "episode" })
    await db.saveExportDir(dir)
  }
  const vo = dir.name === "vo" ? dir : await dir.getDirectoryHandle("vo", { create: true })
  for (const [name, data] of Object.entries(files)) {
    const fh = await vo.getFileHandle(name, { create: true })
    const w = await fh.createWritable()
    await w.write(data as unknown as ArrayBuffer)
    await w.close()
  }
  return `${dir.name}/${vo === dir ? "" : "vo/"}`
}

/** iPhone / other browsers: one zip through the share sheet, or a download. */
export async function shareZip(files: Record<string, Uint8Array>, name: string) {
  const zip = zipSync(files, { level: 0 })
  const file = new File([zip as unknown as ArrayBuffer], `${name}-vo.zip`, { type: "application/zip" })
  const nav = navigator as Navigator & { canShare?: (d: object) => boolean }
  if (nav.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], title: `${name} voiceover` })
    return "shared"
  }
  const a = document.createElement("a")
  a.href = URL.createObjectURL(file)
  a.download = file.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10000)
  return "downloaded"
}

const round = (x: number) => Math.round(x * 1000) / 1000
