#!/usr/bin/env python3
"""Make the samples, listen.html and the tables of the report from the trial folder (PAN-7835).

    make_report.py <trial folder> <H1, H2 or H3: the first half of the best way> <report folder>

Writes samples/*.ogg, listen.html and runs.jsonl into the report folder and prints the tables as Markdown. A run that is
missing stands as "not tried" in them. Needs ffmpeg; no graphics card and no network.
"""

from __future__ import annotations

import base64
import html
import json
import shutil
import subprocess
import sys
from pathlib import Path

from score import key_heard, load_texts, read_heard, verdict, wrong_share

RUNS = ("watcher-test", "C1", "C2", "H0", "H1", "H2", "H3", "H4", "H5", "H6", "H7", "S1")
MAX_SAMPLE = 95_000  # bytes; the limit is 100 KB
MAX_PAGE = 1024**2
ALWAYS = (2, 3, 5, 8, 12)  # and the two others with the most wrong words
COMPARED = (2, 12)


def cell(text: str) -> str:
    return text.replace("|", "\\|").replace("\n", " ")


def texts_table(texts: dict, baseline: dict, first: dict, repeat: dict) -> str:
    def share(run: dict, number: int) -> str:
        return f"{wrong_share(texts[number]['text'], run[number]):.0%}" if number in run else "not tried"

    def key(number: int) -> str:
        return " / ".join("not tried" if number not in run else "yes" if key_heard(texts[number]["key"], run[number])
                          else "no" for run in (first, repeat))

    lines = ["| Text | Wanted | Heard from Haru, first voice | Wrong words: Overdeck's voice | Haru, first voice "
             "| Haru, second voice | Key word heard (first / second voice) |", "|---|---|---|---|---|---|---|"]
    for number, text in texts.items():
        lines.append(f"| {number} | {cell(text['text'])} | {cell(first.get(number, 'not tried'))} "
                     f"| {share(baseline, number)} | {share(first, number)} | {share(repeat, number)} | {key(number)} |")
    return "\n".join(lines)


def runs_table(runs: list[dict]) -> str:
    """Every run on the card, also the ones that were stopped."""
    lines = ["| Run | Seconds | Highest temperature, card | Highest temperature, processor | Most memory in use on the "
             "card | Ended by |", "|---|---|---|---|---|---|"]
    card = [run for run in runs if not run["no_gpu"]]
    for run in card:
        lines.append(f"| {run['name']} | {run['seconds']} | {run['card_max']} °C | {run['cpu_max']} °C "
                     f"| {run['card_memory_max_mib'] / 1024:.1f} GiB, {run['card_memory_before_mib'] / 1024:.1f} GiB of it "
                     f"before the run | {run['ended_by']} |")
    lines += [f"| {name} | not tried | - | - | - | - |" for name in RUNS if name not in {run["name"] for run in card}]
    return "\n".join(lines)


def encode(wav: Path, ogg: Path) -> None:
    seconds = float(subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(wav)],
        check=True, capture_output=True, text=True).stdout)
    rate = min(24_000, int(MAX_SAMPLE * 8 / seconds))
    while rate >= 6_000:
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(wav), "-map_metadata", "-1", "-ac", "1", "-c:a", "libopus",
                        "-b:a", str(rate), str(ogg)], check=True)
        if ogg.stat().st_size <= MAX_SAMPLE:
            return
        rate = rate * 4 // 5  # the bit rate is only an average, so long files can come out larger
    raise SystemExit(f"{ogg} is too large")


def pick(texts: dict, first: dict) -> list[int]:
    others = [number for number in first if number not in ALWAYS]
    worst = sorted(others, key=lambda number: -wrong_share(texts[number]["text"], first[number]))[:2]
    return sorted([number for number in ALWAYS if number in first] + worst)


def page(samples: list[dict]) -> str:
    rows = "".join(
        f"<section><h2>{html.escape(s['title'])}</h2><audio controls preload=\"none\" "
        f"src=\"data:audio/ogg;base64,{base64.b64encode(s['file'].read_bytes()).decode()}\"></audio>"
        f"<dl><dt>Wanted</dt><dd>{html.escape(s['wanted'])}</dd><dt>Heard</dt><dd>{html.escape(s['heard'])}</dd></dl>"
        "</section>\n" for s in samples)
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Haru says given words: samples</title>
<style>
:root{{color-scheme:light dark}}
body{{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:0 auto;padding:1.5rem 1rem}}
section{{border-top:1px solid #8886;padding:1rem 0}}h1{{font-size:1.4rem}}h2{{font-size:1rem;margin:0 0 .5rem}}
audio{{width:100%}}dl{{display:grid;grid-template-columns:4.5rem 1fr;gap:.25rem .5rem;margin:.5rem 0 0}}dt{{opacity:.7}}
dd{{margin:0;overflow-wrap:anywhere}}
</style></head><body>
<h1>Haru says given words: samples</h1>
<p>All voices are synthetic. "Heard" is what a speech recognizer wrote down, so a wrong word there can also be the
recognizer's mistake. The same text in Overdeck's voice is there to compare.</p>
{rows}</body></html>
"""


def main(trial: Path, best: str, out: Path) -> int:
    texts = load_texts()
    baseline = read_heard(str(trial / "C2"))
    first = read_heard(f"{trial / best},{trial / 'H4'}")
    repeat = read_heard(f"{trial / 'H5'},{trial / 'H6'}")
    half = lambda number, low, high: trial / (low if number <= 6 else high) / f"{number}.wav"  # noqa: E731

    wanted = [(f"Haru, first voice, text {n}", f"haru-voice1-{n}", half(n, best, "H4"), n, first)
              for n in pick(texts, first)]
    wanted += [(f"Haru, second voice, text {n}", f"haru-voice2-{n}", half(n, "H5", "H6"), n, repeat)
               for n in COMPARED if n in repeat]
    wanted += [(f"Overdeck's voice, text {n}", f"overdeck-{n}", trial / "C2" / f"{n}.wav", n, baseline)
               for n in COMPARED if n in baseline]

    folder = out / "samples"
    folder.mkdir(parents=True, exist_ok=True)
    samples = []
    for title, name, wav, number, run in wanted:
        encode(wav, folder / f"{name}.ogg")
        samples.append({"title": title, "file": folder / f"{name}.ogg", "wanted": texts[number]["text"],
                        "heard": run[number]})
    live = trial / "H7" / "live.wav"
    if live.exists():
        encode(live, folder / "live-call.ogg")
        heard = json.loads((trial / "H7" / "heard.json").read_text())
        samples.append({"title": "A live call: two questions, the second into Haru's answer, then a given text, then "
                                 "Haru is kept silent", "file": folder / "live-call.ogg",
                        "wanted": f"The given text in it: {texts[7]['text']}", "heard": heard["live"]})
    text = page(samples)
    if len(text.encode()) >= MAX_PAGE:
        raise SystemExit("listen.html is too large")
    (out / "listen.html").write_text(text)
    shutil.copyfile(trial / "runs.jsonl", out / "runs.jsonl")

    runs = [json.loads(line) for line in (trial / "runs.jsonl").read_text().splitlines()]
    print(f"Given words: {verdict(texts, baseline, first, repeat)}\n\n{texts_table(texts, baseline, first, repeat)}\n")
    print(runs_table(runs))
    print(f"\n{len(samples)} samples, listen.html {len(text.encode())} bytes", file=sys.stderr)
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[2] not in ("H1", "H2", "H3"):
        raise SystemExit(__doc__)
    sys.exit(main(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])))
