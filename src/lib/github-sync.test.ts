import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import Ajv from "ajv"
import { blobToBase64, episodeFolder, GitHubSync, syncedTimeline, takePath, timelinePath, validRepo, type SyncStore } from "./github-sync"
import type { Project, ScriptVersion, Take } from "./types"

// export.ts opens IndexedDB through storage.ts; the uploader only needs GAP_SEC from it.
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

/** In-memory store plus a fake GitHub that keeps files by path, with shas. */
function setup(takes: Take[], opts: { online?: boolean; failPut?: number } = {}) {
  const synced = new Set<string>()
  const timelines = new Map<string, { body: string; sha: string }>()
  const store: SyncStore = {
    projects: async () => [project],
    version: async id => (id === version.id ? version : undefined),
    takes: async pid => takes.filter(t => t.projectId === pid),
    wav: async id => new Blob([`RIFF-${id}`]),
    syncedTakeIds: async () => new Set(synced),
    markTakeSynced: async id => void synced.add(id),
    timelineState: async pid => timelines.get(pid),
    saveTimelineState: async (pid, s) => void timelines.set(pid, s),
  }
  const files = new Map<string, { content: string; sha: string }>()
  const calls: { method: string; path: string; body?: { content: string; sha?: string } }[] = []
  let shaN = 0
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const method = init?.method ?? "GET"
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok")
    if (u === "https://api.github.com/repos/me/voice-takes") return Response.json({ private: true, permissions: { push: true } })
    const path = decodeURIComponent(u.replace("https://api.github.com/repos/me/voice-takes/contents/", ""))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path, body })
    const existing = files.get(path)
    if (method === "GET") return existing ? Response.json({ sha: existing.sha }) : Response.json({ message: "Not Found" }, { status: 404 })
    if (opts.failPut) return Response.json({ message: "nope" }, { status: opts.failPut })
    if (existing && body.sha !== existing.sha) return Response.json({ message: existing && !body.sha ? '"sha" wasn\'t supplied' : "sha mismatch" }, { status: existing && !body.sha ? 422 : 409 })
    const sha = `sha${++shaN}`
    files.set(path, { content: body.content, sha })
    return Response.json({ content: { sha } }, { status: existing ? 200 : 201 })
  })
  const online = { value: opts.online ?? true }
  const sync = new GitHubSync(store, fetchFn as unknown as typeof fetch, () => online.value)
  sync.configure({ repo: "me/voice-takes", token: "tok" })
  return { sync, store, files, calls, synced, online, fetchFn }
}

const decode = (b64: string) => Buffer.from(b64, "base64").toString("utf8")

describe("paths", () => {
  it("keeps episode folders to safe characters", () => {
    expect(episodeFolder({ episode: "001-heart-rate", name: "x" })).toBe("001-heart-rate")
    expect(episodeFolder({ episode: "  002 What if? / you  ", name: "x" })).toBe("002-What-if-you")
    expect(episodeFolder({ episode: "", name: "" })).toBe("episode")
  })
  it("gives every take its own file, even after a take number is reused", () => {
    const a = takePath(project, take({ id: "tA", n: 2 }))
    const b = takePath(project, take({ id: "tB", n: 2 }))
    expect(a).toBe("001-heart-rate/vo/takes/l1-take2-tA.wav")
    expect(a).not.toBe(b)
    expect(timelinePath(project)).toBe("001-heart-rate/vo/timeline.json")
  })
  it("checks the repo name", () => {
    expect(validRepo("me/voice-takes")).toBe(true)
    expect(validRepo("voice-takes")).toBe(false)
    expect(validRepo("https://github.com/me/x")).toBe(false)
  })
})

describe("syncedTimeline", () => {
  it("matches the timeline schema and points at the uploaded take files", () => {
    const t1 = take({ id: "t1", durationSec: 2 })
    const t2 = take({ id: "t2", lineId: "l2", lineText: "Second line.", durationSec: 3 })
    const { body } = syncedTimeline(project, version, [t1, t2], new Date(0))
    const doc = JSON.parse(body)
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

describe("GitHubSync", () => {
  it("uploads each take once, then timeline.json", async () => {
    const takes = [take({ id: "t1" }), take({ id: "t2", lineId: "l2", lineText: "Second line." })]
    const { sync, files, synced } = setup(takes)
    await sync.run()
    expect([...files.keys()].sort()).toEqual(["001-heart-rate/vo/takes/l1-take1-t1.wav", "001-heart-rate/vo/takes/l2-take1-t2.wav", "001-heart-rate/vo/timeline.json"])
    expect(decode(files.get("001-heart-rate/vo/takes/l1-take1-t1.wav")!.content)).toBe("RIFF-t1")
    expect(JSON.parse(decode(files.get("001-heart-rate/vo/timeline.json")!.content)).takes).toHaveLength(2)
    expect([...synced].sort()).toEqual(["t1", "t2"])
    expect(sync.status).toMatchObject({ phase: "idle", pending: 0 })
  })

  it("sends nothing on a second run when nothing changed", async () => {
    const { sync, calls } = setup([take({})])
    await sync.run()
    const n = calls.length
    await sync.run()
    expect(calls.length).toBe(n)
  })

  it("rewrites timeline.json with its sha when a take changes", async () => {
    const takes = [take({})]
    const { sync, files, calls } = setup(takes)
    await sync.run()
    takes[0] = { ...takes[0], kept: true }
    await sync.run()
    const puts = calls.filter(c => c.method === "PUT" && c.path.endsWith("timeline.json"))
    expect(puts).toHaveLength(2)
    expect(puts[1].body!.sha).toBe("sha2")
    expect(JSON.parse(decode(files.get("001-heart-rate/vo/timeline.json")!.content)).takes[0].kept).toBe(true)
  })

  it("recovers when timeline.json changed on GitHub since the last upload", async () => {
    const takes = [take({})]
    const { sync, files } = setup(takes)
    await sync.run()
    files.set("001-heart-rate/vo/timeline.json", { content: "", sha: "edited-on-mac" })
    takes.push(take({ id: "t2", lineId: "l2", lineText: "Second line." }))
    await sync.run()
    expect(JSON.parse(decode(files.get("001-heart-rate/vo/timeline.json")!.content)).takes).toHaveLength(2)
    expect(sync.status.phase).toBe("idle")
  })

  it("treats a take that is already on GitHub as uploaded", async () => {
    const { sync, files, synced } = setup([take({})])
    files.set("001-heart-rate/vo/takes/l1-take1-t1.wav", { content: "x", sha: "old" })
    await sync.run()
    expect(synced.has("t1")).toBe(true)
    expect(sync.status.phase).toBe("idle")
  })

  it("waits while offline and says how many takes are waiting", async () => {
    const { sync, calls, online } = setup([take({}), take({ id: "t2" })], { online: false })
    await sync.run()
    expect(calls).toHaveLength(0)
    expect(sync.status).toMatchObject({ phase: "offline", pending: 2 })
    online.value = true
    await sync.run()
    expect(sync.status).toMatchObject({ phase: "idle", pending: 0 })
  })

  it("reports a refused token and keeps the take for later", async () => {
    const { sync, synced } = setup([take({})], { failPut: 401 })
    await sync.run()
    expect(sync.status.phase).toBe("error")
    expect(sync.status.message).toMatch(/token/)
    expect(synced.size).toBe(0)
  })

  it("does nothing when not configured", async () => {
    const { sync, fetchFn } = setup([take({})])
    sync.configure(null)
    await sync.run()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(sync.status.phase).toBe("off")
  })

  it("tests the token against the repo", async () => {
    const { sync } = setup([])
    expect(await sync.test({ repo: "me/voice-takes", token: "tok" })).toMatch(/^Works\./)
    expect(await sync.test({ repo: "nope", token: "tok" })).toMatch(/owner\/name/)
  })
})

describe("blobToBase64", () => {
  it("round-trips bytes larger than one chunk", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 256)
    const b64 = await blobToBase64(new Blob([bytes]))
    expect(Buffer.from(b64, "base64").equals(Buffer.from(bytes))).toBe(true)
  })
})
