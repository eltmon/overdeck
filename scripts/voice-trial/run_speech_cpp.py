#!/usr/bin/env python3
"""Time each frame of Haru in speech.cpp, in one call at the speed of real life (PAN-7835). Only under guard.py.

    run_speech_cpp.py <speech program> <voice.wav> <user.wav> <reply.wav>

`speech talk` reports only the average speed. The choice of the engine needs the 95th percentile of a frame, so
this talks to `speech worker` over stdin and stdout and measures each frame. The WAVs are mono, 16 bit, 24 kHz.
"""

import base64
import json
import subprocess
import sys
import time
import wave

MODEL = "haru-4b:q8_0"
RATE, FRAME_BYTES = 24_000, 3200 * 2
FRAME_SECONDS = 3200 / RATE


def main(program: str, voice: str, user: str, reply: str) -> int:
    with wave.open(user) as file:
        if (file.getnchannels(), file.getsampwidth(), file.getframerate()) != (1, 2, RATE):
            raise SystemExit("the user's WAV must be mono, 16 bit, 24 kHz")
        audio = file.readframes(file.getnframes())
    started = time.perf_counter()
    worker = subprocess.Popen(
        ["setpriv", "--pdeathsig", "KILL", "--", program, "worker", MODEL, "--add-voice", f"trial={voice}"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    )

    def send(**message) -> None:
        worker.stdin.write(json.dumps(message) + "\n")
        worker.stdin.flush()

    def receive(kind: str) -> dict:
        message = json.loads(worker.stdout.readline() or '{"type": "nothing"}')
        if message["type"] != kind:
            raise SystemExit(f"expected {kind}, got {json.dumps(message)[:500]}")
        return message

    receive("ready")
    load_seconds = time.perf_counter() - started
    send(type="dialogue", id="d", sample_rate=RATE, language="en", voice="trial", seed=1, max_seconds=120,
         persona="A calm and friendly software engineer who reports on work in short, clear sentences.")
    sound, text, seconds = [], [], []
    first = receive("chunk")
    sound.append(base64.b64decode(first["pcm"]))
    begin = time.perf_counter()
    late = 0
    for number in range(len(audio) // FRAME_BYTES):
        wait = begin + (number + 1) * FRAME_SECONDS - time.perf_counter()
        if wait > 0:
            time.sleep(wait)
        else:
            late += 1
        pcm = audio[number * FRAME_BYTES:(number + 1) * FRAME_BYTES]
        sent = time.perf_counter()
        send(type="chunk", id="d", seq=number, pcm=base64.b64encode(pcm).decode())
        frame = receive("chunk")
        seconds.append(time.perf_counter() - sent)
        sound.append(base64.b64decode(frame["pcm"]))
        text.append(frame.get("text") or "")
    send(type="hang_up", id="d")
    receive("end")
    worker.stdin.close()
    worker.wait(timeout=10)

    with wave.open(reply, "wb") as file:
        file.setparams((1, 2, RATE, 0, "NONE", None))
        file.writeframes(b"".join(sound))
    ordered = sorted(seconds)
    print(json.dumps({
        "load_seconds": round(load_seconds, 1), "frames": len(seconds), "late_frames": late,
        "frame_ms": {name: round(1000 * ordered[int(share * (len(ordered) - 1))], 1)
                     for name, share in (("p50", 0.5), ("p95", 0.95), ("max", 1.0))},
        "text": "".join(text).strip(),
    }))
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit(__doc__)
    sys.exit(main(*sys.argv[1:]))
