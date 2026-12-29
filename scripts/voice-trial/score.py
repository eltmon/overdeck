#!/usr/bin/env python3
"""Write down what was said, count wrong words, and decide whether given words work (PAN-7835).

    score.py transcribe <folder>                     every WAV without a transcript, on the processor
    score.py best <burst> <own-pauses> <phrases>     the way with the fewest wrong words
    score.py verdict <baseline> <first> <repeat>     yes, no or not known (each may be several folders: a,b)

A folder holds <id>.wav, and after `transcribe` heard.json with {"<id>": "<heard text>"}.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from statistics import median

NUMBERS = {
    word: str(value)
    for value, word in enumerate("zero one two three four five six seven eight nine ten eleven twelve".split())
}
TEXTS = Path(__file__).with_name("texts.json")

MEDIAN_ABOVE_BASELINE = 0.05
MANY_WRONG = 0.25
TEXTS_WITH_MANY_WRONG = 1
KEYS_MISSED = 1


def load_texts() -> dict[int, dict]:
    return {entry["id"]: entry for entry in json.loads(TEXTS.read_text())}


def normalize(text: str) -> list[str]:
    """Lower case, no punctuation, number words as digits, neighbouring digits joined."""
    text = re.sub(r"['’]", "", text.lower())
    words: list[str] = []
    after_number = False
    for word in re.findall(r"[a-z0-9]+", text):
        word = NUMBERS.get(word, word)
        if after_number and word.isdigit():
            words[-1] += word
        else:
            words.append(word)
        after_number = word.isdigit()
    return words


def edits(wanted: list[str], heard: list[str]) -> int:
    """Edit distance in words."""
    row = list(range(len(heard) + 1))
    for i, want in enumerate(wanted, 1):
        previous, row[0] = row[0], i
        for j, got in enumerate(heard, 1):
            previous, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, previous + (want != got))
    return row[-1]


def wrong_share(wanted: str, heard: str) -> float:
    words = normalize(wanted)
    return edits(words, normalize(heard)) / len(words)


def key_heard(key: str, heard: str) -> bool:
    return normalize(key)[0] in normalize(heard)


def passes(texts: dict[int, dict], baseline: dict[int, str], heard: dict[int, str]) -> bool:
    shares = {number: wrong_share(text["text"], heard[number]) for number, text in texts.items()}
    expected = median(wrong_share(text["text"], baseline[number]) for number, text in texts.items())
    missed = sum(not key_heard(text["key"], heard[number]) for number, text in texts.items())
    return (
        median(shares.values()) <= expected + MEDIAN_ABOVE_BASELINE + 1e-9
        and sum(share > MANY_WRONG for share in shares.values()) <= TEXTS_WITH_MANY_WRONG
        and missed <= KEYS_MISSED
    )


def verdict(texts: dict[int, dict], baseline: dict[int, str], first: dict[int, str], repeat: dict[int, str]) -> str:
    """``first``: the best way. ``repeat``: the same way with another seed and voice."""
    if any(texts.keys() - run.keys() for run in (baseline, first, repeat)):
        return "not known"
    return "yes" if passes(texts, baseline, first) and passes(texts, baseline, repeat) else "no"


def best_way(texts: dict[int, dict], runs: dict[str, dict[int, str]]) -> str:
    """The way with the fewest wrong words; all ways must have the same texts."""
    if len({frozenset(run) for run in runs.values()}) != 1:
        raise ValueError("the ways were not tried with the same texts")

    def wrong(way: str) -> int:
        return sum(edits(normalize(texts[number]["text"]), normalize(heard)) for number, heard in runs[way].items())

    return min(runs, key=wrong)


def read_heard(folders: str) -> dict[int, str]:
    heard: dict[int, str] = {}
    for folder in folders.split(","):
        path = Path(folder) / "heard.json"
        if path.exists():
            heard.update({int(number): text for number, text in json.loads(path.read_text()).items()})
    return heard


def transcribe(folder: Path) -> None:
    from faster_whisper import WhisperModel

    path = folder / "heard.json"
    heard = json.loads(path.read_text()) if path.exists() else {}
    model = WhisperModel("medium.en", device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)
    for wav in sorted(folder.glob("*.wav")):
        if wav.stem not in heard:
            segments, _ = model.transcribe(str(wav), language="en", beam_size=5, condition_on_previous_text=False)
            heard[wav.stem] = " ".join(segment.text.strip() for segment in segments)
            path.write_text(json.dumps(heard, indent=2) + "\n")
            print(f"{wav.stem}: {heard[wav.stem]}", flush=True)


def main(arguments: list[str]) -> int:
    texts = load_texts()
    match arguments:
        case ["transcribe", folder]:
            transcribe(Path(folder))
        case ["best", *folders] if len(folders) == 3:
            ways = ("burst", "own-pauses", "phrases")
            print(best_way(texts, {way: read_heard(folder) for way, folder in zip(ways, folders)}))
        case ["verdict", baseline, first, repeat]:
            runs = [read_heard(folders) for folders in (baseline, first, repeat)]
            for number, text in texts.items():
                shares = [f"{wrong_share(text['text'], run[number]):.0%}" if number in run else "-" for run in runs]
                print(f"{number}: baseline {shares[0]}, first {shares[1]}, repeat {shares[2]}")
            print(f"given words: {verdict(texts, *runs)}")
        case _:
            print(__doc__, file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
