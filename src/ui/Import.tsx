import { useState } from "react"
import { parseScript } from "../lib/script"
import { SAMPLE_SCRIPT } from "../lib/sample-script"
import { Icon } from "./Icon"

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60)

export function Import(props: { onCreate: (name: string, episode: string, text: string) => void; onCancel?: () => void }) {
  const [text, setText] = useState("")
  const [episode, setEpisode] = useState("")
  const parsed = text.trim() ? parseScript(text) : null
  const name = parsed?.title || "Untitled"
  const ep = episode || slug(name.replace(/^(\d+)\s*[·.-]\s*/, "$1-"))

  const onFile = async (f: File | undefined) => {
    if (!f) return
    setText(await f.text())
    const m = f.webkitRelativePath || ""
    if (m) setEpisode(m.split("/").slice(-2, -1)[0] ?? "")
  }

  return (
    <div className="import">
      <a className="icon-btn back" href="https://teenam.github.io/#voice-studio" title="All apps (teenam.github.io)">
        <Icon name="back" />
        teenam
      </a>
      <h1>New script</h1>
      <p className="muted">
        Paste the script or open the <code>script.md</code> file. A table with a <b>Voice</b> column is read line by line; the
        <b> On screen</b> column comes along as a note. Anything else: one line per row. The script stays on this device.
      </p>
      <div className="row">
        <label className="file">
          Open a file… <input type="file" accept=".md,.txt,text/*" onChange={e => onFile(e.target.files?.[0])} />
        </label>
        <button
          onClick={() => {
            setText(SAMPLE_SCRIPT)
            setEpisode("practice")
          }}
        >
          Try a practice script
        </button>
      </div>
      <textarea value={text} onChange={e => setText(e.target.value)} placeholder="Paste the script here" rows={12} />
      <div className="row">
        <label>
          Episode folder name
          <input value={ep} onChange={e => setEpisode(e.target.value)} placeholder="001-what-if…" />
        </label>
      </div>
      {parsed && (
        <div className="preview">
          <b>{parsed.lines.length} lines</b> · {name}
          <ol>
            {parsed.lines.slice(0, 5).map(l => (
              <li key={l.id}>{l.text}</li>
            ))}
            {parsed.lines.length > 5 && <li className="muted">…</li>}
          </ol>
        </div>
      )}
      <div className="row">
        <button className="primary" disabled={!parsed?.lines.length} onClick={() => props.onCreate(name, ep, text)}>
          Create
        </button>
        {props.onCancel && <button onClick={props.onCancel}>Cancel</button>}
      </div>
    </div>
  )
}
