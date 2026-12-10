import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { lineTokens } from "../lib/script"
import type { ScriptLine, Take } from "../lib/types"
import { chosenTake } from "../lib/export"
import { Icon } from "./Icon"

type LineTakeInfo = { count: number; chosen: Take | undefined }

export const Prompter = memo(function Prompter(props: {
  lines: ScriptLine[]
  takes: Take[]
  current: number
  tokenIndex: number
  ghostTokenIndex: number
  restartSeq: number
  recording: boolean
  fontSize: number
  showNotes: boolean
  onSelect: (i: number) => void
  onEdit: (i: number) => void
}) {
  const refs = useRef<(HTMLDivElement | null)[]>([])
  const box = useRef<HTMLDivElement | null>(null)
  // Spacers sized so the first and last lines can reach the middle and no further: the script
  // never scrolls up and out of view, leaving an empty screen under the last line.
  const [pad, setPad] = useState({ top: 0, bottom: 0 })
  const [ghost, setGhost] = useState<{ lineId: string; upto: number } | null>(null)
  const curLineId = props.lines[props.current]?.id ?? null

  useEffect(() => {
    if (!props.restartSeq || props.ghostTokenIndex < 0 || !curLineId || !props.recording) {
      setGhost(null)
      return
    }
    setGhost({ lineId: curLineId, upto: props.ghostTokenIndex })
    const timer = setTimeout(() => setGhost(null), 1500)
    return () => clearTimeout(timer)
  }, [props.restartSeq, props.ghostTokenIndex, curLineId, props.recording])

  const setRef = useCallback((i: number, el: HTMLDivElement | null) => {
    refs.current[i] = el
  }, [])

  const takesByLine = useMemo(() => {
    const grouped = new Map<string, Take[]>()
    for (const t of props.takes) {
      let arr = grouped.get(t.lineId)
      if (!arr) {
        arr = []
        grouped.set(t.lineId, arr)
      }
      arr.push(t)
    }
    const map = new Map<string, LineTakeInfo>()
    for (const [lineId, list] of grouped) {
      map.set(lineId, { count: list.length, chosen: chosenTake(list, lineId) })
    }
    return map
  }, [props.takes])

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

  const scrollToLine = useCallback((index: number) => {
    const container = box.current
    const el = refs.current[index]
    if (!container || !el) return
    const cRect = container.getBoundingClientRect()
    const eRect = el.getBoundingClientRect()
    const top = container.scrollTop + (eRect.top - cRect.top) - (container.clientHeight - el.offsetHeight) / 2
    container.scrollTo({ top: Math.max(0, top), behavior: "smooth" })
  }, [])

  useEffect(() => {
    scrollToLine(props.current)
  }, [props.current, scrollToLine])

  const handleSelect = useCallback(
    (i: number) => {
      props.onSelect(i)
      if (!props.recording) scrollToLine(i)
    },
    [props.onSelect, props.recording, scrollToLine],
  )

  return (
    <div className="prompter" ref={box} style={{ fontSize: props.fontSize }}>
      <div className="spacer" style={{ height: pad.top }} />
      {props.lines.map((line, i) => {
        const info = takesByLine.get(line.id)
        const isCur = i === props.current
        const role = isCur ? "current" : i < props.current ? "past" : "future"
        return (
          <PrompterLine
            key={line.id}
            line={line}
            index={i}
            role={role}
            tokenIndex={isCur ? props.tokenIndex : -1}
            ghostTokenIndex={isCur && ghost?.lineId === line.id ? ghost.upto : -1}
            recording={isCur && props.recording}
            takeCount={info?.count ?? 0}
            chosen={info?.chosen}
            showNotes={props.showNotes}
            onSelect={handleSelect}
            onEdit={props.onEdit}
            setRef={setRef}
          />
        )
      })}
      <div className="spacer" style={{ height: pad.bottom }} />
    </div>
  )
})

const PrompterLine = memo(function PrompterLine(props: {
  line: ScriptLine
  index: number
  role: "current" | "past" | "future"
  tokenIndex: number
  ghostTokenIndex: number
  recording: boolean
  takeCount: number
  chosen: Take | undefined
  showNotes: boolean
  onSelect: (i: number) => void
  onEdit: (i: number) => void
  setRef: (i: number, el: HTMLDivElement | null) => void
}) {
  const { line, index, role, tokenIndex, ghostTokenIndex, recording, takeCount, chosen, showNotes, onSelect, onEdit, setRef } = props
  const stale = chosen && chosen.lineText !== line.text
  const displayCount = recording && takeCount > 0 ? takeCount + 1 : takeCount
  const badgeTone = stale ? "warn" : recording && takeCount > 0 ? "dim" : chosen?.incomplete ? "dim" : "ok"
  const cls = ["line", role].join(" ")
  return (
    <div
      className={cls}
      ref={el => setRef(index, el)}
      onClick={() => onSelect(index)}
    >
      <div className="gutter">
        <span className="num">{index + 1}</span>
        {displayCount > 0 && (
          <span className={"badge " + badgeTone} title={stale ? "Text changed since this take" : ""}>
            <Icon name={stale ? "refresh" : chosen?.kept ? "star" : "check"} size={11} fill={!stale && !!chosen?.kept} />
            {displayCount}
          </span>
        )}
      </div>
      <div className="text">
        <Tokens text={line.text} upto={tokenIndex} ghostUpto={ghostTokenIndex} />
        {showNotes && line.note && <div className="note">{line.note}</div>}
      </div>
      <button
        type="button"
        className="icon-btn line-edit"
        onClick={e => {
          e.stopPropagation()
          onEdit(index)
        }}
        title="Takes & edit line"
        aria-label={`Takes and edit line ${index + 1}`}
      >
        <Icon name="edit" size={16} />
      </button>
    </div>
  )
})

const Tokens = memo(function Tokens({ text, upto, ghostUpto }: { text: string; upto: number; ghostUpto: number }) {
  const tokens = useMemo(() => lineTokens(text), [text])
  return (
    <>
      {tokens.map((t, i) => {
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
        const cls = i <= upto ? "tok read" : i <= ghostUpto ? "tok ghost" : "tok"
        return (
          <span key={i} className={cls}>
            {t.value}
          </span>
        )
      })}
    </>
  )
})
