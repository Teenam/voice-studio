import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { lineTokens } from "../lib/script"
import type { ScriptLine, Take } from "../lib/types"
import { chosenTake } from "../lib/export"
import { Icon } from "./Icon"

export function Prompter(props: {
  lines: ScriptLine[]
  takes: Take[]
  current: number
  tokenIndex: number
  recording: boolean
  fontSize: number
  showNotes: boolean
  selectedId: string | null
  onSelect: (i: number) => void
}) {
  const refs = useRef<(HTMLDivElement | null)[]>([])
  const box = useRef<HTMLDivElement | null>(null)
  // Spacers sized so the first and last lines can reach the middle and no further: the script
  // never scrolls up and out of view, leaving an empty screen under the last line.
  const [pad, setPad] = useState({ top: 0, bottom: 0 })
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => {
      const h = el.clientHeight
      const first = refs.current[0]?.offsetHeight ?? 0
      const last = refs.current[props.lines.length - 1]?.offsetHeight ?? 0
      const top = Math.max(0, Math.round(h / 2 - first / 2))
      const bottom = Math.max(0, Math.round(h / 2 - last / 2))
      setPad(p => (p.top === top && p.bottom === bottom ? p : { top, bottom }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [props.lines, props.fontSize, props.showNotes])
  useEffect(() => {
    refs.current[props.current]?.scrollIntoView({ block: "center", behavior: "smooth" })
  }, [props.current])

  return (
    <div className="prompter" ref={box} style={{ fontSize: props.fontSize }}>
      <div className="spacer" style={{ height: pad.top }} />
      {props.lines.map((line, i) => {
        const mine = props.takes.filter(t => t.lineId === line.id)
        const chosen = chosenTake(props.takes, line.id)
        const stale = chosen && chosen.lineText !== line.text
        const isCur = i === props.current
        const cls = ["line", isCur ? "current" : i < props.current ? "past" : "future", props.selectedId === line.id ? "selected" : ""].join(" ")
        return (
          <div key={line.id} className={cls} ref={el => { refs.current[i] = el }} onClick={() => props.onSelect(i)}>
            <div className="gutter">
              <span className="num">{i + 1}</span>
              {mine.length > 0 && (
                <span className={"badge " + (stale ? "warn" : chosen?.incomplete ? "dim" : "ok")} title={stale ? "Text changed since this take" : ""}>
                  <Icon name={stale ? "refresh" : chosen?.kept ? "star" : "check"} size={11} fill={!stale && !!chosen?.kept} />
                  {mine.length}
                </span>
              )}
            </div>
            <div className="text">
              {isCur ? <Tokens text={line.text} upto={props.tokenIndex} /> : <Tokens text={line.text} upto={-1} />}
              {props.showNotes && line.note && <div className="note">{line.note}</div>}
            </div>
          </div>
        )
      })}
      <div className="spacer" style={{ height: pad.bottom }} />
    </div>
  )
}

function Tokens({ text, upto }: { text: string; upto: number }) {
  return (
    <>
      {lineTokens(text).map((t, i) => {
        if (t.type === "DELIMITER" && t.value.includes("["))
          return (
            <span key={i}>
              {t.value.split(/(\[[^\]]*\])/).map((part, j) =>
                part.startsWith("[") ? (
                  <span key={j} className="tag">
                    {part.slice(1, -1)}
                  </span>
                ) : (
                  part
                ),
              )}
            </span>
          )
        return (
          <span key={i} className={i <= upto ? "read" : undefined}>
            {t.value}
          </span>
        )
      })}
    </>
  )
}
