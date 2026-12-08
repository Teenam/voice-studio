// Uploads takes to a private GitHub repo as they are recorded, so a recording on the phone
// reaches the Mac (and any Claude session) with no Export, download or drag.
//
// Layout in the repo:   <episode>/vo/takes/<lineId>-take<n>-<takeId>.wav   (one per take, never rewritten)
//                       <episode>/vo/timeline.json                        (rewritten when it changes)
// full.wav is not uploaded: scripts/full_wav.py builds it on the Mac from the takes.
//
// Uses the REST contents API with a fine-grained token limited to that one repo.
import { GAP_SEC } from "./export"
import { chosenTake, timelineDoc, timelineTake, type TimelineTake } from "./timeline"
import type { Project, ScriptVersion, Take } from "./types"

export interface SyncConfig {
  /** "owner/name" */
  repo: string
  token: string
}

export type SyncPhase = "off" | "idle" | "uploading" | "offline" | "error"
export interface SyncStatus {
  phase: SyncPhase
  /** Takes not uploaded yet. */
  pending: number
  message: string
}

/** What the uploader needs from storage; db implements it, tests fake it. */
export interface SyncStore {
  projects(): Promise<Project[]>
  version(id: string): Promise<ScriptVersion | undefined>
  takes(projectId: string): Promise<Take[]>
  wav(takeId: string): Promise<Blob | undefined>
  syncedTakeIds(): Promise<Set<string>>
  markTakeSynced(takeId: string): Promise<void>
  timelineState(projectId: string): Promise<{ body: string; sha: string } | undefined>
  saveTimelineState(projectId: string, s: { body: string; sha: string }): Promise<void>
}

const API = "https://api.github.com"

/** Folder name for an episode: letters, digits, dot, dash and underscore only. */
export function episodeFolder(p: Pick<Project, "episode" | "name">) {
  const raw = (p.episode || p.name || "episode").trim()
  return (
    raw
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[-.]+|-+$/g, "")
      .slice(0, 100) || "episode"
  )
}

/** Relative to <episode>/vo/, which is where timeline.json sits. */
export const takeFile = (t: Take) => `takes/${t.lineId}-take${t.n}-${t.id}.wav`
export const takePath = (p: Project, t: Take) => `${episodeFolder(p)}/vo/${takeFile(t)}`
export const timelinePath = (p: Project) => `${episodeFolder(p)}/vo/timeline.json`

export function validRepo(repo: string) {
  return /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo.trim())
}

/**
 * timeline.json as uploaded. Offsets come from each take's stored length, which is what
 * scripts/full_wav.py joins. `compare` leaves out exportedAt, so an unchanged timeline is not re-sent.
 */
export function syncedTimeline(project: Project, version: ScriptVersion, takes: Take[], exportedAt = new Date()) {
  const entries: TimelineTake[] = []
  const missing: string[] = []
  let offset = 0
  let sampleRate = 48000
  for (const [i, line] of version.lines.entries()) {
    const take = chosenTake(takes, line.id)
    if (!take) {
      missing.push(`${i + 1}`)
      continue
    }
    if (entries.length) offset += GAP_SEC
    if (take.sampleRate) sampleRate = take.sampleRate
    entries.push(timelineTake(take, line, i, takeFile(take), version, offset))
    offset += take.durationSec
  }
  const timeline = timelineDoc({ project, version, takes: entries, missing, sampleRate, gapSec: GAP_SEC, durationSec: offset, exportedAt })
  return { body: JSON.stringify(timeline, null, 2), compare: JSON.stringify({ ...timeline, exportedAt: null }) }
}

export async function blobToBase64(b: Blob): Promise<string> {
  const bytes = new Uint8Array(await b.arrayBuffer())
  let s = ""
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  return btoa(s)
}

const textToBase64 = (t: string) => blobToBase64(new Blob([t]))

export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export class GitHubSync {
  status: SyncStatus = { phase: "off", pending: 0, message: "" }
  onStatus: ((s: SyncStatus) => void) | null = null
  private cfg: SyncConfig | null = null
  private running: Promise<void> | null = null
  private again = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private store: SyncStore,
    private fetchFn: typeof fetch = (...a) => fetch(...a),
    private isOnline: () => boolean = () => (typeof navigator === "undefined" ? true : navigator.onLine),
  ) {}

  configure(cfg: SyncConfig | null) {
    const ok = cfg && cfg.token.trim() && validRepo(cfg.repo)
    this.cfg = ok ? { repo: cfg.repo.trim(), token: cfg.token.trim() } : null
    if (!this.cfg) this.set({ phase: "off", pending: 0, message: "" })
    else if (this.status.phase === "off") this.set({ phase: "idle", pending: 0, message: "" })
  }

  get enabled() {
    return this.cfg !== null
  }

  /** Run soon; calls within the delay fold into one run. */
  schedule(delayMs = 1500) {
    if (!this.cfg) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.run()
    }, delayMs)
  }

  /** Upload every take not sent yet, then each changed timeline.json. Safe to call any time. */
  run(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      try {
        do {
          this.again = false
          await this.pass()
        } while (this.again && this.cfg)
      } finally {
        this.running = null
      }
    })()
    return this.running
  }

  /** Checks the token can write to the repo. Returns a sentence for the settings screen. */
  async test(cfg: SyncConfig): Promise<string> {
    if (!validRepo(cfg.repo)) return "The repo should look like owner/name."
    const r = await this.fetchFn(`${API}/repos/${cfg.repo.trim()}`, { headers: this.headers(cfg.token.trim()) })
    if (r.status === 401) return "GitHub refused the token (expired or mistyped)."
    if (r.status === 404) return "No such repo, or the token can't see it. Give the token access to this repo."
    if (!r.ok) return `GitHub answered ${r.status}.`
    const j = (await r.json()) as { private?: boolean; permissions?: { push?: boolean } }
    if (j.permissions && !j.permissions.push) return "The token can read this repo but not write. Set Contents to Read and write."
    return j.private === false ? "Works, but this repo is public: anyone can hear your takes. Make it private." : "Works. Takes will upload as you record."
  }

  private set(s: SyncStatus) {
    this.status = s
    this.onStatus?.(s)
  }

  private headers(token: string) {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    }
  }

  private url(path: string) {
    return `${API}/repos/${this.cfg!.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`
  }

  private async put(path: string, content: string, message: string, sha?: string) {
    const r = await this.fetchFn(this.url(path), {
      method: "PUT",
      headers: { ...this.headers(this.cfg!.token), "Content-Type": "application/json" },
      body: JSON.stringify(sha ? { message, content, sha } : { message, content }),
    })
    if (!r.ok) throw new GitHubError(r.status, await errorText(r))
    const j = (await r.json()) as { content?: { sha?: string } }
    return j.content?.sha ?? ""
  }

  private async currentSha(path: string): Promise<string | undefined> {
    const r = await this.fetchFn(this.url(path), { headers: this.headers(this.cfg!.token) })
    if (r.status === 404) return undefined
    if (!r.ok) throw new GitHubError(r.status, await errorText(r))
    return ((await r.json()) as { sha?: string }).sha
  }

  private async pass() {
    if (!this.cfg) return
    const projects = await this.store.projects()
    const synced = await this.store.syncedTakeIds()
    const work: { project: Project; takes: Take[]; todo: Take[] }[] = []
    let pending = 0
    for (const project of projects) {
      const takes = await this.store.takes(project.id)
      const todo = takes.filter(t => !synced.has(t.id))
      pending += todo.length
      work.push({ project, takes, todo })
    }
    if (!this.isOnline()) {
      this.set({ phase: "offline", pending, message: pending ? `${pending} take${pending === 1 ? "" : "s"} will upload when you're back online` : "Offline" })
      return
    }

    try {
      for (const w of work) {
        for (const take of w.todo) {
          if (!this.cfg) return
          this.set({ phase: "uploading", pending, message: `Uploading ${pending} take${pending === 1 ? "" : "s"}…` })
          const blob = await this.store.wav(take.id)
          if (blob) {
            try {
              await this.put(takePath(w.project, take), await blobToBase64(blob), `Take ${take.n} of line ${take.lineId} (${episodeFolder(w.project)})`)
            } catch (e) {
              // 422 here means the file is already there: same take id, so the same audio.
              if (!(e instanceof GitHubError && e.status === 422)) throw e
            }
          }
          await this.store.markTakeSynced(take.id)
          pending--
        }
        await this.syncTimeline(w.project, w.takes, synced, w.todo)
      }
      this.set({ phase: "idle", pending: 0, message: "Takes are on GitHub" })
    } catch (e) {
      const msg =
        e instanceof GitHubError
          ? e.status === 401
            ? "GitHub refused the token. Check it in Settings."
            : e.status === 403 || e.status === 404
              ? "The token can't write to that repo. Check it in Settings."
              : `GitHub upload failed (${e.status}): ${e.message}`
          : this.isOnline()
            ? `Upload failed: ${(e as Error).message}`
            : "Offline"
      this.set({ phase: this.isOnline() ? "error" : "offline", pending, message: msg })
    }
  }

  private async syncTimeline(project: Project, takes: Take[], syncedBefore: Set<string>, justSent: Take[]) {
    // Only projects with something on GitHub get a timeline.
    if (!takes.some(t => syncedBefore.has(t.id)) && !justSent.length) return
    const version = await this.store.version(project.currentVersionId)
    if (!version) return
    const { body, compare } = syncedTimeline(project, version, takes)
    const prev = await this.store.timelineState(project.id)
    if (prev?.body === compare) return
    const path = timelinePath(project)
    const message = `timeline.json (${episodeFolder(project)})`
    let sha = prev?.sha || (await this.currentSha(path))
    try {
      sha = await this.put(path, await textToBase64(body), message, sha)
    } catch (e) {
      // The file changed on GitHub since (or the saved sha is stale): read it and try once more.
      if (!(e instanceof GitHubError && (e.status === 409 || e.status === 422))) throw e
      sha = await this.put(path, await textToBase64(body), message, await this.currentSha(path))
    }
    await this.store.saveTimelineState(project.id, { body: compare, sha })
  }
}

async function errorText(r: Response) {
  try {
    const j = (await r.json()) as { message?: string }
    return j.message ?? r.statusText
  } catch {
    return r.statusText
  }
}
