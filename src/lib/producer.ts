// Producer chat through OpenRouter (browser calls allowed: CORS is open, checked 2026-12-06).
// The key is stored on this device only.
import type { ScriptLine } from "./types"

const URL_ = "https://openrouter.ai/api/v1/chat/completions"

export interface ChatMsg {
  role: "system" | "user" | "assistant"
  content: string
}

const BASE_BRIEF = `You are the producer for a faceless short-form video channel. The host reads a voiceover
script line by line. You help rewrite lines so they sound spoken, not written: short, concrete, a friend
telling something weird they noticed, never an ad. Keep facts unchanged unless asked. Lines may carry
[tags] in square brackets for delivery (e.g. [sneer], [pause]); keep or suggest them when useful.`

async function call(key: string, model: string, messages: ChatMsg[], json: boolean): Promise<string> {
  const res = await fetch(URL_, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "X-Title": "Voice Studio",
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.7,
      ...(json ? { response_format: { type: "json_object" } } : {}),
    }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`OpenRouter ${res.status}: ${body.slice(0, 300)}`)
  }
  const data = await res.json()
  return data.choices?.[0]?.message?.content ?? ""
}

function parseJson<T>(s: string): T {
  const m = s.match(/\{[\s\S]*\}/)
  return JSON.parse(m ? m[0] : s) as T
}

const scriptBlock = (lines: ScriptLine[]) =>
  lines.map((l, i) => `${i + 1}. [id=${l.id}] ${l.text}${l.note ? `   (on screen: ${l.note})` : ""}`).join("\n")

export interface Rewrite {
  rewrite: string
  why: string
  reply: string
}

export interface Fix {
  lineId: string
  text: string
  why: string
}

export class Producer {
  constructor(
    private key: string,
    private model: string,
    private brief: string,
  ) {}

  private system(lines: ScriptLine[]): ChatMsg {
    return {
      role: "system",
      content: `${BASE_BRIEF}\n\n${this.brief ? "Channel brief from the host:\n" + this.brief + "\n\n" : ""}Current script:\n${scriptBlock(lines)}`,
    }
  }

  async test(): Promise<string> {
    return call(this.key, this.model, [{ role: "user", content: "Reply with the single word: ready" }], false)
  }

  /** Ask about one line. History is the chat so far for this line. */
  async rewrite(lines: ScriptLine[], line: ScriptLine, history: ChatMsg[], ask: string): Promise<Rewrite> {
    const idx = lines.findIndex(l => l.id === line.id) + 1
    const msgs: ChatMsg[] = [
      this.system(lines),
      ...history,
      {
        role: "user",
        content: `Line ${idx} (id=${line.id}): "${line.text}"\n\nHost: ${ask}\n\nAnswer as JSON: {"reply": "one or two sentences to the host", "rewrite": "the new line text (or the same text if no change)", "why": "short reason"}`,
      },
    ]
    const out = parseJson<Rewrite>(await call(this.key, this.model, msgs, true))
    return { rewrite: String(out.rewrite ?? "").trim(), why: String(out.why ?? ""), reply: String(out.reply ?? "") }
  }

  /** After a line changed, check every later line and propose fixes. */
  async followUps(lines: ScriptLine[], changedId: string, oldText: string): Promise<Fix[]> {
    const idx = lines.findIndex(l => l.id === changedId)
    const later = lines.slice(idx + 1)
    if (!later.length) return []
    const msgs: ChatMsg[] = [
      this.system(lines),
      {
        role: "user",
        content: `Line ${idx + 1} (id=${changedId}) was changed from "${oldText}" to "${lines[idx].text}".
Check every LATER line (${idx + 2}–${lines.length}) for anything that no longer follows: references, numbers,
callbacks, the twist, rhythm. Propose fixes only where needed. Answer as JSON:
{"fixes": [{"lineId": "id from the script", "text": "new line text", "why": "short reason"}]}
Return {"fixes": []} if nothing needs to change.`,
      },
    ]
    const out = parseJson<{ fixes?: Fix[] }>(await call(this.key, this.model, msgs, true))
    const ids = new Set(later.map(l => l.id))
    return (out.fixes ?? []).filter(f => ids.has(f.lineId) && f.text && f.text.trim() !== lines.find(l => l.id === f.lineId)?.text)
  }
}
