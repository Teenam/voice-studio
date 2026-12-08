#!/usr/bin/env python3
"""Build full.wav for a vo/ folder whose takes the app uploaded to GitHub.

The app's Export writes full.wav itself. Uploads from the phone don't (it would double the
upload), so run this on the Mac after `git pull` in the takes repo:

    python3 scripts/full_wav.py ~/voice-takes/<episode>/vo

It joins the takes listed in timeline.json, in order, with timeline.full.gapSec of silence,
exactly as Export does. Standard library only.
"""
import argparse
import json
import sys
import wave
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("vo", type=Path)
    ap.add_argument("-o", "--out", type=Path, help="default: <vo>/full.wav")
    a = ap.parse_args()

    tl = json.loads((a.vo / "timeline.json").read_text())
    takes = tl["takes"]
    if not takes:
        sys.exit("timeline.json lists no takes yet.")
    gap = float(tl["full"]["gapSec"])
    out = a.out or a.vo / tl["full"].get("file", "full.wav")

    params = None
    frames = []
    drift = 0.0
    for t in takes:
        path = a.vo / t["file"]
        if not path.exists():
            sys.exit(f"Missing {path}. Run git pull in the takes repo, or wait for the phone to finish uploading.")
        with wave.open(str(path), "rb") as w:
            p = (w.getnchannels(), w.getsampwidth(), w.getframerate())
            if params is None:
                params = p
            elif p != params:
                sys.exit(f"{path.name} is {p}, the first take is {params}; can't join them without resampling.")
            data = w.readframes(w.getnframes())
            drift = max(drift, abs(w.getnframes() / w.getframerate() - float(t["durationSec"])))
        if frames:
            ch, width, rate = params
            frames.append(b"\0" * (round(gap * rate) * ch * width))
        frames.append(data)

    ch, width, rate = params
    with wave.open(str(out), "wb") as w:
        w.setnchannels(ch)
        w.setsampwidth(width)
        w.setframerate(rate)
        w.writeframes(b"".join(frames))
    total = sum(len(f) for f in frames) / (ch * width * rate)
    print(f"Wrote {out}: {len(takes)} takes, {total:.2f} s")
    if drift > 0.005:
        print(f"Note: a take's length differs from timeline.json by {drift * 1000:.0f} ms; offsetSec may be off by that much.")


if __name__ == "__main__":
    main()
