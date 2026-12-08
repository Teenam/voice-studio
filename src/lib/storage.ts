import { createStore, get, set, del, keys, getMany } from "idb-keyval"
import {
  defaultSettings,
  type Project,
  type ScriptVersion,
  type Settings,
  type Take,
} from "./types"

const store = createStore("voice-studio", "kv")
const SYNC_TARGETS = ["drive", "github"]

export const uid = (prefix: string) =>
  prefix + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 7)

async function listByPrefix<T>(prefix: string): Promise<T[]> {
  const all = (await keys(store)) as string[]
  const wanted = all.filter(k => typeof k === "string" && k.startsWith(prefix))
  return (await getMany(wanted, store)) as T[]
}

export const db = {
  async settings(): Promise<Settings> {
    return { ...defaultSettings, ...((await get("settings", store)) ?? {}) }
  },
  saveSettings: (s: Settings) => set("settings", s, store),

  projects: () => listByPrefix<Project>("project:"),
  saveProject: (p: Project) => set("project:" + p.id, p, store),
  async deleteProject(id: string) {
    for (const v of await db.versions(id)) await del("version:" + v.id, store)
    for (const t of await db.takes(id)) await db.deleteTake(t.id)
    for (const t of SYNC_TARGETS) await del(`syncTimeline:${t}:${id}`, store)
    await del("project:" + id, store)
  },

  async versions(projectId: string) {
    const all = await listByPrefix<ScriptVersion>("version:")
    return all.filter(v => v.projectId === projectId).sort((a, b) => a.createdAt - b.createdAt)
  },
  version: (id: string) => get<ScriptVersion>("version:" + id, store),
  saveVersion: (v: ScriptVersion) => set("version:" + v.id, v, store),

  async takes(projectId: string) {
    const all = await listByPrefix<Take>("take:")
    return all.filter(t => t.projectId === projectId).sort((a, b) => a.createdAt - b.createdAt)
  },
  saveTake: (t: Take) => set("take:" + t.id, t, store),
  async deleteTake(id: string) {
    await del("take:" + id, store)
    await del("wav:" + id, store)
    for (const t of SYNC_TARGETS) await del(`synced:${t}:${id}`, store)
  },
  wav: (takeId: string) => get<Blob>("wav:" + takeId, store),
  saveWav: (takeId: string, b: Blob) => set("wav:" + takeId, b, store),

  // Sending bookkeeping, per target ("drive", "github"); see sync.ts.
  async syncedTakeIds(target: string) {
    const prefix = `synced:${target}:`
    const all = (await keys(store)) as string[]
    return new Set(all.filter(k => typeof k === "string" && k.startsWith(prefix)).map(k => k.slice(prefix.length)))
  },
  markTakeSynced: (target: string, takeId: string) => set(`synced:${target}:${takeId}`, 1, store),
  timelineState: (target: string, projectId: string) => get<string>(`syncTimeline:${target}:${projectId}`, store),
  saveTimelineState: (target: string, projectId: string, compare: string) => set(`syncTimeline:${target}:${projectId}`, compare, store),

  exportDir: () => get<FileSystemDirectoryHandle>("exportDir", store),
  saveExportDir: (h: FileSystemDirectoryHandle) => set("exportDir", h, store),
}

/** Ask the browser not to evict our data. Safari evicts after ~7 days unused unless installed. */
export async function requestPersistence(): Promise<boolean> {
  try {
    if (navigator.storage?.persisted && (await navigator.storage.persisted())) return true
    return (await navigator.storage?.persist?.()) ?? false
  } catch {
    return false
  }
}
