// Sends takes off the device as they are recorded, so a recording on the phone reaches the Mac
// (and any Claude session) with no Export, download or drag.
//
// Layout, under the target's root (a Drive folder "Voice Studio", or a GitHub repo):
//   <episode>/vo/takes/<lineId>-take<n>-<takeId>.wav   one per take, never rewritten
//   <episode>/vo/timeline.json                        rewritten when it changes; "file" points into takes/
// full.wav is not sent: scripts/full_wav.py builds it on the Mac from the takes.
import { GAP_SEC } from "./export"
import { chosenTake, timelineDoc, timelineTake, type TimelineTake } from "./timeline"
import type { Project, ScriptVersion, Take } from "./types"

/** Where files go. Each method is safe to repeat. */
export interface SyncTarget {
  /** Short id used to remember what was sent where ("drive", "github"). */
  id: string
  /** Shown in the header: "on Drive". */
  label: string
  /** Create a file that never changes. Resolves if it already exists. */
  putNew(path: string, data: Blob, message: string): Promise<void>
  /** Create or replace a text file. */
  putText(path: string, text: string, message: string): Promise<void>
}

/** HTTP failure from a target. status 401 means the sign-in or token needs renewing. */
export class SyncError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export type SyncPhase = "off" | "idle" | "uploading" | "offline" | "signin" | "error"
export interface SyncStatus {
  phase: SyncPhase
  /** Takes not sent yet. */
  pending: number
  message: string
  /** Target label, e.g. "Drive". */
  where: string
}

/** What the uploader needs from storage; db implements it, tests fake it. */
export interface SyncStore {
  projects(): Promise<Project[]>
  version(id: string): Promise<ScriptVersion | undefined>
  takes(projectId: string): Promise<Take[]>
  wav(takeId: string): Promise<Blob | undefined>
  syncedTakeIds(target: string): Promise<Set<string>>
  markTakeSynced(target: string, takeId: string): Promise<void>
  /** The last timeline sent for a project, as syncedTimeline().compare. */
  timelineState(target: string, projectId: string): Promise<string | undefined>
  saveTimelineState(target: string, projectId: string, compare: string): Promise<void>
}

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

/**
 * timeline.json as sent. Offsets come from each take's stored length, which is what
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

const plural = (n: number) => `${n} take${n === 1 ? "" : "s"}`

export class Sync {
  status: SyncStatus = { phase: "off", pending: 0, message: "", where: "" }
  onStatus: ((s: SyncStatus) => void) | null = null
  private target: SyncTarget | null = null
  private running: Promise<void> | null = null
  private again = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private store: SyncStore,
    private isOnline: () => boolean = () => (typeof navigator === "undefined" ? true : navigator.onLine),
  ) {}

  /** Pick where takes go; null turns sending off. */
  setTarget(target: SyncTarget | null) {
    this.target = target
    if (!target) this.set({ phase: "off", pending: 0, message: "" })
    else this.set({ phase: "idle", pending: 0, message: "" })
  }

  get enabled() {
    return this.target !== null
  }

  /** Run soon; calls within the delay fold into one run. */
  schedule(delayMs = 1500) {
    if (!this.target) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.run()
    }, delayMs)
  }

  /** Send every take not sent yet, then each changed timeline.json. Safe to call any time. */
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
        } while (this.again && this.target)
      } finally {
        this.running = null
      }
    })()
    return this.running
  }

  private set(s: Omit<SyncStatus, "where">) {
    this.status = { ...s, where: this.target?.label ?? "" }
    this.onStatus?.(this.status)
  }

  private async pass() {
    const target = this.target
    if (!target) return
    const projects = await this.store.projects()
    const synced = await this.store.syncedTakeIds(target.id)
    const work: { project: Project; takes: Take[]; todo: Take[] }[] = []
    let pending = 0
    for (const project of projects) {
      const takes = await this.store.takes(project.id)
      const todo = takes.filter(t => !synced.has(t.id))
      pending += todo.length
      work.push({ project, takes, todo })
    }
    if (!this.isOnline()) {
      this.set({ phase: "offline", pending, message: pending ? `${plural(pending)} will send when you're back online` : "Offline" })
      return
    }

    try {
      for (const w of work) {
        for (const take of w.todo) {
          if (this.target !== target) return
          this.set({ phase: "uploading", pending, message: `Sending ${plural(pending)}…` })
          const blob = await this.store.wav(take.id)
          if (blob) await target.putNew(takePath(w.project, take), blob, `Take ${take.n} of line ${take.lineId} (${episodeFolder(w.project)})`)
          await this.store.markTakeSynced(target.id, take.id)
          pending--
        }
        await this.syncTimeline(target, w.project, w.takes, synced, w.todo)
      }
      this.set({ phase: "idle", pending: 0, message: `Takes are on ${target.label}` })
    } catch (e) {
      if (e instanceof SyncError && e.status === 401) {
        this.set({ phase: "signin", pending, message: `${target.label} needs you to sign in again. Takes are safe on this device until then.` })
      } else if (!this.isOnline()) {
        this.set({ phase: "offline", pending, message: `${plural(pending)} will send when you're back online` })
      } else {
        const detail = e instanceof SyncError ? `${e.status}: ${e.message}` : (e as Error).message
        this.set({ phase: "error", pending, message: `Sending to ${target.label} failed (${detail}). It retries on the next take.` })
      }
    }
  }

  private async syncTimeline(target: SyncTarget, project: Project, takes: Take[], syncedBefore: Set<string>, justSent: Take[]) {
    // Only projects with something sent get a timeline.
    if (!takes.some(t => syncedBefore.has(t.id)) && !justSent.length) return
    const version = await this.store.version(project.currentVersionId)
    if (!version) return
    const { body, compare } = syncedTimeline(project, version, takes)
    if ((await this.store.timelineState(target.id, project.id)) === compare) return
    await target.putText(timelinePath(project), body, `timeline.json (${episodeFolder(project)})`)
    await this.store.saveTimelineState(target.id, project.id, compare)
  }
}
