// The two places takes can go: a "Voice Studio" folder in Google Drive (signed in with a tap),
// or a private GitHub repo (pasted token, for those who want git).
import { blobToBase64, SyncError, type SyncTarget } from "./sync"

type Fetch = typeof fetch
const defaultFetch: Fetch = (...a) => fetch(...a)

async function errorText(r: Response) {
  try {
    const j = (await r.json()) as { message?: string; error?: { message?: string } }
    return j.error?.message ?? j.message ?? r.statusText
  } catch {
    return r.statusText
  }
}

async function check(r: Response) {
  if (!r.ok) throw new SyncError(r.status, await errorText(r))
  return r
}

// ---------------------------------------------------------------- Google Drive

export const DRIVE_ROOT = "Voice Studio"
const FOLDER = "application/vnd.google-apps.folder"
const API = "https://www.googleapis.com/drive/v3/files"
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"

/** Files go to My Drive › Voice Studio › <path>. Only files this app made are visible to it (drive.file). */
export class DriveTarget implements SyncTarget {
  id = "drive"
  label = "Drive"
  private ids = new Map<string, string>()

  /** getToken returns a live access token, or null when the user needs to sign in again. */
  constructor(
    private getToken: () => string | null,
    private fetchFn: Fetch = defaultFetch,
  ) {}

  private auth() {
    const t = this.getToken()
    if (!t) throw new SyncError(401, "Google sign-in expired")
    return { Authorization: `Bearer ${t}` }
  }

  private async find(parent: string, name: string, folder: boolean): Promise<string | undefined> {
    const q = [`name = '${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`, `'${parent}' in parents`, "trashed = false", folder ? `mimeType = '${FOLDER}'` : `mimeType != '${FOLDER}'`].join(" and ")
    const r = await check(await this.fetchFn(`${API}?${new URLSearchParams({ q, fields: "files(id)", spaces: "drive", pageSize: "1" })}`, { headers: this.auth() }))
    return ((await r.json()) as { files: { id: string }[] }).files[0]?.id
  }

  /** Id of the folder at path (e.g. "001-x/vo/takes"), made if missing. "" is the Voice Studio folder. */
  async folder(path: string): Promise<string> {
    const segs = [DRIVE_ROOT, ...path.split("/").filter(Boolean)]
    let parent = "root"
    let key = ""
    for (const seg of segs) {
      key = key ? `${key}/${seg}` : seg
      let id = this.ids.get(key)
      if (!id) {
        id = await this.find(parent, seg, true)
        if (!id) {
          const r = await check(
            await this.fetchFn(`${API}?fields=id`, {
              method: "POST",
              headers: { ...this.auth(), "Content-Type": "application/json" },
              body: JSON.stringify({ name: seg, mimeType: FOLDER, parents: [parent] }),
            }),
          )
          id = ((await r.json()) as { id: string }).id
        }
        this.ids.set(key, id)
      }
      parent = id
    }
    return parent
  }

  private split(path: string) {
    const i = path.lastIndexOf("/")
    return { dir: i < 0 ? "" : path.slice(0, i), name: path.slice(i + 1) }
  }

  private async create(parent: string, name: string, data: Blob, mime: string) {
    const boundary = "vs" + Math.random().toString(36).slice(2)
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [parent] })}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`,
      data,
      `\r\n--${boundary}--`,
    ])
    const r = await check(
      await this.fetchFn(`${UPLOAD}?uploadType=multipart&fields=id`, {
        method: "POST",
        headers: { ...this.auth(), "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      }),
    )
    return ((await r.json()) as { id: string }).id
  }

  async putNew(path: string, data: Blob) {
    const { dir, name } = this.split(path)
    const parent = await this.folder(dir)
    if (await this.find(parent, name, false)) return
    await this.create(parent, name, data, "audio/wav")
  }

  async putText(path: string, text: string) {
    const { dir, name } = this.split(path)
    const parent = await this.folder(dir)
    const data = new Blob([text], { type: "application/json" })
    let id = this.ids.get(path) ?? (await this.find(parent, name, false))
    if (id) {
      const r = await this.fetchFn(`${UPLOAD}/${id}?uploadType=media&fields=id`, { method: "PATCH", headers: { ...this.auth(), "Content-Type": "application/json" }, body: data })
      if (r.status !== 404) {
        await check(r)
        this.ids.set(path, id)
        return
      }
      // Deleted on Drive since: make it again.
      this.ids.delete(path)
    }
    id = await this.create(parent, name, data, "application/json")
    this.ids.set(path, id)
  }
}

// ---------------------------------------------------------------- GitHub

const GH = "https://api.github.com"

export function validRepo(repo: string) {
  return /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo.trim())
}

/** A private repo through the contents API, with a fine-grained token limited to that repo. */
export class GitHubTarget implements SyncTarget {
  id = "github"
  label = "GitHub"
  private shas = new Map<string, string>()
  private repo: string
  private token: string

  constructor(cfg: { repo: string; token: string }, private fetchFn: Fetch = defaultFetch) {
    this.repo = cfg.repo.trim()
    this.token = cfg.token.trim()
  }

  private headers(json = false) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(json ? { "Content-Type": "application/json" } : {}),
    }
  }

  private url(path: string) {
    return `${GH}/repos/${this.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`
  }

  private async put(path: string, content: string, message: string, sha?: string) {
    const r = await this.fetchFn(this.url(path), { method: "PUT", headers: this.headers(true), body: JSON.stringify(sha ? { message, content, sha } : { message, content }) })
    if (!r.ok) throw new SyncError(r.status === 403 || r.status === 404 ? 401 : r.status, await errorText(r))
    return ((await r.json()) as { content?: { sha?: string } }).content?.sha ?? ""
  }

  private async currentSha(path: string) {
    const r = await this.fetchFn(this.url(path), { headers: this.headers() })
    if (r.status === 404) return undefined
    await check(r)
    return ((await r.json()) as { sha?: string }).sha
  }

  async putNew(path: string, data: Blob, message: string) {
    try {
      await this.put(path, await blobToBase64(data), message)
    } catch (e) {
      // 422: the file is already there. Same take id, so the same audio.
      if (!(e instanceof SyncError && e.status === 422)) throw e
    }
  }

  async putText(path: string, text: string, message: string) {
    const content = await blobToBase64(new Blob([text]))
    let sha = this.shas.get(path) ?? (await this.currentSha(path))
    try {
      sha = await this.put(path, content, message, sha)
    } catch (e) {
      // Changed on GitHub since (or the sha is stale): read it and try once more.
      if (!(e instanceof SyncError && (e.status === 409 || e.status === 422))) throw e
      sha = await this.put(path, content, message, await this.currentSha(path))
    }
    this.shas.set(path, sha)
  }

  /** Checks the token can write to the repo. Returns a sentence for the settings screen. */
  async test(): Promise<string> {
    if (!validRepo(this.repo)) return "The repo should look like owner/name."
    const r = await this.fetchFn(`${GH}/repos/${this.repo}`, { headers: this.headers() })
    if (r.status === 401) return "GitHub refused the token (expired or mistyped)."
    if (r.status === 404) return "No such repo, or the token can't see it. Give the token access to this repo."
    if (!r.ok) return `GitHub answered ${r.status}.`
    const j = (await r.json()) as { private?: boolean; permissions?: { push?: boolean } }
    if (j.permissions && !j.permissions.push) return "The token can read this repo but not write. Set Contents to Read and write."
    return j.private === false ? "Works, but this repo is public: anyone can hear your takes. Make it private." : "Works. Takes will send as you record."
  }
}
