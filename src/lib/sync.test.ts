import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import Ajv from "ajv"
import { blobToBase64, episodeFolder, Sync, SyncError, syncedTimeline, takePath, timelinePath, type SyncStore, type SyncTarget } from "./sync"
import type { Project, ScriptVersion, Take } from "./types"

// export.ts opens IndexedDB through storage.ts; sync only needs GAP_SEC from it.
vi.mock("./storage", () => ({ db: {} }))

const schema = JSON.parse(readFileSync(new URL("../../schema/timeline-1.schema.json", import.meta.url), "utf8"))
const validate = new Ajv({ allErrors: true, strict: true }).compile(schema)

const project: Project = { id: "p1", name: "Heart rate", episode: "001-heart-rate", currentVersionId: "v1", createdAt: 0 }
const version: ScriptVersion = {
  id: "v1",
  projectId: "p1",
  parentId: null,
  createdAt: 1,
  label: "Imported",
  lines: [
    { id: "l1", text: "First line." },
    { id: "l2", text: "Second line." },
  ],
}

function take(over: Partial<Take>): Take {
  return {
    id: "t1",
    projectId: "p1",
    lineId: "l1",
    versionId: "v1",
    lineText: "First line.",
    n: 1,
    createdAt: 1,
    sampleRate: 48000,
    durationSec: 2,
    transcript: "first line",
    words: [],
    wordSource: "none",
    sounds: [],
    soundWords: [],
    meter: [],
    wpm: null,
    kept: false,
    incomplete: false,
    ...over,
  }
}

function memoryStore(takes: Take[]) {
  const synced = new Map<string, Set<string>>()
  const timelines = new Map<string, string>()
  const store: SyncStore = {
    projects: async () => [project],
    version: async id => (id === version.id ? version : undefined),
    takes: async pid => takes.filter(t => t.projectId === pid),
    wav: async id => new Blob([`RIFF-${id}`]),
    syncedTakeIds: async target => new Set(synced.get(target) ?? []),
    markTakeSynced: async (target, id) => void (synced.get(target) ?? synced.set(target, new Set()).get(target)!).add(id),
    timelineState: async (target, pid) => timelines.get(`${target}:${pid}`),
    saveTimelineState: async (target, pid, s) => void timelines.set(`${target}:${pid}`, s),
  }
  return { store, synced }
}

/** Records what was sent; fail makes every call throw that status. */
function fakeTarget(id = "fake", fail?: number) {
  const files = new Map<string, string>()
  const target: SyncTarget & { files: typeof files; calls: number; fail?: number } = {
    id,
    label: "Fake",
    files,
    calls: 0,
    fail,
    async putNew(path, data) {
      this.calls++
      if (this.fail) throw new SyncError(this.fail, "nope")
      if (!files.has(path)) files.set(path, await data.text())
    },
    async putText(path, text) {
      this.calls++
      if (this.fail) throw new SyncError(this.fail, "nope")
      files.set(path, text)
    },
  }
  return target
}

describe("paths", () => {
  it("keeps episode folders to safe characters", () => {
    expect(episodeFolder({ episode: "001-heart-rate", name: "x" })).toBe("001-heart-rate")
    expect(episodeFolder({ episode: "  002 What if? / you  ", name: "x" })).toBe("002-What-if-you")
    expect(episodeFolder({ episode: "", name: "" })).toBe("episode")
  })
  it("gives every take its own file, even after a take number is reused", () => {
    const a = takePath(project, take({ id: "tA", n: 2 }))
    expect(a).toBe("001-heart-rate/vo/takes/l1-take2-tA.wav")
    expect(a).not.toBe(takePath(project, take({ id: "tB", n: 2 })))
    expect(timelinePath(project)).toBe("001-heart-rate/vo/timeline.json")
  })
})

describe("syncedTimeline", () => {
  it("matches the timeline schema and points at the sent take files", () => {
    const t1 = take({ id: "t1", durationSec: 2 })
    const t2 = take({ id: "t2", lineId: "l2", lineText: "Second line.", durationSec: 3 })
    const doc = JSON.parse(syncedTimeline(project, version, [t1, t2], new Date(0)).body)
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true)
    expect(doc.takes.map((t: { file: string }) => t.file)).toEqual(["takes/l1-take1-t1.wav", "takes/l2-take1-t2.wav"])
    expect(doc.takes[1].offsetSec).toBe(2.6) // 2 s take + 0.6 s gap
    expect(doc.full.durationSec).toBe(5.6)
  })
  it("ignores exportedAt when deciding whether anything changed", () => {
    const a = syncedTimeline(project, version, [take({})], new Date(0))
    const b = syncedTimeline(project, version, [take({})], new Date(99999))
    expect(a.compare).toBe(b.compare)
    expect(a.body).not.toBe(b.body)
  })
})

describe("Sync", () => {
  it("sends each take once, then timeline.json", async () => {
    const { store, synced } = memoryStore([take({ id: "t1" }), take({ id: "t2", lineId: "l2", lineText: "Second line." })])
    const sync = new Sync(store, () => true)
    const t = fakeTarget()
    sync.setTarget(t)
    await sync.run()
    expect([...t.files.keys()].sort()).toEqual(["001-heart-rate/vo/takes/l1-take1-t1.wav", "001-heart-rate/vo/takes/l2-take1-t2.wav", "001-heart-rate/vo/timeline.json"])
    expect(t.files.get("001-heart-rate/vo/takes/l1-take1-t1.wav")).toBe("RIFF-t1")
    expect([...synced.get("fake")!].sort()).toEqual(["t1", "t2"])
    expect(sync.status).toMatchObject({ phase: "idle", pending: 0, where: "Fake" })
  })

  it("sends nothing on a second run when nothing changed", async () => {
    const { store } = memoryStore([take({})])
    const sync = new Sync(store, () => true)
    const t = fakeTarget()
    sync.setTarget(t)
    await sync.run()
    const n = t.calls
    await sync.run()
    expect(t.calls).toBe(n)
  })

  it("resends timeline.json when a take changes", async () => {
    const takes = [take({})]
    const { store } = memoryStore(takes)
    const sync = new Sync(store, () => true)
    const t = fakeTarget()
    sync.setTarget(t)
    await sync.run()
    takes[0] = { ...takes[0], kept: true }
    await sync.run()
    expect(JSON.parse(t.files.get("001-heart-rate/vo/timeline.json")!).takes[0].kept).toBe(true)
  })

  it("sends everything again to a new target", async () => {
    const { store } = memoryStore([take({})])
    const sync = new Sync(store, () => true)
    sync.setTarget(fakeTarget("github"))
    await sync.run()
    const drive = fakeTarget("drive")
    sync.setTarget(drive)
    await sync.run()
    expect(drive.files.size).toBe(2)
  })

  it("waits while offline and says how many takes are waiting", async () => {
    const online = { v: false }
    const { store } = memoryStore([take({}), take({ id: "t2" })])
    const sync = new Sync(store, () => online.v)
    const t = fakeTarget()
    sync.setTarget(t)
    await sync.run()
    expect(t.calls).toBe(0)
    expect(sync.status).toMatchObject({ phase: "offline", pending: 2 })
    online.v = true
    await sync.run()
    expect(sync.status).toMatchObject({ phase: "idle", pending: 0 })
  })

  it("asks to sign in again on 401 and keeps the take for later", async () => {
    const { store, synced } = memoryStore([take({})])
    const sync = new Sync(store, () => true)
    const t = fakeTarget("drive", 401)
    sync.setTarget(t)
    await sync.run()
    expect(sync.status).toMatchObject({ phase: "signin", pending: 1 })
    expect(synced.get("drive")).toBeUndefined()
    t.fail = undefined
    await sync.run()
    expect(sync.status.phase).toBe("idle")
  })

  it("reports other failures as errors", async () => {
    const { store } = memoryStore([take({})])
    const sync = new Sync(store, () => true)
    sync.setTarget(fakeTarget("drive", 500))
    await sync.run()
    expect(sync.status.phase).toBe("error")
    expect(sync.status.message).toMatch(/500/)
  })

  it("does nothing with no target", async () => {
    const { store } = memoryStore([take({})])
    const sync = new Sync(store, () => true)
    sync.setTarget(null)
    await sync.run()
    expect(sync.status.phase).toBe("off")
  })
})

describe("blobToBase64", () => {
  it("round-trips bytes larger than one chunk", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 256)
    const b64 = await blobToBase64(new Blob([bytes]))
    expect(Buffer.from(b64, "base64").equals(Buffer.from(bytes))).toBe(true)
  })
})
