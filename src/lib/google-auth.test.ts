import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DRIVE_SCOPE, finishGoogleSignIn, liveToken } from "./google-auth"

// A minimal browser: location, history and sessionStorage.
function browser(hash: string, state?: string) {
  const loc = { origin: "https://teenam.github.io", pathname: "/voice-studio/", search: "", hash }
  const store = new Map<string, string>(state ? [["g-oauth-state", state]] : [])
  vi.stubGlobal("location", loc)
  vi.stubGlobal("history", { replaceState: (_: unknown, __: string, url: string) => ((loc.hash = ""), url) })
  vi.stubGlobal("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) })
  return loc
}

describe("finishGoogleSignIn", () => {
  beforeEach(() => vi.unstubAllGlobals())
  afterEach(() => vi.unstubAllGlobals())

  it("ignores a normal page load", () => {
    browser("")
    expect(finishGoogleSignIn()).toBeNull()
  })
  it("reads the token, its lifetime, and clears it from the address bar", () => {
    const loc = browser(`#access_token=abc&expires_in=3599&state=s1&scope=${encodeURIComponent(DRIVE_SCOPE)}`, "s1")
    expect(finishGoogleSignIn(1000)).toEqual({ token: "abc", expiresAt: 1000 + 3599_000 })
    expect(loc.hash).toBe("")
  })
  it("rejects a reply this browser didn't ask for", () => {
    browser("#access_token=abc&state=evil", "s1")
    expect(() => finishGoogleSignIn()).toThrow(/didn't match/)
  })
  it("says so when the user cancels", () => {
    browser("#error=access_denied&state=s1", "s1")
    expect(() => finishGoogleSignIn()).toThrow(/cancelled/)
  })
  it("refuses a token without Drive access", () => {
    browser("#access_token=abc&state=s1&scope=email", "s1")
    expect(() => finishGoogleSignIn()).toThrow(/Drive access/)
  })
})

describe("liveToken", () => {
  it("returns the token only while it has time left", () => {
    expect(liveToken({ googleToken: "t", googleTokenExpires: 10_000_000 }, 60_000, 0)).toBe("t")
    expect(liveToken({ googleToken: "t", googleTokenExpires: 30_000 }, 60_000, 0)).toBeNull()
    expect(liveToken({ googleToken: "", googleTokenExpires: 10_000_000 }, 60_000, 0)).toBeNull()
  })
})
