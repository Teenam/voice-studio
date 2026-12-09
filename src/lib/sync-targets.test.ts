import { describe, expect, it, vi } from "vitest"
import { DriveTarget, GitHubTarget, validRepo } from "./sync-targets"
import { SyncError } from "./sync"

vi.mock("./storage", () => ({ db: {} }))

/** A tiny Drive: files and folders by id, with parents; answers the queries DriveTarget makes. */
function fakeDrive() {
  type Item = { id: string; name: string; parent: string; folder: boolean; content: string }
  const items: Item[] = []
  let n = 0
  const log: string[] = []
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url))
    const method = init?.method ?? "GET"
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok")
    log.push(`${method} ${u.pathname}`)
    if (method === "GET" && u.pathname === "/drive/v3/files") {
      const q = u.searchParams.get("q")!
      const name = /name = '((?:[^'\\]|\\.)*)'/.exec(q)![1].replace(/\\'/g, "'")
      const parent = /'([^']+)' in parents/.exec(q)![1]
      const folder = q.includes("mimeType = ")
      return Response.json({ files: items.filter(i => i.name === name && i.parent === parent && i.folder === folder).map(i => ({ id: i.id })) })
    }
    if (method === "POST" && u.pathname === "/drive/v3/files") {
      const m = JSON.parse(String(init!.body))
      const it = { id: `f${++n}`, name: m.name, parent: m.parents[0], folder: true, content: "" }
      items.push(it)
      return Response.json({ id: it.id })
    }
    if (method === "POST" && u.pathname === "/upload/drive/v3/files") {
      const body = await (init!.body as Blob).text()
      const meta = JSON.parse(body.split("\r\n\r\n")[1].split("\r\n")[0])
      const content = body.split("\r\n\r\n")[2].split("\r\n--")[0]
      const it = { id: `f${++n}`, name: meta.name, parent: meta.parents[0], folder: false, content }
      items.push(it)
      return Response.json({ id: it.id })
    }
    if (method === "PATCH") {
      const it = items.find(i => i.id === u.pathname.split("/").pop())
      if (!it) return Response.json({ error: { message: "File not found" } }, { status: 404 })
      it.content = await (init!.body as Blob).text()
      return Response.json({ id: it.id })
    }
    return Response.json({ error: { message: "unexpected" } }, { status: 400 })
  })
  const pathOf = (it: Item): string => {
    const p = items.find(x => x.id === it.parent)
    return p ? `${pathOf(p)}/${it.name}` : it.name
  }
  const files = () => Object.fromEntries(items.filter(i => !i.folder).map(i => [pathOf(i), i.content]))
  return { fetchFn: fetchFn as unknown as typeof fetch, items, files, log }
}

describe("DriveTarget", () => {
  it("makes the Voice Studio folders once and puts files inside", async () => {
    const d = fakeDrive()
    const t = new DriveTarget(() => "tok", d.fetchFn)
    await t.putNew("001-x/vo/takes/a.wav", new Blob(["A"]), "")
    await t.putNew("001-x/vo/takes/b.wav", new Blob(["B"]), "")
    await t.putText("001-x/vo/timeline.json", "{}", "")
    expect(d.files()).toEqual({ "Voice Studio/001-x/vo/takes/a.wav": "A", "Voice Studio/001-x/vo/takes/b.wav": "B", "Voice Studio/001-x/vo/timeline.json": "{}" })
    expect(d.items.filter(i => i.folder).map(i => i.name)).toEqual(["Voice Studio", "001-x", "vo", "takes"])
  })

  it("finds folders an earlier session made instead of making new ones", async () => {
    const d = fakeDrive()
    await new DriveTarget(() => "tok", d.fetchFn).putNew("e/vo/takes/a.wav", new Blob(["A"]), "")
    await new DriveTarget(() => "tok", d.fetchFn).putNew("e/vo/takes/b.wav", new Blob(["B"]), "")
    expect(d.items.filter(i => i.folder)).toHaveLength(4)
  })

  it("doesn't upload a take twice", async () => {
    const d = fakeDrive()
    await new DriveTarget(() => "tok", d.fetchFn).putNew("e/vo/takes/a.wav", new Blob(["A"]), "")
    await new DriveTarget(() => "tok", d.fetchFn).putNew("e/vo/takes/a.wav", new Blob(["A"]), "")
    expect(d.items.filter(i => !i.folder)).toHaveLength(1)
  })

  it("replaces timeline.json in place, and remakes it if it was deleted", async () => {
    const d = fakeDrive()
    const t = new DriveTarget(() => "tok", d.fetchFn)
    await t.putText("e/vo/timeline.json", "1", "")
    await t.putText("e/vo/timeline.json", "2", "")
    expect(d.items.filter(i => !i.folder)).toHaveLength(1)
    expect(d.files()["Voice Studio/e/vo/timeline.json"]).toBe("2")
    d.items.splice(d.items.findIndex(i => i.name === "timeline.json"), 1)
    await t.putText("e/vo/timeline.json", "3", "")
    expect(d.files()["Voice Studio/e/vo/timeline.json"]).toBe("3")
  })

  it("handles quotes in names", async () => {
    const d = fakeDrive()
    const t = new DriveTarget(() => "tok", d.fetchFn)
    await t.putText("it's/vo/timeline.json", "x", "")
    await t.putText("it's/vo/timeline.json", "y", "")
    expect(d.items.filter(i => i.name === "it's")).toHaveLength(1)
  })

  it("throws 401 without calling Google when the token has expired", async () => {
    const d = fakeDrive()
    const t = new DriveTarget(() => null, d.fetchFn)
    await expect(t.putNew("e/vo/takes/a.wav", new Blob(["A"]), "")).rejects.toMatchObject({ status: 401 })
    expect(d.fetchFn).not.toHaveBeenCalled()
  })
})

function fakeGitHub(opts: { failPut?: number } = {}) {
  const files = new Map<string, { content: string; sha: string }>()
  let shaN = 0
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const method = init?.method ?? "GET"
    if (u === "https://api.github.com/repos/me/voice-takes") return Response.json({ private: true, permissions: { push: true } })
    const path = decodeURIComponent(u.replace("https://api.github.com/repos/me/voice-takes/contents/", ""))
    const existing = files.get(path)
    if (method === "GET") return existing ? Response.json({ sha: existing.sha }) : Response.json({ message: "Not Found" }, { status: 404 })
    if (opts.failPut) return Response.json({ message: "nope" }, { status: opts.failPut })
    const body = JSON.parse(String(init!.body))
    if (existing && body.sha !== existing.sha) return Response.json({ message: "conflict" }, { status: body.sha ? 409 : 422 })
    const sha = `sha${++shaN}`
    files.set(path, { content: Buffer.from(body.content, "base64").toString(), sha })
    return Response.json({ content: { sha } })
  })
  return { files, fetchFn: fetchFn as unknown as typeof fetch }
}

describe("GitHubTarget", () => {
  const cfg = { repo: "me/voice-takes", token: "tok" }
  it("treats a take that is already there as sent", async () => {
    const g = fakeGitHub()
    g.files.set("e/a.wav", { content: "old", sha: "x" })
    await new GitHubTarget(cfg, g.fetchFn).putNew("e/a.wav", new Blob(["A"]), "m")
    expect(g.files.get("e/a.wav")!.content).toBe("old")
  })
  it("rewrites timeline.json with its sha, and recovers when it changed on GitHub", async () => {
    const g = fakeGitHub()
    const t = new GitHubTarget(cfg, g.fetchFn)
    await t.putText("e/timeline.json", "1", "m")
    await t.putText("e/timeline.json", "2", "m")
    g.files.set("e/timeline.json", { content: "mac", sha: "edited" })
    await t.putText("e/timeline.json", "3", "m")
    expect(g.files.get("e/timeline.json")!.content).toBe("3")
  })
  it("turns a refused token into a sign-in error", async () => {
    const g = fakeGitHub({ failPut: 403 })
    await expect(new GitHubTarget(cfg, g.fetchFn).putNew("e/a.wav", new Blob(["A"]), "m")).rejects.toEqual(expect.any(SyncError))
    await expect(new GitHubTarget(cfg, g.fetchFn).putNew("e/a.wav", new Blob(["A"]), "m")).rejects.toMatchObject({ status: 401 })
  })
  it("tests the token", async () => {
    const g = fakeGitHub()
    expect(await new GitHubTarget(cfg, g.fetchFn).test()).toMatch(/^Works\./)
    expect(await new GitHubTarget({ repo: "nope", token: "t" }, g.fetchFn).test()).toMatch(/owner\/name/)
    expect(validRepo("https://github.com/me/x")).toBe(false)
  })
})
