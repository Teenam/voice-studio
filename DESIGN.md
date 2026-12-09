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
| Chips, switches | 999 px (the only pills) |

Shadows only on things that float above the page (sheet, toast, mobile panel).

## Buttons

- **One filled button per view**: Export in the top bar, Create on import, Use it / Apply in
  the producer. Filled = light (`--text`) on dark text, not the recording red.
- Everything else is a **quiet** button: no border, no fill until hover.
- Icons from `src/ui/Icon.tsx`, one stroke weight (1.75). No emoji or unicode glyphs as icons.

## Layout, and checking it

Every UI change is checked in two screenshots before it ships: **iPhone (393 × 852)** and
**Mac (1280 × 800)**. Most of what went wrong before only showed at phone width.

- **Nothing wraps by accident.** No `flex-wrap` as a catch-all on bars. If a bar can't fit on a
  phone, give it a designed second row (the top bar is a grid: script · status · download ·
  settings / mic · notes · versions … export).
- **Pickers** use `src/ui/Picker.tsx`: text + chevron with a fixed 6 px gap, width set by the
  chosen option. Never a bare `<select>` in a bar: its width comes from the longest option.
- **Equal insets on both ends.** A control's trailing icon (a dropdown chevron, a clear ✕) sits
  as far from the right edge as the text sits from the left. Native `<select>` arrows don't, so
  every select draws its own chevron at `right 10px` to match the 10 px text padding.
- **On/off settings are switches** (label left, switch right). Checkmarks only for picking items
  from a list, such as the producer's suggested fixes. Sliders: thin track, round thumb, no border.
- **Sheets close with an ✕** in the top right, not a Done button.
- **Long text** never cuts off silently. One-line slots get an ellipsis plus a `title`; messages
  wrap to two lines (`-webkit-line-clamp: 2`). Shorten labels and move detail into a hint line.
- **Scroll ends at the content.** The prompter's spacers are measured so the first and last line
  can reach the middle and no further.
- **Anything that shows up uninvited can be closed** (the Home Screen tip), and stays closed.
- **Settings** are tabs of titled groups (`.group-title` + `.group`). A new setting joins a
  group; it does not add a heading to the bottom.

## Motion

State changes only: 120–180 ms ease-out. The recording dot is solid red with the elapsed time
beside it; nothing pulses. The level meter is one colour and turns `--rec` only when clipping.
