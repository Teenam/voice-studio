#!/usr/bin/env python3
"""Exact word times for an exported vo/ folder, on the Mac.

The app already stores word times from Whisper base in the browser. This re-times every
take with a stronger engine and rewrites timeline.json in place. The browser's version is
kept as timeline.browser.json.

Engine, first one found:
  1. transcribe.cpp (the engine inside the Handy app) with Handy's Parakeet model, which
     Handy has already downloaded to ~/.cache/huggingface. wordSource -> "parakeet".
     Build once:  git clone https://github.com/handy-computer/transcribe.cpp ~/Developer/transcribe.cpp
                  cd ~/Developer/transcribe.cpp && cmake -B build && cmake --build build --target transcribe-cli
  2. whisper.cpp (brew install whisper-cpp) with a ggml model. wordSource -> "whisper-cpp".

Needs ffmpeg. Usage:  python3 scripts/align.py <episode>/vo  [--model PATH] [--engine parakeet|whisper]
"""
import argparse
import glob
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
HF = Path("~/.cache/huggingface/hub").expanduser()
TRANSCRIBE_CLI = [Path("~/Developer/transcribe.cpp/build/bin/transcribe-cli").expanduser()]


def norm(w: str) -> str:
    return "".join(c for c in w.lower() if c.isalpha())


def to16k(wav: Path, out: Path) -> None:
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(wav), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(out)], check=True)


def find_handy_model() -> Path | None:
    hits = sorted(glob.glob(str(HF / "models--handy-computer--parakeet-*" / "snapshots" / "*" / "*.gguf")))
    return Path(hits[0]) if hits else None


def merge_tokens(rows: list[dict]) -> list[dict]:
    """Token rows → words: a token starting with a space (or the first) opens a new word."""
    words: list[dict] = []
    for r in rows:
        text = r.get("text", "")
        t0, t1 = r.get("t0_ms", 0) / 1000, r.get("t1_ms", 0) / 1000
        if not text.strip():
            continue
        if not words or text[:1].isspace() or text.startswith("▁"):
            words.append({"w": text.strip().lstrip("▁"), "start": round(t0, 3), "end": round(t1, 3)})
        else:
            words[-1]["w"] += text.strip()
            words[-1]["end"] = round(t1, 3)
    return words


def parakeet_words(wavs: list[Path], model: Path, cli: Path) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    with tempfile.TemporaryDirectory() as tmp:
        lst = Path(tmp) / "list.txt"
        mapping = {}
        for i, wav in enumerate(wavs):
            w16 = Path(tmp) / f"{i}.wav"
            to16k(wav, w16)
            mapping[str(w16)] = wav.name
        lst.write_text("\n".join(mapping) + "\n")
        for mode in ("word", "token"):
            r = subprocess.run([str(cli), "-m", str(model), "--batch", str(lst), "--batch-jsonl", "--timestamps", mode], capture_output=True, text=True)
            if r.returncode != 0:
                continue
            for line in r.stdout.splitlines():
                line = line.strip()
                if not line.startswith("{"):
                    continue
                row = json.loads(line)
                name = mapping.get(row.get("file", ""), row.get("file", ""))
                segs = row.get("segments", [])
                if mode == "word":
                    out[name] = [{"w": s["text"].strip(), "start": round(s["t0_ms"] / 1000, 3), "end": round(s["t1_ms"] / 1000, 3)} for s in segs if s.get("text", "").strip()]
                else:
                    out[name] = merge_tokens(segs)
            if out:
                return out
        sys.exit(f"transcribe-cli failed:\n{r.stderr[-2000:]}")
    return out


def whisper_words(wav: Path, model: Path, cli: str) -> list[dict]:
    with tempfile.TemporaryDirectory() as tmp:
        wav16 = Path(tmp) / "in.wav"
        to16k(wav, wav16)
        out = Path(tmp) / "out"
        subprocess.run([cli, "-m", str(model), "-f", str(wav16), "-l", "en", "-ml", "1", "-sow", "-oj", "-of", str(out), "-np"], check=True, stdout=subprocess.DEVNULL)
        data = json.loads(out.with_suffix(".json").read_text())
    words = []
    for seg in data.get("transcription", []):
        text = seg.get("text", "").strip()
        if text:
            off = seg.get("offsets", {})
            words.append({"w": text, "start": round(off.get("from", 0) / 1000, 3), "end": round(off.get("to", 0) / 1000, 3)})
    return words


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("vo", type=Path)
    ap.add_argument("--model", type=Path)
    ap.add_argument("--engine", choices=["parakeet", "whisper"])
    a = ap.parse_args()
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg not found. Install with: brew install ffmpeg")

    tcli = next((p for p in TRANSCRIBE_CLI if p.exists()), None) or (Path(shutil.which("transcribe-cli")) if shutil.which("transcribe-cli") else None)
    wcli = shutil.which("whisper-cli") or shutil.which("whisper-cpp")
    engine = a.engine or ("parakeet" if tcli else "whisper" if wcli else None)
    if engine is None:
        sys.exit("No engine found. Build transcribe.cpp (see the top of this file) or: brew install whisper-cpp")

    tl_path = a.vo / "timeline.json"
    tl = json.loads(tl_path.read_text())
    backup = a.vo / "timeline.browser.json"
    if not backup.exists():
        backup.write_text(json.dumps(tl, indent=2))

    wavs = [a.vo / t["file"] for t in tl["takes"]]
    if engine == "parakeet":
        if not tcli:
            sys.exit("transcribe-cli not built; see the top of this file.")
        model = a.model or find_handy_model()
        if not model or not model.exists():
            sys.exit("No Parakeet model found. Pick Parakeet once in Handy's settings (it downloads it), or pass --model.")
        print(f"engine: transcribe.cpp + {model.name}")
        by_file = parakeet_words(wavs, model, tcli)
        source = "parakeet"
    else:
        model = a.model or Path(os.environ.get("WHISPER_MODEL", "~/models/ggml-large-v3-turbo.bin")).expanduser()
        if not model.exists():
            sys.exit(f"Model not found: {model}. Download a ggml model or pass --model.")
        print(f"engine: whisper.cpp + {model.name}")
        by_file = {w.name: whisper_words(w, model, wcli) for w in wavs}
        source = "whisper-cpp"

    for take in tl["takes"]:
        w = by_file.get(take["file"], [])
        if not w:
            print(f"  line {take['lineIndex'] + 1}: no words, kept the browser's")
            continue
        take["words"] = w
        take["wordSource"] = source
        take["transcript"] = " ".join(x["w"] for x in w)
        take["soundWords"] = [x for x in w if norm(x["w"]) in SOUND_WORDS]
        print(f"  line {take['lineIndex'] + 1}: {len(w)} words")
    tl_path.write_text(json.dumps(tl, indent=2))
    print(f"Updated {tl_path}")


if __name__ == "__main__":
    main()
