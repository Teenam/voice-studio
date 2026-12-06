# Voice Studio design

Read this before changing any UI. The bar is the Claude desktop app: a quiet dark tool where the
script is the only loud thing on screen. The checklist of things that make UI look AI-generated
lives in the vault note *AI-generated UI tells*; this file is how those rules apply here.

## Tokens (`src/styles.css`, `:root`)

| Token | Value | Use |
| --- | --- | --- |
| `--bg` | `#1c1b1a` | Page, prompter |
| `--surface` | `#232221` | Top bar, dock, side panel |
| `--raised` | `#2c2b29` | Cards inside panels, inputs, hover |
| `--line` | `rgba(255,255,255,.07)` | The only divider colour |
| `--text` | `#ecebe8` | Body and the current line |
| `--muted` | `#9b9893` | Secondary text, unread lines |
| `--dim` | `#605e5a` | Read lines, disabled |
| `--rec` | `#e0574f` | **Recording only**: mic on, the recording dot, clipping |
| `--ok` | `#8fbf8a` | A take that is used in export. Nothing else |
| `--warn` | `#d9a95b` | Older text / stopped early. Nothing else |

Warm neutrals, not blue-grays. No gradients anywhere. No glow. No second accent.

## Type

System UI font only (`-apple-system, system-ui`). Hierarchy by size and weight (400 body,
600 current line and headings). Sentence case everywhere, no uppercase or letter-spaced labels.
Numbers use `tabular-nums`.

## Shape

| Element | Radius |
| --- | --- |
| Inputs, small buttons | 6 px |
| Buttons, takes, messages | 8 px |
| Panels, sheets, the current line | 12 px |
| Chips | 999 px (the only pills) |

Shadows only on things that float above the page (sheet, toast, mobile panel).

## Buttons

- **One filled button per view**: Export in the top bar, Create on import, Use it / Apply in
  the producer. Filled = light (`--text`) on dark text, not the recording red.
- Everything else is a **quiet** button: no border, no fill until hover.
- Icons from `src/ui/Icon.tsx`, one stroke weight (1.75). No emoji or unicode glyphs as icons.

## Motion

State changes only: 120–180 ms ease-out. The recording dot is solid red with the elapsed time
beside it; nothing pulses. The level meter is one colour and turns `--rec` only when clipping.
