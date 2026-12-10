import { useEffect, useRef, useState } from "react"
import { db } from "../lib/storage"
import type { ScriptLine, ScriptVersion, Take } from "../lib/types"
import { Producer, type ChatMsg, type Fix } from "../lib/producer"
import { chosenTake } from "../lib/export"
import { Icon } from "./Icon"

export type Tab = "takes" | "producer" | "line" | "versions"

export function Panel(props: {
  tab: Tab
  setTab: (t: Tab) => void
  line: ScriptLine | null
  lineIndex: number
  version: ScriptVersion
  versions: ScriptVersion[]
  takes: Take[]
  producer: Producer | null
  onClose: () => void
  onTakePlay: (el: HTMLAudioElement) => void
  onTakeStop: (el: HTMLAudioElement) => void
  onTakeChange: (t: Take) => void
  onTakeDelete: (t: Take) => void
  onEditLine: (lineId: string, text: string, label?: string) => Promise<ScriptVersion>
  onApplyFixes: (fixes: Fix[], label: string) => void
  onInsertAfter: (lineId: string) => void
  onDeleteLine: (lineId: string) => void
  onOpenVersion: (id: string) => void
}) {
  return (
    <aside className="panel">
      <div className="tabs">
        {(["takes", "producer", "line", "versions"] as Tab[]).map(t => (
          <button key={t} className={props.tab === t ? "active" : ""} onClick={() => props.setTab(t)}>
            {t === "takes" ? "Takes" : t === "producer" ? "Producer" : t === "line" ? "Edit line" : "Versions"}
          </button>
        ))}
        <button className="close icon-btn" onClick={props.onClose} aria-label="Close">
          <Icon name="x" />
        </button>
      </div>
      {props.line && props.tab !== "versions" && (
        <div className="panel-line">
          <span className="num">{props.lineIndex + 1}</span> {props.line.text}
        </div>
      )}
      <div className="panel-body">
        {props.tab === "takes" && props.line && <Takes {...props} line={props.line} />}
        {props.tab === "producer" && props.line && <ProducerChat {...props} line={props.line} />}
        {props.tab === "line" && props.line && <LineEdit {...props} line={props.line} />}
        {props.tab === "versions" && <Versions {...props} />}
        {!props.line && props.tab !== "versions" && <p className="muted">Tap a line.</p>}
      </div>
    </aside>
  )
}

function Takes(props: {
  line: ScriptLine
  takes: Take[]
  onTakePlay: (el: HTMLAudioElement) => void
  onTakeStop: (el: HTMLAudioElement) => void
  onTakeChange: (t: Take) => void
  onTakeDelete: (t: Take) => void
}) {
  const mine = props.takes.filter(t => t.lineId === props.line.id).sort((a, b) => b.createdAt - a.createdAt)
  const chosen = chosenTake(props.takes, props.line.id)
  if (!mine.length) return <p className="muted">No takes yet. Turn the mic on and read this line.</p>
  return (
    <div className="takes">
      {mine.map(t => (
        <TakeRow key={t.id} {...props} take={t} chosen={chosen?.id === t.id} />
      ))}
    </div>
  )
}

function TakeRow(props: {
  take: Take
  line: ScriptLine
  chosen: boolean
  onTakePlay: (el: HTMLAudioElement) => void
  onTakeStop: (el: HTMLAudioElement) => void
  onTakeChange: (t: Take) => void
  onTakeDelete: (t: Take) => void
}) {
  const [url, setUrl] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const { onTakePlay, onTakeStop } = props
  const t = props.take
  useEffect(() => {
    let u: string | null = null
    db.wav(t.id).then(b => {
      if (b) setUrl((u = URL.createObjectURL(b)))
    })
    return () => {
      if (u) URL.revokeObjectURL(u)
    }
  }, [t.id])
  useEffect(() => {
    const el = audioRef.current
    if (el) {
      el.muted = false
      el.volume = 1
    }
    return () => {
      if (el) onTakeStop(el)
    }
  }, [url, onTakeStop])
  const stale = t.lineText !== props.line.text
  return (
    <div className={"take " + (props.chosen ? "chosen" : "") + (t.incomplete ? " incomplete" : "")}>
      <div className="take-head">
        <b>Take {t.n}</b> · {t.durationSec.toFixed(1)} s{t.wpm ? ` · ${t.wpm} wpm` : ""}
        {t.incomplete && <span className="pill dim">stopped early</span>}
        {stale && <span className="pill warn">older text</span>}
        {props.chosen && <span className="pill ok">used in export</span>}
      </div>
      {url && (
        <audio
          ref={audioRef}
          controls
          muted={false}
          src={url}
          preload="none"
          onPlay={e => onTakePlay(e.currentTarget)}
          onPause={e => onTakeStop(e.currentTarget)}
          onEnded={e => onTakeStop(e.currentTarget)}
        />
      )}
      {t.transcript && <div className="heard">“{t.transcript}”</div>}
      {stale && <div className="muted small">Read as: {t.lineText}</div>}
      <div className="chips">
        {t.sounds.map((s, i) => (
          <span key={i} className="chip" title={`${s.start.toFixed(1)}–${s.end.toFixed(1)} s · ${Math.round(s.score * 100)}%`}>
            {s.label} <span className="chip-time">{s.start.toFixed(1)}s</span>
          </span>
        ))}
        {t.soundWords.map((w, i) => (
          <span key={"w" + i} className="chip word">
            “{w.w}” {w.start.toFixed(1)}s
          </span>
        ))}
        <span className="muted small">words: {t.wordSource === "none" ? "—" : `${t.words.length} (${t.wordSource})`}</span>
      </div>
      <div className="row">
        <button onClick={() => props.onTakeChange({ ...t, kept: !t.kept })}><Icon name="star" size={14} fill={t.kept} /> {t.kept ? "Kept" : "Keep"}</button>
        <button className="danger" onClick={() => confirm(`Delete take ${t.n}? This can't be undone.`) && props.onTakeDelete(t)}>
          Delete
        </button>
      </div>
    </div>
  )
}

const QUICK = ["This lands flat", "Shorter", "More like talking to a friend", "Punchier ending", "Add a delivery tag"]
type ChatItem = { role: "user" | "assistant"; content: string; rewrite?: string; why?: string; state?: "open" | "accepted" | "rejected" }
const chats = new Map<string, ChatItem[]>()

function ProducerChat(props: {
  line: ScriptLine
  lineIndex: number
  version: ScriptVersion
  producer: Producer | null
  onEditLine: (lineId: string, text: string, label?: string) => Promise<ScriptVersion>
  onApplyFixes: (fixes: Fix[], label: string) => void
}) {
  const [items, setItems] = useState<ChatItem[]>(chats.get(props.line.id) ?? [])
  const [ask, setAsk] = useState("")
  const [busy, setBusy] = useState("")
  const [fixes, setFixes] = useState<(Fix & { on: boolean })[]>([])
  const [err, setErr] = useState("")
  useEffect(() => {
    setItems(chats.get(props.line.id) ?? [])
    setFixes([])
    setErr("")
  }, [props.line.id])
  const save = (x: ChatItem[]) => {
    chats.set(props.line.id, x)
    setItems(x)
  }
  if (!props.producer) return <p className="muted">Sign in with OpenRouter in Settings to use the producer.</p>

  const send = async (q: string) => {
    if (!q.trim()) return
    setErr("")
    const next: ChatItem[] = [...items, { role: "user", content: q }]
    save(next)
    setAsk("")
    setBusy("Thinking…")
    try {
      const history: ChatMsg[] = items.map(i => ({ role: i.role, content: i.rewrite ? `${i.content}\nProposed: ${i.rewrite}` : i.content }))
      const r = await props.producer!.rewrite(props.version.lines, props.line, history, q)
      save([...next, { role: "assistant", content: r.reply, rewrite: r.rewrite !== props.line.text ? r.rewrite : undefined, why: r.why, state: "open" }])
    } catch (e) {
      setErr(String((e as Error).message))
    }
    setBusy("")
  }

  const accept = async (idx: number) => {
    const item = items[idx]
    if (!item.rewrite) return
    const oldText = props.line.text
    save(items.map((x, i) => (i === idx ? { ...x, state: "accepted" } : x)))
    const v = await props.onEditLine(props.line.id, item.rewrite, `Line ${props.lineIndex + 1} rewritten (producer)`)
    setBusy("Checking the lines after it…")
    try {
      const f = await props.producer!.followUps(v.lines, props.line.id, oldText)
      setFixes(f.map(x => ({ ...x, on: true })))
      if (!f.length) setErr("No later line needs a change.")
    } catch (e) {
      setErr(String((e as Error).message))
    }
    setBusy("")
  }

  const lineNo = (id: string) => props.version.lines.findIndex(l => l.id === id) + 1

  return (
    <div className="chat">
      <div className="msgs">
        {items.map((m, i) => (
          <div key={i} className={"msg " + m.role}>
            <div>{m.content}</div>
            {m.rewrite && (
              <div className={"proposal " + (m.state ?? "")}>
                <div className="proposed">{m.rewrite}</div>
                {m.why && <div className="muted small">{m.why}</div>}
                {m.state === "open" && (
                  <div className="row">
                    <button className="primary" onClick={() => accept(i)}>
                      Use it
                    </button>
                    <button onClick={() => save(items.map((x, j) => (j === i ? { ...x, state: "rejected" } : x)))}>No</button>
                  </div>
                )}
                {m.state === "accepted" && <div className="small ok">Applied as a new version</div>}
              </div>
            )}
          </div>
        ))}
        {fixes.length > 0 && (
          <div className="fixes">
            <b>Later lines that may need a change</b>
            {fixes.map((f, i) => (
              <label key={f.lineId} className="fix">
                <input type="checkbox" checked={f.on} onChange={() => setFixes(fixes.map((x, j) => (j === i ? { ...x, on: !x.on } : x)))} />
                <div>
                  <div>
                    <span className="num">{lineNo(f.lineId)}</span> {f.text}
                  </div>
                  <div className="muted small">
                    was: {props.version.lines.find(l => l.id === f.lineId)?.text} — {f.why}
                  </div>
                </div>
              </label>
            ))}
            <div className="row">
              <button
                className="primary"
                onClick={() => {
                  props.onApplyFixes(
                    fixes.filter(f => f.on),
                    `Follow-up fixes after line ${props.lineIndex + 1}`,
                  )
                  setFixes([])
                }}
              >
                Apply checked
              </button>
              <button onClick={() => setFixes([])}>Skip all</button>
            </div>
          </div>
        )}
        {busy && <div className="muted">{busy}</div>}
        {err && <div className="small warn">{err}</div>}
      </div>
      <div className="quick">
        {QUICK.map(q => (
          <button key={q} onClick={() => send(q)} disabled={!!busy}>
            {q}
          </button>
        ))}
      </div>
      <form
        className="ask"
        onSubmit={e => {
          e.preventDefault()
          send(ask)
        }}
      >
        <input value={ask} onChange={e => setAsk(e.target.value)} placeholder="Ask the producer about this line…" disabled={!!busy} />
        <button className="primary" disabled={!!busy || !ask.trim()}>
          Send
        </button>
      </form>
    </div>
  )
}

function LineEdit(props: {
  line: ScriptLine
  onEditLine: (lineId: string, text: string, label?: string) => Promise<ScriptVersion>
  onInsertAfter: (lineId: string) => void
  onDeleteLine: (lineId: string) => void
}) {
  const [text, setText] = useState(props.line.text)
  useEffect(() => setText(props.line.text), [props.line.id, props.line.text])
  return (
    <div className="lineedit">
      <textarea rows={4} value={text} onChange={e => setText(e.target.value)} />
      <p className="muted small">
        Put delivery notes the mic can't hear in square brackets: <code>[sneer]</code>, <code>[smile]</code>, <code>[pause]</code>. Saving
        makes a new script version; takes of the old text stay, marked "older text".
      </p>
      <div className="row">
        <button className="primary" disabled={text.trim() === props.line.text || !text.trim()} onClick={() => props.onEditLine(props.line.id, text.trim())}>
          Save as new version
        </button>
        <button onClick={() => props.onInsertAfter(props.line.id)}>Insert line after</button>
        <button className="danger" onClick={() => confirm("Remove this line from the script? (Old versions keep it.)") && props.onDeleteLine(props.line.id)}>
          Remove line
        </button>
      </div>
    </div>
  )
}

function Versions(props: { version: ScriptVersion; versions: ScriptVersion[]; takes: Take[]; onOpenVersion: (id: string) => void }) {
  const byParent = new Map<string | null, ScriptVersion[]>()
  for (const v of props.versions) byParent.set(v.parentId, [...(byParent.get(v.parentId) ?? []), v])
  const rows: { v: ScriptVersion; depth: number }[] = []
  const walk = (parent: string | null, depth: number) => {
    for (const v of byParent.get(parent) ?? []) {
      rows.push({ v, depth })
      walk(v.id, depth + 1)
    }
  }
  walk(null, 0)
  const parentOf = (v: ScriptVersion) => props.versions.find(x => x.id === v.parentId)
  return (
    <div className="versions">
      <p className="muted small">Every edit is a version. Open an older one to read from it or branch from it; nothing is lost.</p>
      {rows.map(({ v, depth }) => {
        const p = parentOf(v)
        const changed = p ? v.lines.filter(l => p.lines.find(x => x.id === l.id)?.text !== l.text).length : v.lines.length
        const takes = props.takes.filter(t => t.versionId === v.id).length
        return (
          <div key={v.id} className={"version " + (v.id === props.version.id ? "current" : "")} style={{ marginLeft: depth * 14 }}>
            <div>
              <b>{v.label}</b>
              <div className="muted small">
                {new Date(v.createdAt).toLocaleString()} · {v.lines.length} lines · {changed} changed · {takes} takes
              </div>
            </div>
            {v.id === props.version.id ? <span className="pill ok">open</span> : <button onClick={() => props.onOpenVersion(v.id)}>Open</button>}
          </div>
        )
      })}
    </div>
  )
}
