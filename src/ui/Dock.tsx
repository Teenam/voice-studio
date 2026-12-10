import { memo, useEffect, useState } from "react"
import type { LiveState, Recorder } from "../lib/recorder"
import type { ModelStatus } from "../lib/stt"
import type { Settings } from "../lib/types"
import { Icon } from "./Icon"
import { findSoundWordsInText } from "../lib/sound-words"

const PHASE_TEXT: Record<string, string> = {
  idle: "Paused",
  armed: "Listening — start reading",
  recording: "Recording",
  finishing: "Saving take…",
}

const idleLive: LiveState = {
  phase: "idle",
  db: -90,
  floor: -60,
  pitchHz: null,
  energy: 0,
  lively: 0,
  wpm: null,
  elapsed: 0,
  liveText: "",
  tokenIndex: -1,
  progress: 0,
  tags: [],
}

export const Dock = memo(function Dock(props: {
  rec: Recorder
  micOn: boolean
  message: string
  engine: Settings["engine"]
  modelStatus: ModelStatus
  onRetryModel: () => void
  onMic: () => void
  onTap: () => void
  onDiscard: () => void
}) {
  const { rec, micOn } = props
  const [live, setLive] = useState<LiveState>(idleLive)
  useEffect(() => rec.subscribeState(setLive), [rec])
  useEffect(() => {
    if (!micOn) setLive(idleLive)
  }, [micOn])

  const level = Math.max(0, Math.min(1, (live.db + 70) / 70))
  const thr = Math.max(0, Math.min(1, (Math.max(live.floor + 12, -52) + 70) / 70))
  const sw = findSoundWordsInText(live.liveText)
  const tags = dedupe(live.tags)
  const modelLine = props.engine === "local" ? formatModelStatus(props.modelStatus.live) : null
  return (
    <div className="dock">
      <button className={"mic " + (props.micOn ? "on" : "")} onClick={props.onMic} title="Mic on/off (M)" aria-label={props.micOn ? "Turn mic off" : "Turn mic on"}>
        <Icon name={props.micOn ? "stop" : "mic"} size={22} fill={props.micOn} />
      </button>
      <div className="dock-main">
        <div className="phase">
          <span className={"dot " + live.phase} />
          {props.micOn ? PHASE_TEXT[live.phase] : "Mic off"}
          {live.phase === "recording" && <span className="muted">{live.elapsed.toFixed(1)} s</span>}
          <span className="grow" />
          <span className="stat">
            <b>{live.pitchHz ? Math.round(live.pitchHz) : "–"}</b> Hz
          </span>
          <span className="stat">
            <b>{live.wpm ?? "–"}</b> wpm
          </span>
        </div>
        {modelLine && (
          <div className="dock-model" title={props.modelStatus.live}>
            <span className="dock-model-text">{modelLine.text}</span>
            {modelLine.pct !== null && (
              <div
                className="dock-model-bar"
                role="progressbar"
                aria-label="Voice model download"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={modelLine.pct}
              >
                <div className="dock-model-fill" style={{ width: `${modelLine.pct}%` }} />
              </div>
            )}
            {modelLine.failed && (
              <>
                <span className="dock-model-sep" aria-hidden="true">·</span>
                <button className="link" onClick={props.onRetryModel}>
                  Retry
                </button>
              </>
            )}
          </div>
        )}
        {props.message && (
          <div className="dock-msg" title={props.message}>
            {props.message}
          </div>
        )}
        <div className="level" title="Input level; the tick is the speech threshold">
          <div className={"fill" + (level > 0.93 ? " clip" : "")} style={{ width: `${level * 100}%` }} />
          <div className="tick" style={{ left: `${thr * 100}%` }} />
        </div>
        <div className="meters">
          <Meter label="calm" label2="heated" v={live.energy} />
          <Meter label="flat" label2="lively" v={live.lively} />
        </div>
        {props.micOn && (
          <div className="chips">
            {tags.map(t => (
              <span key={t.tag} className="chip pop">
                {t.tag}
              </span>
            ))}
            {sw.map((w, i) => (
              <span key={w + i} className="chip word">
                “{w}”
              </span>
            ))}
            {live.liveText && (
              <span className="heard" title={live.liveText}>
                {tail(live.liveText, 160)}
              </span>
            )}
          </div>
        )}
      </div>
      <div className="dock-buttons">
        <button className="quiet" onClick={props.onTap} disabled={!props.micOn} title="Space: start now / end take now">
          {live.phase === "recording" ? "End take" : "Start take"}
        </button>
        <button className="quiet" onClick={props.onDiscard} disabled={live.phase !== "recording"} title="Backspace: throw this take away">
          Redo
        </button>
      </div>
    </div>
  )
})

function Meter({ label, label2, v }: { label: string; label2: string; v: number }) {
  return (
    <div className="meter">
      <span>{label}</span>
      <div className="bar">
        <div className="knob" style={{ left: `${v * 100}%` }} />
      </div>
      <span>{label2}</span>
    </div>
  )
}

function dedupe(tags: LiveState["tags"]) {
  const m = new Map<string, { tag: string; score: number }>()
  for (const t of tags) if (!m.has(t.tag) || m.get(t.tag)!.score < t.score) m.set(t.tag, t)
  return [...m.values()]
}

export function formatModelStatus(status: string): { text: string; pct: number | null; failed: boolean } | null {
  if (!status || status === "not loaded" || status.startsWith("ready")) return null
  if (status.startsWith("error")) return { text: "Voice model failed", pct: null, failed: true }
  const m = status.match(/(\d+)%/)
  const pct = m ? Math.min(100, Math.max(0, Number(m[1]))) : null
  return { text: pct !== null ? `Loading voice model ${pct}%` : "Loading voice model…", pct, failed: false }
}

/** While reading, the newest words matter most, so long heard text keeps its end. */
function tail(text: string, max: number) {
  if (text.length <= max) return text
  const cut = text.slice(-max)
  return "…" + cut.slice(cut.indexOf(" ") + 1)
}
