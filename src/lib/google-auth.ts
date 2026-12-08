// "Sign in with Google" for sending takes to Drive. OAuth 2.0 for client-side web apps (token in the
// URL fragment), done by redirect like the OpenRouter sign-in: no Google script to load, works in the
// iPhone's Home Screen app, and no server. Scope drive.file: the app sees only files it made.
// Tokens last about an hour; the app renews by redirect when it opens, or when you tap Reconnect.

/** OAuth client id (Web application), Google Cloud project voice-studio-517119. Public by design. */
export const GOOGLE_CLIENT_ID: string =
  (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? "579632389443-jv9vcb1kfkphg7cm4am345lqtamk5330.apps.googleusercontent.com"

const STATE = "g-oauth-state"
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file"

// The page itself is the redirect target; register both in Google Cloud:
// https://teenam.github.io/voice-studio/ and http://localhost:5173/voice-studio/
export const redirectUri = () => location.origin + location.pathname

export function startGoogleSignIn(clientId = GOOGLE_CLIENT_ID, hint?: string) {
  const state = crypto.getRandomValues(new Uint32Array(4)).join("-")
  sessionStorage.setItem(STATE, state)
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: "token",
    scope: DRIVE_SCOPE,
    include_granted_scopes: "true",
    state,
  })
  if (hint) q.set("login_hint", hint)
  location.assign("https://accounts.google.com/o/oauth2/v2/auth?" + q.toString())
}

export interface GoogleToken {
  token: string
  /** ms since epoch */
  expiresAt: number
}

/**
 * Call once on load. Returns the token when this page load is a sign-in return, null otherwise.
 * Throws when Google returned an error or the reply doesn't match a request from this browser.
 */
export function finishGoogleSignIn(now = Date.now()): GoogleToken | null {
  if (!location.hash.includes("access_token=") && !location.hash.includes("error=")) return null
  const p = new URLSearchParams(location.hash.slice(1))
  const expected = sessionStorage.getItem(STATE)
  sessionStorage.removeItem(STATE)
  // The token must not stay in the address bar or history.
  history.replaceState(null, "", redirectUri() + location.search)
  if (p.get("error")) throw new Error(p.get("error") === "access_denied" ? "Google sign-in was cancelled." : `Google sign-in failed: ${p.get("error")}`)
  if (!expected || p.get("state") !== expected) throw new Error("Google sign-in reply didn't match this request. Try again.")
  if (!(p.get("scope") ?? DRIVE_SCOPE).includes(DRIVE_SCOPE)) throw new Error("Drive access was not granted. Sign in again and allow it.")
  const token = p.get("access_token")!
  const expiresAt = now + Number(p.get("expires_in") ?? 3600) * 1000
  return { token, expiresAt }
}

/** A token with at least `marginMs` left, else null. */
export function liveToken(t: { googleToken: string; googleTokenExpires: number }, marginMs = 60_000, now = Date.now()) {
  return t.googleToken && t.googleTokenExpires - now > marginMs ? t.googleToken : null
}
