#!/usr/bin/env python3
"""Exact word times for an exported vo/ folder, with whisper.cpp on the Mac.

The app already stores word times from Whisper base in the browser. This re-times every
take with a bigger whisper.cpp model and rewrites timeline.json in place
(wordSource -> "whisper-cpp"). The original is kept as timeline.browser.json.

Needs: whisper-cli (brew install whisper-cpp), ffmpeg, and a ggml model file.
Usage:  python3 scripts/align.py <episode>/vo  [--model ~/models/ggml-large-v3-turbo.bin]
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SOUND_WORDS = set(
    """boom bang bam pow wham whack thud thump crash smash splash splat whoosh swoosh zip zap zoom
    buzz ding dong click clack tick tock pop snap crack crunch beep honk vroom ugh argh gah grr hmm
    hmmm huh hm uh um umm er erm ah ahh aah oh ohh ooh oof ow ouch wow whoa woah yay yikes eek eww ew
    yuck phew pfft psst shh tsk meh duh oops whoops haha hahaha heh hehe aha ha""".split()
)


def norm(w: str) -> str:
    return "".join(c for c in w.lower() if c.isalpha())


def words_for(wav: Path, model: Path, cli: str) -> list[dict]:
    with tempfile.TemporaryDirectory() as tmp:
        wav16 = Path(tmp) / "in.wav"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(wav), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav16)], check=True)
        out = Path(tmp) / "out"
        # One token per segment with word splitting gives per-word start/end.
        subprocess.run([cli, "-m", str(model), "-f", str(wav16), "-l", "en", "-ml", "1", "-sow", "-oj", "-of", str(out), "-np"], check=True, stdout=subprocess.DEVNULL)
        data = json.loads((out.with_suffix(".json")).read_text())
    words = []
    for seg in data.get("transcription", []):
        text = seg.get("text", "").strip()
        if not text:
            continue
        off = seg.get("offsets", {})
        words.append({"w": text, "start": round(off.get("from", 0) / 1000, 3), "end": round(off.get("to", 0) / 1000, 3)})
    return words


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("vo", type=Path)
    ap.add_argument("--model", type=Path, default=Path(os.environ.get("WHISPER_MODEL", "~/models/ggml-large-v3-turbo.bin")).expanduser())
    a = ap.parse_args()
    cli = shutil.which("whisper-cli") or shutil.which("whisper-cpp")
    if not cli:
        sys.exit("whisper-cli not found. Install with: brew install whisper-cpp")
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg not found. Install with: brew install ffmpeg")
    if not a.model.exists():
        sys.exit(f"Model not found: {a.model}. Download a ggml model (e.g. ggml-large-v3-turbo.bin) or pass --model.")
    tl_path = a.vo / "timeline.json"
    tl = json.loads(tl_path.read_text())
    backup = a.vo / "timeline.browser.json"
    if not backup.exists():
        backup.write_text(json.dumps(tl, indent=2))
    for take in tl["takes"]:
        wav = a.vo / take["file"]
        print(f"line {take['lineIndex'] + 1}: {wav.name}", flush=True)
        w = words_for(wav, a.model, cli)
        take["words"] = w
        take["wordSource"] = "whisper-cpp"
        take["transcript"] = " ".join(x["w"] for x in w)
        take["soundWords"] = [x for x in w if norm(x["w"]) in SOUND_WORDS]
    tl_path.write_text(json.dumps(tl, indent=2))
    print(f"Updated {tl_path}")


if __name__ == "__main__":
    main()
