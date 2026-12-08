// "Sign in with OpenRouter": OAuth PKCE, so each browser gets its own capped key with no pasting.
// Flow and parameters from openrouter.ai/docs/guides/overview/auth/oauth (read 2026-12-09).

const VERIFIER = "or-pkce-verifier"
const STATE = "or-pkce-state"

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)))

// The page itself is the callback: localhost (any port) or the https GitHub Pages address.
const callbackUrl = () => location.origin + location.pathname

function browserName() {
  const ua = navigator.userAgent
  const device = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Mac/.test(ua) ? "Mac" : "device"
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "browser"
  return `${browser} on ${device}`
}

export async function startSignIn(limitUsd = 5) {
  const verifier = random()
  const state = random()
  sessionStorage.setItem(VERIFIER, verifier)
  sessionStorage.setItem(STATE, state)
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
  const q = new URLSearchParams({
    callback_url: callbackUrl(),
    code_challenge: b64url(hash),
    code_challenge_method: "S256",
    key_label: `Voice Studio · ${browserName()} · ${location.host}`,
    limit: String(limitUsd),
    expiration: "never",
    state,
  })
  location.assign("https://openrouter.ai/auth?" + q.toString())
}

// Call once on load. Returns the new key, null when this page load is not a sign-in return.
export async function finishSignIn(): Promise<string | null> {
  const params = new URLSearchParams(location.search)
  const code = params.get("code")
  if (!code) return null
  const verifier = sessionStorage.getItem(VERIFIER)
  const expected = sessionStorage.getItem(STATE)
  sessionStorage.removeItem(VERIFIER)
  sessionStorage.removeItem(STATE)
  // Drop ?code from the address bar and history either way: it must not be reused or synced.
  history.replaceState(null, "", callbackUrl() + location.hash)
  if (!verifier) throw new Error("Sign-in started in another tab or browser. Try again from this one.")
  if (expected && params.get("state") !== expected) throw new Error("Sign-in reply didn't match this request. Try again.")
  const res = await fetch("https://openrouter.ai/api/v1/auth/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
  })
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const { key } = (await res.json()) as { key?: string }
  if (!key) throw new Error("OpenRouter sent no key.")
  return key
}
