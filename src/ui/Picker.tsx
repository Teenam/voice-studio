import type { ReactNode } from "react"
import { Icon } from "./Icon"

/**
 * A native <select> drawn as text + chevron. The select itself is invisible and laid over the
 * label, so the phone still opens its own picker, but the gap between the text and the chevron
 * is the same for every picker and the width follows the chosen option, not the longest one.
 * A long label is cut with an ellipsis; the full text is in the tooltip and in the open list.
 */
export function Picker(props: {
  label: string
  value: string
  onChange: (v: string) => void
  title?: string
  className?: string
  children: ReactNode
}) {
  return (
    <label className={"picker " + (props.className ?? "")} title={props.title ? `${props.title}: ${props.label}` : props.label}>
      <span className="picker-label">{props.label}</span>
      <Icon name="chevron" size={14} />
      <select value={props.value} onChange={e => props.onChange(e.target.value)} aria-label={props.title}>
        {props.children}
      </select>
    </label>
  )
}
