import type { LiveState } from "../lib/recorder"
import { TAG_EMOJI } from "../lib/sound-tagger"
import { findSoundWordsInText } from "../lib/sound-words"

const PHASE_TEXT: Record<string, string> = {
  idle: "Paused",
  armed: "Listening — start reading",
  recording: "Recording",
  finishing: "Saving take…",
}

export function Dock(props: {
  live: LiveState
  micOn: boolean
  message: string
  onMic: () => void
  onTap: () => void
  onDiscard: () => void
}) {
  const { live } = props
  const level = Math.max(0, Math.min(1, (live.db + 70) / 70))
  const thr = Math.max(0, Math.min(1, (Math.max(live.floor + 12, -52) + 70) / 70))
  const sw = findSoundWordsInText(live.liveText)
  const tags = dedupe(live.tags)
  return (
    <div className="dock">
      <button className={"mic " + (props.micOn ? "on" : "")} onClick={props.onMic} title="Mic on/off (M)">
        {props.micOn ? "■" : "●"}
      </button>
      <div className="dock-main">
        <div className="phase">
          <span className={"dot " + live.phase} />
          {props.micOn ? PHASE_TEXT[live.phase] : "Mic off"}
          {live.phase === "recording" && <span className="muted"> · {live.elapsed.toFixed(1)} s</span>}
          {props.message && <span className="msg"> · {props.message}</span>}
        </div>
        <div className="level" title="Input level; the tick is the speech threshold">
          <div className="fill" style={{ width: `${level * 100}%` }} />
          <div className="tick" style={{ left: `${thr * 100}%` }} />
        </div>
        <div className="meters">
          <Meter label="calm" label2="heated" v={live.energy} />
          <Meter label="flat" label2="lively" v={live.lively} />
          <div className="stat">
            <b>{live.pitchHz ? Math.round(live.pitchHz) : "–"}</b> Hz
          </div>
          <div className="stat">
            <b>{live.wpm ?? "–"}</b> wpm
          </div>
        </div>
        <div className="chips">
          {tags.map(t => (
            <span key={t.tag} className="chip pop">
              {TAG_EMOJI[t.tag] ?? "•"} {t.tag}
            </span>
          ))}
          {sw.map((w, i) => (
            <span key={w + i} className="chip word">
              “{w}”
            </span>
          ))}
          {live.liveText && <span className="heard">{live.liveText}</span>}
        </div>
      </div>
      <div className="dock-buttons">
        <button onClick={props.onTap} disabled={!props.micOn} title="Space: start now / end take now">
          {live.phase === "recording" ? "End take" : "Start take"} <kbd>Space</kbd>
        </button>
        <button onClick={props.onDiscard} disabled={live.phase !== "recording"} title="Backspace: throw this take away">
          Redo <kbd>⌫</kbd>
        </button>
      </div>
    </div>
  )
}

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
