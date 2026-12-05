import { uid } from "./storage"
import type { ScriptLine, ScriptVersion } from "./types"
import { tokenize, type TextElement } from "./word-tokenizer"

export const newLineId = () => uid("l")

/**
 * Import a script. Understands the channel's markdown table ("| # | Voice | On screen |"),
 * otherwise one line per non-empty paragraph line. Headings and bullet notes are skipped
 * only in table mode.
 */
export function parseScript(text: string): { title: string; lines: ScriptLine[] } {
  const rows = text.split(/\r?\n/)
  const title = (rows.find(r => r.startsWith("# ")) ?? "").replace(/^#\s+/, "").trim()
  const headerIdx = rows.findIndex(r => r.trim().startsWith("|") && /voice|line|text|say/i.test(r))
  if (headerIdx >= 0) {
    const cells = (r: string) => r.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim())
    const header = cells(rows[headerIdx]).map(h => h.toLowerCase())
    let voice = header.findIndex(h => /voice|say|text|line/.test(h) && h !== "#")
    if (voice < 0) voice = 1
    const note = header.findIndex((h, i) => i !== voice && /screen|visual|build|note/.test(h))
    const lines: ScriptLine[] = []
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i].trim()
      if (!r.startsWith("|")) {
        if (lines.length) break
        continue
      }
      if (/^\|[\s:|-]+\|?$/.test(r)) continue
      const c = cells(r)
      const t = (c[voice] ?? "").trim()
      if (!t) continue
      lines.push({ id: newLineId(), text: t, note: note >= 0 ? stripMd(c[note] ?? "") : undefined })
    }
    if (lines.length) return { title, lines }
  }
  const lines = rows
    .map(r => r.trim())
    .filter(r => r && !r.startsWith("#") && !r.startsWith("|"))
    .map(r => r.replace(/^(\d+[.)]\s+|[-*]\s+)/, ""))
    .map(t => ({ id: newLineId(), text: t }))
  return { title, lines }
}

const stripMd = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`/g, "")

/** [tags] written in the line. */
export const lineTags = (text: string) => [...text.matchAll(/\[([^\]]+)\]/g)].map(m => m[1].trim())

/** What is actually spoken: the line without [tags]. */
export const spokenText = (text: string) => text.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim()

export const lineTokens = (text: string): TextElement[] => tokenize(text)
export const wordCount = (text: string) => lineTokens(text).filter(t => t.type === "TOKEN").length

export function deriveVersion(
  base: ScriptVersion,
  label: string,
  change: (lines: ScriptLine[]) => ScriptLine[],
): ScriptVersion {
  return {
    id: uid("v"),
    projectId: base.projectId,
    parentId: base.id,
    createdAt: Date.now(),
    label,
    lines: change(base.lines.map(l => ({ ...l }))),
  }
}

export function toMarkdown(title: string, lines: ScriptLine[]) {
  const esc = (s: string) => s.replace(/\|/g, "\\|")
  return [
    `# ${title}`,
    "",
    "| # | Voice (what you say) | On screen (what I build) |",
    "|---|---|---|",
    ...lines.map((l, i) => `| ${i + 1} | ${esc(l.text)} | ${esc(l.note ?? "")} |`),
    "",
  ].join("\n")
}
