import { useState } from "react"
import { Producer } from "../lib/producer"
import { startSignIn } from "../lib/openrouter-auth"
import type { Settings as S } from "../lib/types"
import type { ModelStatus } from "../lib/stt"
import type { SyncStatus } from "../lib/sync"

export function Settings(props: {
  settings: S
  onChange: (s: S) => void
  onClose: () => void
  modelStatus: ModelStatus
  tagStatus: string
  inputInfo: string
  persisted: boolean
  onTestFile: (f: File) => void
  onNewScript: () => void
  onDeleteProject: () => void
  syncStatus: SyncStatus
  onTestGitHub: (cfg: { repo: string; token: string }) => Promise<string>
  googleAvailable: boolean
  onGoogleSignIn: () => void
  onGoogleSignOut: () => void
}) {
  const s = props.settings
  const set = <K extends keyof S>(k: K, v: S[K]) => props.onChange({ ...s, [k]: v })
  const [test, setTest] = useState("")
  const [syncTest, setSyncTest] = useState("")
  return (
    <div className="modal" onClick={props.onClose}>
      <div className="sheet" onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>Settings</h2>
          <button onClick={props.onClose}>Done</button>
        </div>

        <h3>Producer (OpenRouter)</h3>
        {s.openrouterKey ? (
          <div className="row">
            <span className="small">Key in this browser ends …{s.openrouterKey.slice(-4)}</span>
            <button onClick={() => confirm("Remove the key from this browser? It stays on your OpenRouter account until you delete it there.") && set("openrouterKey", "")}>
              Remove from this browser
            </button>
            <a className="small" href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">Manage keys</a>
          </div>
        ) : (
          <div className="row">
            <button className="primary" onClick={() => startSignIn(5)}>Sign in with OpenRouter</button>
            <span className="muted small">Makes a key for this browser only, capped at $5. You can change the cap on the next page.</span>
          </div>
        )}
        <details>
          <summary className="small muted">Paste a key instead</summary>
          <label>
            API key <span className="muted small">— kept in this browser only, never in the repo</span>
            <input type="password" value={s.openrouterKey} onChange={e => set("openrouterKey", e.target.value.trim())} placeholder="sk-or-…" autoComplete="off" />
          </label>
        </details>
        <label>
          Model
          <input value={s.model} onChange={e => set("model", e.target.value.trim())} />
        </label>
        <div className="row">
          <button
            disabled={!s.openrouterKey}
            onClick={async () => {
              setTest("Testing…")
              try {
                setTest("OK: " + (await new Producer(s.openrouterKey, s.model, "").test()).slice(0, 40))
              } catch (e) {
                setTest(String((e as Error).message))
              }
            }}
          >
            Test connection
          </button>
          <span className="small">{test}</span>
        </div>
        <label>
          Channel brief <span className="muted small">— paste your style guide; the producer reads it every time</span>
          <textarea rows={5} value={s.producerBrief} onChange={e => set("producerBrief", e.target.value)} />
        </label>

        <h3>Send takes to Claude</h3>
        {props.googleAvailable && (
          <>
            {s.googleConnected ? (
              <div className="row">
                <span className="small">
                  Signed in with Google. Each take goes to <b>My Drive › Voice Studio › {"<episode>"} › vo</b> as soon as it's saved.
                </span>
                <button onClick={props.onGoogleSignOut}>Sign out</button>
              </div>
            ) : (
              <div className="row">
                <button className="primary" onClick={props.onGoogleSignIn}>Sign in with Google</button>
                <span className="muted small">Takes go to a Voice Studio folder in your Drive as you record. The app can only see files it made there.</span>
              </div>
            )}
            {props.syncStatus.phase !== "off" && <div className="small">{props.syncStatus.message}</div>}
          </>
        )}
        <details open={!props.googleAvailable}>
          <summary className="small muted">{props.googleAvailable ? "Use a GitHub repo instead" : "Send to a GitHub repo"}</summary>
          <ol className="small steps">
            <li>
              Make a <b>private</b> repo, e.g. <code>voice-takes</code>: <a href="https://github.com/new?name=voice-takes&visibility=private" target="_blank" rel="noreferrer">new repo</a>.
            </li>
            <li>
              Make a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">fine-grained token</a>: only that repo,
              {" "}<b>Contents: Read and write</b>, nothing else.
            </li>
            <li>Paste both here and press Test. Used only while Google isn't signed in.</li>
          </ol>
          <label>
            Repo
            <input value={s.githubRepo} onChange={e => set("githubRepo", e.target.value.trim())} placeholder="you/voice-takes" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </label>
          <label>
            Token <span className="muted small">— kept in this browser only</span>
            <input type="password" value={s.githubToken} onChange={e => set("githubToken", e.target.value.trim())} placeholder="github_pat_…" autoComplete="off" />
          </label>
          <div className="row">
            <button
              disabled={!s.githubRepo || !s.githubToken}
              onClick={async () => {
                setSyncTest("Testing…")
                try {
                  setSyncTest(await props.onTestGitHub({ repo: s.githubRepo, token: s.githubToken }))
                } catch (e) {
                  setSyncTest(String((e as Error).message))
                }
              }}
            >
              Test
            </button>
            <span className="small">{syncTest}</span>
          </div>
        </details>

        <h3>Following your voice</h3>
        <label>
          Speech engine
          <select value={s.engine} onChange={e => set("engine", e.target.value as S["engine"])}>
            <option value="local">On this device (Moonshine; ~60–150 MB once, works offline)</option>
            <option value="browser">Browser's own (sends audio to Apple/Google; opens its own mic)</option>
            <option value="off">Off (takes cut by silence only)</option>
          </select>
        </label>
        <div className="muted small">Live model: {props.modelStatus.live}</div>
        <label className="check">
          <input type="checkbox" checked={s.wordTimes} onChange={e => set("wordTimes", e.target.checked)} />
          Word times after each take (Whisper base on this device, ~80 MB once) — status: {props.modelStatus.words}
        </label>
        <label className="check">
          <input type="checkbox" checked={s.autoAdvance} onChange={e => set("autoAdvance", e.target.checked)} />
          Move to the next line when a take ends
        </label>
        <label>
          Silence that ends a take: {s.silenceSec.toFixed(1)} s
          <input type="range" min={0.5} max={2.5} step={0.1} value={s.silenceSec} onChange={e => set("silenceSec", +e.target.value)} />
        </label>

        <h3>Sounds and display</h3>
        <div className="muted small">Sound tags (YAMNet): {props.tagStatus}</div>
        <label>
          Sound tag sensitivity: {Math.round(s.soundThreshold * 100)}% (lower = more tags)
          <input type="range" min={0.1} max={0.6} step={0.05} value={s.soundThreshold} onChange={e => set("soundThreshold", +e.target.value)} />
        </label>
        <label>
          Text size: {s.fontSize}px
          <input type="range" min={20} max={64} step={2} value={s.fontSize} onChange={e => set("fontSize", +e.target.value)} />
        </label>

        <h3>Input</h3>
        <div className="small">{props.inputInfo || "Mic not started yet."}</div>
        <div className="small">{props.persisted ? "Storage: kept (the browser won't clear takes on its own)." : "Storage: not guaranteed. On iPhone, add the app to the Home Screen so Safari keeps your takes."}</div>
        <label className="file">
          Test with an audio file (runs through the same pipeline)… <input type="file" accept="audio/*" onChange={e => e.target.files?.[0] && props.onTestFile(e.target.files[0])} />
        </label>

        <h3>Script</h3>
        <div className="row">
          <button onClick={props.onNewScript}>New script…</button>
          <button className="danger" onClick={() => confirm("Delete this script, all its versions and all its takes from this device? This can't be undone.") && props.onDeleteProject()}>
            Delete this script and its takes
          </button>
        </div>
        <Checklist />
      </div>
    </div>
  )
}

export function Checklist() {
  return (
    <div className="checklist">
      <h3>Before you record</h3>
      <ul>
        <li>
          <b>DJI Mic Mini:</b> plug the receiver into USB-C and pick it in the input list. Turn the Mic Mini's own <b>noise cancellation off</b>.
        </li>
        <li>
          <b>Mic Mode: Standard</b>, not Voice Isolation. Mac: Control Center → Mic Mode while the mic is on. iPhone: Control Center → Mic Mode.
          Voice Isolation removes breaths and sighs.
        </li>
        <li>No mic? The iPhone or Mac's built-in mic works too; keep the same distance (~15 cm) the whole time.</li>
        <li>Leave about one second of silence between lines: that's how takes are cut. Fluff a line? Pause, say it again; it becomes a new take.</li>
        <li>Things the mic can't hear (a sneer, a smirk): write them as <code>[sneer]</code> in the line.</li>
      </ul>
    </div>
  )
}
