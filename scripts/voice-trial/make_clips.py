#!/usr/bin/env python3
"""Make the voices, the questions and the baseline with Overdeck's own voice design (PAN-7835).

    make_clips.py voices <folder>     voice1.wav, voice2.wav (about 15 s each), question1.wav to question4.wav
    make_clips.py texts <folder>      the 12 texts in the first voice, <id>.wav

Runs in the Python of the speech daemon, only under guard.py, with HF_HUB_OFFLINE=1. It imports the daemon's
module and starts no server. Files that exist are kept, so a stopped run can be continued.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sync-sources/skills/pan-tts/scripts"))

from score import load_texts  # noqa: E402

VOICES = {
    "voice1": "A calm, warm woman in her thirties with a clear American accent, relaxed and friendly, natural pace.",
    "voice2": "A friendly man in his forties with a deep, steady voice and a clear American accent, natural pace.",
}
CLIP = (
    "Good morning. I looked at the list from yesterday, and most of it is done. The first part went well, so I "
    "started on the second one right after lunch. It is a little slower than I hoped, but nothing is broken. "
    "I will write down what I find, and we can look at it together later today."
)
USER = "A young man with a bright voice and a neutral American accent, speaking casually, natural pace."
QUESTIONS = {
    "question1": "Hey, how is it going with the work today?",
    "question2": "Wait, one moment. Can you tell me what happened with the tests?",
    "question3": "Okay, and what do you want to do next?",
    "question4": "Is there anything you need from me right now?",
}


def main(arguments: list[str]) -> int:
    if len(arguments) != 2 or arguments[0] not in ("voices", "texts"):
        print(__doc__, file=sys.stderr)
        return 2
    folder = Path(arguments[1])
    folder.mkdir(parents=True, exist_ok=True)
    if arguments[0] == "voices":
        clips = [(name, CLIP, voice) for name, voice in VOICES.items()]
        clips += [(name, text, USER) for name, text in QUESTIONS.items()]
    else:
        clips = [(str(number), text["text"], VOICES["voice1"]) for number, text in load_texts().items()]
    clips = [clip for clip in clips if not (folder / f"{clip[0]}.wav").exists()]
    if not clips:
        return 0

    import soundfile
    import torch
    import tts_daemon

    for name, text, voice in clips:
        torch.manual_seed(1)
        audio = tts_daemon.synthesize(text, voice, "", mode="design")
        soundfile.write(folder / f"{name}.wav", audio, tts_daemon.SAMPLE_RATE)
        print(f"{name}: {len(audio) / tts_daemon.SAMPLE_RATE:.1f} s", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
