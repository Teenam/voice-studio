import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import Ajv from "ajv"
import { chosenTake, isStale, timelineDoc, timelineTake, TIMELINE_SCHEMA } from "./timeline"
import type { Project, ScriptVersion, Take } from "./types"

const schema = JSON.parse(readFileSync(new URL("../../schema/timeline-1.schema.json", import.meta.url), "utf8"))
const validate = new Ajv({ allErrors: true, strict: true }).compile(schema)
const check = (doc: unknown) => {
  const ok = validate(doc)
  if (!ok) throw new Error(JSON.stringify(validate.errors, null, 2))
}

const project: Project = { id: "p1", name: "Heart rate", episode: "001-what-if-everyone-could-see-heart-rate", currentVersionId: "v2", createdAt: 0 }
const version: ScriptVersion = {
  id: "v2",
  projectId: "p1",
  parentId: "v1",
  createdAt: 2,
  label: "Line 2 rewritten",
  lines: [
    { id: "l1", text: "Your heart beats sixty to one hundred times a minute.", note: "BPM counter" },
    { id: "l2", text: "[sneer] Nobody checks." },
    { id: "l3", text: "Not read yet." },
  ],
}

function take(over: Partial<Take>): Take {
  return {
    id: "t1",
    projectId: "p1",
    lineId: "l1",
    versionId: "v2",
    lineText: version.lines[0].text,
    n: 1,
    createdAt: 1,
    sampleRate: 48000,
    durationSec: 2.5,
    transcript: "your heart beats 60 to 100 times a minute",
    words: [
      { w: "your", start: 0.4, end: 0.6 },
      { w: "heart", start: 0.6, end: 0.9 },
    ],
    wordSource: "whisper-browser",
    sounds: [{ label: "Breathing", start: 0, end: 0.4, score: 0.41 }],
    soundWords: [],
    meter: [
      { t: 0.1, db: -62, pitchHz: null },
      { t: 0.5, db: -24, pitchHz: 180 },
      { t: 0.9, db: -20, pitchHz: 220 },
    ],
    wpm: 160,
    kept: false,
    incomplete: false,
    ...over,
  }
}

describe("timeline.json", () => {
  const t1 = take({})
  const t2 = take({ id: "t2", lineId: "l2", lineText: "Nobody checks. Ugh.", n: 3, transcript: "nobody checks ugh", words: [], wordSource: "live", meter: [], wpm: null })
  const doc = timelineDoc({
    project,
    version,
    takes: [timelineTake(t1, version.lines[0], 0, "01-l1-take1.wav", version, 0), timelineTake(t2, version.lines[1], 1, "02-l2-take3.wav", version, 3.1)],
    missing: ["3"],
    sampleRate: 48000,
    gapSec: 0.6,
    durationSec: 4.2,
    exportedAt: new Date("2026-12-08T10:00:00Z"),
  })

  it("matches the schema", () => {
    check(doc)
    expect(doc.schema).toBe(TIMELINE_SCHEMA)
  })

  it("survives a JSON round trip unchanged (no undefined fields)", () => {
    const back = JSON.parse(JSON.stringify(doc))
    expect(back).toEqual(doc)
    check(back)
  })

  it("carries spoken text, tags and the on-screen note", () => {
    expect(doc.script.lines[1]).toMatchObject({ spoken: "Nobody checks.", tags: ["sneer"], note: null })
    expect(doc.script.lines[0].note).toBe("BPM counter")
  })

  it("marks a take stale when its line changed since it was read", () => {
    expect(doc.takes[0].stale).toBe(false)
    expect(doc.takes[1].stale).toBe(true)
  })

  it("summarises the meter", () => {
    expect(doc.takes[0].meterSummary).toEqual({ meanDb: -22, peakDb: -20, pitchMeanHz: 200, pitchRangeSemitones: 3.474, wpm: 160 })
    expect(doc.takes[1].meterSummary).toEqual({ meanDb: null, peakDb: null, pitchMeanHz: null, pitchRangeSemitones: null, wpm: null })
  })

  it("falls back to sound words from the transcript, without times", () => {
    expect(doc.takes[1].soundWords).toEqual([{ w: "ugh", start: null, end: null }])
  })

  it("accepts what scripts/align.py writes back", () => {
    const aligned = JSON.parse(JSON.stringify(doc))
    aligned.takes[0].wordSource = "parakeet"
    aligned.takes[0].soundWords = [{ w: "ugh", start: 1.2, end: 1.4 }]
    check(aligned)
  })

  it("rejects a malformed file", () => {
    const bad = JSON.parse(JSON.stringify(doc))
    bad.takes[0].words[0].start = "0.4"
    delete bad.full
    expect(validate(bad)).toBe(false)
  })
})

describe("chosen take", () => {
  const takes = [
    take({ id: "a", createdAt: 1 }),
    take({ id: "b", createdAt: 2, kept: true }),
    take({ id: "c", createdAt: 3, incomplete: true }),
    take({ id: "d", createdAt: 4 }),
    take({ id: "e", createdAt: 5, incomplete: true }),
  ]
  it("prefers the newest kept take", () => expect(chosenTake(takes, "l1")?.id).toBe("b"))
  it("else the newest complete take", () => expect(chosenTake(takes.filter(t => !t.kept), "l1")?.id).toBe("d"))
  it("else the newest take", () => expect(chosenTake(takes.filter(t => t.incomplete), "l1")?.id).toBe("e"))
  it("is undefined for a line with no takes", () => expect(chosenTake(takes, "l3")).toBeUndefined())
  it("treats a deleted line as stale", () => expect(isStale(take({ lineId: "gone" }), version)).toBe(true))
})
