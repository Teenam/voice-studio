import { useState } from "react"
import { Icon } from "./Icon"
import { Picker } from "./Picker"
import { Producer } from "../lib/producer"
import { startSignIn } from "../lib/openrouter-auth"
import type { Settings as S } from "../lib/types"
import type { ModelStatus } from "../lib/stt"
import type { SyncStatus } from "../lib/sync"

export function Settings(props: {
  settings: S
  onChange: (s: S) => void
  onClose: () => void
  isMobile: boolean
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
  const [tab, setTab] = useState<SettingsTab>("recording")
  const engines: S["engine"][] = props.isMobile ? ["local", "off"] : ["local", "browser", "off"]
  const engineHint = s.engine === "local" && props.isMobile ? "Moonshine tiny, about 30 MB once. Works offline." : ENGINE_HINT[s.engine]
  return (
    <div className="modal" onClick={props.onClose}>
      <div className="sheet settings" onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>Settings</h2>
          <button className="icon-btn close" onClick={props.onClose} title="Close" aria-label="Close settings">
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="seg" role="tablist">
          {TABS.map(([id, name]) => (
            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
              {name}
            </button>
          ))}
        </div>

        {tab === "recording" && (
          <>
            <div className="group-title">Following your voice</div>
            <div className="group">
              <div>
                <div className="setting-row">
                  <span>Speech engine</span>
                  <Picker title="Speech engine" label={ENGINE_NAME[s.engine]} value={s.engine} onChange={v => set("engine", v as S["engine"])}>
                    {engines.map(k => (
                      <option key={k} value={k}>
                        {ENGINE_NAME[k]}
                      </option>
                    ))}
                  </Picker>
                </div>
                <span className="hint">
                  {engineHint}
                  {s.engine === "local" && ` Live model: ${props.modelStatus.live}.`}
                </span>
              </div>
              <Toggle checked={s.wordTimes} onChange={v => set("wordTimes", v)} label="Word times after each take" hint={`Whisper base on this device, about 80 MB once. Status: ${props.modelStatus.words}.`} />
            </div>

            <div className="group-title">Takes</div>
            <div className="group">
              <Toggle checked={s.autoAdvance} onChange={v => set("autoAdvance", v)} label="Move to the next line when a take ends" />
              <label>
                <span className="field-head">
                  Silence that ends a take <span className="value">{s.silenceSec.toFixed(1)} s</span>
                </span>
                <input type="range" min={0.5} max={2.5} step={0.1} value={s.silenceSec} onChange={e => set("silenceSec", +e.target.value)} />
              </label>
            </div>

            <div className="group-title">Sound tags</div>
            <div className="group">
              <label>
                <span className="field-head">
                  Sensitivity <span className="value">{Math.round(s.soundThreshold * 100)}%</span>
                </span>
                <input type="range" min={0.1} max={0.6} step={0.05} value={s.soundThreshold} onChange={e => set("soundThreshold", +e.target.value)} />
                <span className="hint">Lower finds more sighs, laughs and breaths. YAMNet: {props.tagStatus}.</span>
              </label>
            </div>

            <div className="group-title">Display</div>
            <div className="group">
              <label>
                <span className="field-head">
                  Text size <span className="value">{s.fontSize} px</span>
                </span>
                <input type="range" min={20} max={64} step={2} value={s.fontSize} onChange={e => set("fontSize", +e.target.value)} />
              </label>
            </div>
          </>
        )}

        {tab === "producer" && (
          <>
            <div className="group-title">OpenRouter account</div>
            <div className="group">
              {s.openrouterKey ? (
                <div className="row">
                  <span className="small grow">Key in this browser ends …{s.openrouterKey.slice(-4)}</span>
                  <button onClick={() => confirm("Remove the key from this browser? It stays on your OpenRouter account until you delete it there.") && set("openrouterKey", "")}>
                    Remove
                  </button>
                  <a className="small" href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">
                    Manage keys
                  </a>
                </div>
              ) : (
                <div>
                  <button className="primary" onClick={() => startSignIn(5)}>
                    Sign in with OpenRouter
                  </button>
                  <span className="hint">Makes a key for this browser only, capped at $5. You can change the cap on the next page.</span>
                </div>
              )}
              <details>
                <summary className="small muted">Paste a key instead</summary>
                <label>
                  API key
                  <input type="password" value={s.openrouterKey} onChange={e => set("openrouterKey", e.target.value.trim())} placeholder="sk-or-…" autoComplete="off" />
                  <span className="hint">Kept in this browser only, never in the repo.</span>
                </label>
              </details>
            </div>

            <div className="group-title">Model</div>
            <div className="group">
              <label>
                Model id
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
            </div>

            <div className="group-title">Channel brief</div>
            <div className="group">
              <label>
                <textarea rows={6} value={s.producerBrief} onChange={e => set("producerBrief", e.target.value)} placeholder="Paste your style guide" />
                <span className="hint">The producer reads this every time it rewrites a line.</span>
              </label>
            </div>
          </>
        )}

        {tab === "sync" && (
          <>
            {props.googleAvailable && (
              <>
                <div className="group-title">Send takes to Google Drive</div>
                <div className="group">
                  {s.googleConnected ? (
                    <div className="row">
                      <span className="small grow">
                        Signed in with Google. Each take goes to <b>My Drive › Voice Studio › {"<episode>"} › vo</b> as soon as it's saved.
                      </span>
                      <button onClick={props.onGoogleSignOut}>Sign out</button>
                    </div>
                  ) : (
                    <div>
                      <button className="primary" onClick={props.onGoogleSignIn}>
                        Sign in with Google
                      </button>
                      <span className="hint">Takes go to a Voice Studio folder in your Drive as you record. The app can only see files it made there.</span>
                    </div>
                  )}
                  {props.syncStatus.phase !== "off" && props.syncStatus.message && <div className="small">{props.syncStatus.message}</div>}
                </div>
              </>
            )}
            <div className="group-title">{props.googleAvailable ? "Or a GitHub repo" : "Send takes to GitHub"}</div>
            <div className="group">
              <details open={!props.googleAvailable}>
                <summary className="small muted">{props.googleAvailable ? "Use a GitHub repo instead" : "How it works"}</summary>
                <div className="small muted" style={{ lineHeight: 1.5 }}>
                  Each take uploads to a private repo as soon as it's saved, and <code>timeline.json</code> stays current there. On the Mac, Claude reads{" "}
                  <code>&lt;episode&gt;/vo/</code> from that repo: no Export, no download, no drag. Takes recorded while offline wait and upload later.
                </div>
                <ol className="small steps">
                  <li>
                    Make a <b>private</b> repo, e.g. <code>voice-takes</code>:{" "}
                    <a href="https://github.com/new?name=voice-takes&visibility=private" target="_blank" rel="noreferrer">
                      new repo
                    </a>
                    .
                  </li>
                  <li>
                    Make a{" "}
                    <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">
                      fine-grained token
                    </a>
                    : only that repo, <b>Contents: Read and write</b>, nothing else.
                  </li>
                  <li>Paste both below and press Test.{props.googleAvailable ? " Used only while Google isn't signed in." : ""}</li>
                </ol>
              </details>
              <label>
                Repo
                <input value={s.githubRepo} onChange={e => set("githubRepo", e.target.value.trim())} placeholder="you/voice-takes" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
              </label>
              <label>
                Token
                <input type="password" value={s.githubToken} onChange={e => set("githubToken", e.target.value.trim())} placeholder="github_pat_…" autoComplete="off" />
                <span className="hint">Kept in this browser only, never in the repo.</span>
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
                <span className="small">{syncTest || (!props.googleAvailable && props.syncStatus.phase !== "off" ? props.syncStatus.message : "")}</span>
              </div>
            </div>
          </>
        )}

        {tab === "mic" && (
          <>
            <div className="group-title">Input</div>
            <div className="group">
              <div className="small">{props.inputInfo || "Mic not started yet."}</div>
              <div className="small">
                {props.persisted ? "Storage: kept. The browser won't clear takes on its own." : "Storage: not guaranteed. On iPhone, add the app to the Home Screen so Safari keeps your takes."}
              </div>
              <div>
                <label className="file">
                  Test with an audio file… <input type="file" accept="audio/*" onChange={e => e.target.files?.[0] && props.onTestFile(e.target.files[0])} />
                </label>
                <span className="hint">Runs the file through the same pipeline as the mic.</span>
              </div>
            </div>
            <div className="group-title">Before you record</div>
            <div className="group">
              <Checklist />
            </div>
          </>
        )}

        {tab === "script" && (
          <>
            <div className="group-title">This script</div>
            <div className="group">
              <div>
                <button onClick={props.onNewScript}>New script…</button>
                <span className="hint">Paste or open another script. This one and its takes stay.</span>
              </div>
            </div>
            <div className="group-title">Delete</div>
            <div className="group danger-zone">
              <div>
                <button className="danger" onClick={() => confirm("Delete this script, all its versions and all its takes from this device? This can't be undone.") && props.onDeleteProject()}>
                  Delete this script and its takes
                </button>
                <span className="hint">Removes every version and take from this device. Takes already sent to Drive or GitHub stay there.</span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

type SettingsTab = "recording" | "producer" | "sync" | "mic" | "script"
const TABS: [SettingsTab, string][] = [
  ["recording", "Recording"],
  ["producer", "Producer"],
  ["sync", "Sync"],
  ["mic", "Mic"],
  ["script", "Script"],
]
const ENGINE_NAME: Record<S["engine"], string> = { local: "On this device", browser: "Browser's own", off: "Off" }
const ENGINE_HINT: Record<S["engine"], string> = {
  local: "Moonshine, about 60–150 MB once. Works offline.",
  browser: "Sends audio to Apple or Google, and opens its own mic.",
  off: "Takes are cut by silence only.",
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

/** An on/off setting: label on the left, an iOS-style switch on the right. */
function Toggle(props: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="toggle">
      <span className="toggle-text">
        {props.label}
        {props.hint && <span className="hint">{props.hint}</span>}
      </span>
      <input type="checkbox" role="switch" checked={props.checked} onChange={e => props.onChange(e.target.checked)} />
    </label>
  )
}
