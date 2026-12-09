# Voice Studio

A voiceover recording studio in the browser, for Mac and iPhone. You read a script from a
teleprompter that follows your voice; each line is saved as its own take (raw WAV, the
browser's noise suppression, echo cancellation and auto-gain off, so breaths and sighs
survive). While you read it shows a loudness/pitch/pace meter and live tags for non-word
sounds (sigh, laugh, gasp, groan, breath, sniff…). A producer chat (any OpenRouter model)
rewrites a line and checks the lines after it. Every edit is a new script version; takes
stay tied to the version they were read from. Export writes one WAV per chosen take,
`full.wav` and `timeline.json` for building visuals.

Live: https://teenam.github.io/voice-studio/

## Privacy

Scripts, takes and your API key live in your browser (IndexedDB) only. Nothing is uploaded
except producer requests to OpenRouter. Speech-to-text and sound tagging run on the device.

## How takes are cut

Leave about a second of silence between lines. A take starts when you speak and ends on
silence. If the speech engine heard less than ~60% of the line, the take is marked "stopped
early" and the line stays put: read it again. Keys: Space start/end a take, Backspace throw
the current take away, ↑/↓ change line, M mic on/off.

## On-device models (downloaded once, cached by the browser)

| Job | Model | Size |
| --- | --- | --- |
| Following your voice | onnx-community/moonshine-base-ONNX (WebGPU, else WASM) | ~60–155 MB |
| Word times after each take | onnx-community/whisper-base.en_timestamped (WASM q8) | ~77 MB |
| Sound tags | YAMNet via MediaPipe Tasks Audio | 4 MB |

## timeline.json (schema `voice-studio/timeline@1`)

Times are seconds from the start of each take's own WAV; `offsetSec` places the take inside
`full.wav` (takes joined with `full.gapSec` of silence). Per take: `lineId` (stable across
versions), `versionId`, `stale` (line text changed since the take), `words[{w,start,end}]`,
`wordSource`, `sounds[{label,start,end,score}]`, `soundWords`, `meter[{t,db,pitchHz}]`,
`meterSummary`. `script.lines[]` carries `text`, `spoken` (without `[tags]`), `tags` and the
`note` (the script's "On screen" column).

## Takes straight to Claude (no Export)

Settings → Send takes to Claude → **Sign in with Google**. Each take then goes to
`My Drive › Voice Studio › <episode> › vo` as soon as it's saved, and `timeline.json` there is
rewritten whenever a take is kept, redone or re-timed. Takes recorded offline send when the phone
is back online. The header shows "on Drive", "sending N" or "N waiting for internet".

    <episode>/vo/takes/<lineId>-take<n>-<takeId>.wav   one per take, never rewritten
    <episode>/vo/timeline.json                        "file" points into takes/

Sign-in uses scope `drive.file`: the app sees only the files it made. Google's tokens last an
hour; the app renews by bouncing through Google when it opens, and shows "Reconnect Google" if one
runs out mid-session (takes stay on the device until then). No server is involved.

Claude reads the folder through the Google Drive connector, or on the Mac through Google Drive for
desktop. `full.wav` isn't sent; on the Mac:

    python3 scripts/full_wav.py "<Drive>/Voice Studio/<episode>/vo"
    python3 scripts/align.py    "<Drive>/Voice Studio/<episode>/vo"   # writes timeline.aligned.json

A GitHub repo with a pasted fine-grained token still works instead (Settings → Use a GitHub repo
instead), for anyone who wants the takes in git.

**One-time setup for whoever deploys the app:** a Google Cloud OAuth client (Web application) with
`https://teenam.github.io` and `http://localhost:5173` as JavaScript origins and
`https://teenam.github.io/voice-studio/` and `http://localhost:5173/voice-studio/` as redirect URIs,
the Drive API enabled, and the client id in `VITE_GOOGLE_CLIENT_ID` (or in `google-auth.ts`).

## Better word times on a Mac

`python3 scripts/align.py <episode>/vo` re-times every take and rewrites `timeline.json`.
It prefers [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (the engine
inside the Handy app) with Handy's Parakeet model, and falls back to whisper.cpp. Build
instructions are at the top of the script.

## Develop

    npm install
    npm run dev
    npm test

Tests (Vitest, `src/**/*.test.ts`) cover the word matcher, digits read as words, take cutting
on synthetic silence-and-voice input, and `timeline.json` against
[`schema/timeline-1.schema.json`](schema/timeline-1.schema.json). The Pages workflow runs them
before building, so a failing test blocks the deploy; pull requests run them too.

Based on [jlecomte/voice-activated-teleprompter](https://github.com/jlecomte/voice-activated-teleprompter)
(MIT); its Levenshtein word matcher (`src/lib/speech-matcher.ts`) does the voice following.
