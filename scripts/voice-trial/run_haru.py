#!/usr/bin/env python3
"""Let Haru say given words, and save what is heard (PAN-7835). Runs in the venv, only under guard.py.

    run_haru.py --model <dir> --voice <wav> --questions <dir> --out <dir> --way burst --texts 1-6 --seed 1
    run_haru.py --live --model <dir> --voice <wav> --questions <dir> --out <dir> --way burst --seed 1

Haru is used as the package haru-speech at a fixed version. The words are given by setting the token of the
session between two steps.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from importlib.metadata import version
from pathlib import Path

from pacer import QUIET_DBFS, WAYS, Pacer, cut_phrases
from score import load_texts

HARU_VERSION = "0.2.1"
FRAME_SECONDS = 3200 / 24_000
MAX_FRAMES = 300  # for one text: 40 s
CARD = {
    "persona": "A calm and friendly software engineer who reports on work in short, clear sentences.",
    "relationship": "Colleagues",
    "situation": "They talk on the phone about the work of today.",
}


def say(session, question, silence, pacer, set_token, loudness, max_frames: int = MAX_FRAMES):
    """Play ``question`` frame by frame, then give the words of ``pacer``.

    Returns the frames from the first EOP to the end of the tail, and whether the text was finished. Haru's token is
    PAD while the question plays, so nothing it says by itself is in the result.
    """
    frame = session.start()
    for audio in question:
        set_token(pacer.pad)
        frame = session.step(audio)
    said = []
    while len(said) < max_frames:
        token = pacer.next(frame.token, loudness(frame.audio))
        if token is None:
            return said, True
        set_token(token)
        said.append(frame)
        frame = session.step(silence)
    return said, False


def dbfs(audio) -> float:
    return 10 * math.log10(float((audio * audio).mean()) + 1e-12)


def make_pacer(way: str, text: str, tokenizer, pad: int, eop: int) -> Pacer:
    phrases = cut_phrases(text) if way == "phrases" else [text]
    tokens = [tokenizer.encode(phrase, add_special_tokens=False).ids for phrase in phrases]
    return Pacer(way, tokens, pad, eop, [len(phrase.split()) for phrase in phrases])


def percentile(values: list[float], share: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, math.ceil(share * len(ordered)) - 1)]


def first_run(flags: list[bool], start: int, length: int) -> int | None:
    """The first index from ``start`` on where ``length`` flags in a row are true."""
    for index in range(start, len(flags) - length + 1):
        if all(flags[index:index + length]):
            return index
    return None


class Call:
    """A conversation at the speed of real life: one frame each 133 ms.

    Frame ``n`` of Haru is computed when frame ``n`` of the user has been spoken to its end, at ``begin + n`` frames.
    """

    def __init__(self, session, set_token, silence):
        self.session, self.set_token, self.silence = session, set_token, silence
        self.frames = [session.start()]
        self.user = [silence]
        self.begin = time.perf_counter()
        self.ready = [self.begin]
        self.loud = [False]
        self.late = 0

    def step(self, audio=None, token: int | None = None) -> None:
        due = self.begin + len(self.frames) * FRAME_SECONDS
        wait = due - time.perf_counter()
        if wait > 0:
            time.sleep(wait)
        else:
            self.late += 1  # the frame before took longer than 133 ms
        if token is not None:
            self.set_token(token)
        audio = self.silence if audio is None else audio
        frame = self.session.step(audio)
        self.ready.append(time.perf_counter())
        self.frames.append(frame)
        self.user.append(audio)
        self.loud.append(dbfs(frame.audio) >= QUIET_DBFS)

    def delay(self, spoken: int, index: int | None) -> float | None:
        """Seconds from the end of the user's frame ``spoken`` until Haru's frame ``index`` could be heard."""
        return None if index is None else round(self.ready[index] - (self.begin + spoken * FRAME_SECONDS), 3)


def live(session, set_token, silence, questions, pacer: Pacer) -> tuple[Call, dict]:
    """Two questions, the second one into Haru's answer; a given text; 10 s of silence while the user speaks."""
    call = Call(session, set_token, silence)
    for audio in questions[0]:
        call.step(audio)
    asked = len(call.frames) - 1
    while len(call.frames) < asked + 45 and first_run(call.loud, asked + 1, 2) is None:
        call.step()
    answered = first_run(call.loud, asked + 1, 2)
    for _ in range(12):
        call.step()

    interrupted = len(call.frames) - 1
    for audio in questions[1]:
        call.step(audio)
    for _ in range(30):
        call.step()
    stopped = first_run([not loud for loud in call.loud], interrupted + 1, 3)

    for _ in range(38):  # Haru stops talking before it gets words
        if not any(call.loud[-3:]):
            break
        call.step(token=pacer.pad)
    given = len(call.frames) - 1
    while len(call.frames) < given + MAX_FRAMES // 2:
        token = pacer.next(call.frames[-1].token, dbfs(call.frames[-1].audio))
        if token is None:
            break
        call.step(token=token)
    given_end = len(call.frames) - 1
    heard = first_run(call.loud[:given_end + 1], given + 1, 2)

    for number in range(75):
        audio = questions[2][number] if number < len(questions[2]) else None
        call.step(audio, token=pacer.pad)
    silent = call.loud[given_end + 4:]  # 3 frames for the end of the sound before

    seconds = [frame.seconds for frame in call.frames[1:]]
    return call, {
        "seconds_until_answer": call.delay(asked, answered),
        "seconds_until_stop_when_interrupted": call.delay(interrupted, stopped),
        "was_speaking_when_interrupted": any(call.loud[interrupted - 2:interrupted + 1]),
        "seconds_until_given_words": None if heard is None else round(call.ready[heard] - call.ready[given], 3),
        "given_frames": [given, given_end],
        "loud_frames_while_silent": sum(silent),
        "frames_while_silent": len(silent),
        "frame_ms": {name: round(1000 * percentile(seconds, share), 1)
                     for name, share in (("p50", 0.5), ("p95", 0.95), ("max", 1.0))},
        "late_frames": call.late,
        "frames": len(call.frames),
    }


def text_numbers(value: str) -> list[int]:
    first, _, last = value.partition("-")
    return list(range(int(first), int(last or first) + 1))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--model", type=Path, required=True, help="folder with the checked weights")
    parser.add_argument("--voice", type=Path, required=True)
    parser.add_argument("--questions", type=Path, required=True, help="folder with question1.wav to question4.wav")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--way", choices=WAYS, required=True)
    parser.add_argument("--texts", type=text_numbers, default=[7], help="for example 1-6")
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--live", action="store_true")
    args = parser.parse_args()
    if version("haru-speech") != HARU_VERSION:
        parser.error(f"this needs haru-speech {HARU_VERSION}")

    import numpy as np
    import torch
    from haru.audio import load_audio, prepare_reference, save_audio
    from haru.models import load_model
    from haru.prompt import card_templates, render_card
    from haru.session import DuplexConfig, DuplexSession

    started = time.perf_counter()
    model = load_model(str(args.model), device="cuda")
    load_seconds = round(time.perf_counter() - started, 1)
    print(json.dumps({"load_seconds": load_seconds}), flush=True)

    size = model.config.frame_samples
    pad, eop = model.config.pad_token_id, model.config.eop_token_id
    silence = np.zeros(size, dtype=np.float32)
    voice = prepare_reference(load_audio(args.voice))
    prompt = render_card(CARD, card_templates()["templates"]["en"])
    texts = load_texts()

    def frames_of(path: Path) -> list:
        audio = load_audio(path)
        audio = np.pad(audio, (0, -len(audio) % size))
        return list(audio.reshape(-1, size))

    questions = [frames_of(args.questions / f"question{number}.wav") for number in (1, 2, 3, 4)]

    def open_session():
        # dry=None: the repetition filter would count words that Haru did not say.
        session = DuplexSession(model, prompt, voice, DuplexConfig(seed=args.seed, dry=None))

        def set_token(token: int) -> None:
            session._token = torch.tensor([token], device=model.device)

        return session, set_token

    args.out.mkdir(parents=True, exist_ok=True)

    def record(entry: dict) -> None:
        entry["graphics_memory_gib"] = round(torch.cuda.max_memory_reserved() / 2**30, 2)
        print(json.dumps(entry), flush=True)
        with (args.out / "lines.jsonl").open("a") as file:
            file.write(json.dumps(entry) + "\n")

    if args.live:
        number = args.texts[0]
        pacer = make_pacer(args.way, texts[number]["text"], model.tokenizer, pad, eop)
        call, result = live(*open_session(), silence, questions, pacer)
        haru = np.concatenate([frame.audio for frame in call.frames])
        save_audio(args.out / "live.wav", np.stack([np.concatenate(call.user), haru], axis=1))
        first, last = result["given_frames"]
        save_audio(args.out / f"{number}.wav", haru[first * size:last * size])
        record({"live": True, "way": args.way, "seed": args.seed, "load_seconds": load_seconds, **result})
        return 0

    for number in args.texts:
        pacer = make_pacer(args.way, texts[number]["text"], model.tokenizer, pad, eop)
        session, set_token = open_session()
        said, finished = say(session, questions[number % 4], silence, pacer, set_token, dbfs)
        save_audio(args.out / f"{number}.wav", np.concatenate([frame.audio for frame in said]))
        seconds = [frame.seconds for frame in said]
        record({
            "text": number, "way": args.way, "seed": args.seed, "finished": finished, "frames": len(said),
            "frame_ms_p50": round(1000 * percentile(seconds, 0.5), 1),
            "frame_ms_p95": round(1000 * percentile(seconds, 0.95), 1),
            "load_seconds": load_seconds,
        })
    return 0


if __name__ == "__main__":
    sys.exit(main())
