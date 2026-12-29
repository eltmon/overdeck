#!/usr/bin/env python3
"""The watcher of the voice trial (PAN-7835): run one command inside the operator's bounds.

    python3 guard.py --name <run> [--stop-card <degrees>] [--no-gpu] -- <command>

It starts the command only when the card is cool and free, reads the temperatures every second, and ends the
command's whole process group at a limit. Every run leaves one line in runs.jsonl.

The command must be the program that does the work (the Python of the venv, not `uv run`): when the watcher itself
is killed, the kernel ends that one process, not the children it may have started.

Exit codes: the command's own, 75 conditions not met, 76 stopped by a limit, 77 no further run allowed.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

NOT_READY, STOPPED, NOT_ALLOWED = 75, 76, 77

WATCHER_TEST = "watcher-test"
MAX_CARD_RUNS = 14
CARD_LIMIT = 75  # degrees; the operator's bound
CPU_LIMIT = 90
CARD_SECONDS, CPU_SECONDS = 115, 600
PAUSE_SECONDS = 120
KILL_AFTER = 2.0  # seconds between TERM and KILL
WATCHER_TEST_SECONDS = 3.0

START_CARD_BELOW = 60
START_CPU_BELOW = 80  # well under its limit: starting a program alone heats it by some degrees
START_FREE_MIB = 13 * 1024
START_WATTS_BELOW = 100
START_MEMORY_BYTES = 16 * 1024**3
START_READINGS = 60  # one each second: a full minute below all of these

DEFAULT_FOLDER = Path.home() / ".overdeck" / "voice-trial"


@dataclass
class Card:
    """One reading of the graphics card. None: could not be read."""

    temperature: int | None = None
    free_mib: int | None = None
    used_mib: int | None = None
    watts: float | None = None
    encoder_percent: int | None = None
    encoder_sessions: int | None = None


def _number(text: str) -> float | None:
    try:
        value = float(text)
    except ValueError:  # "[N/A]", "ERR!"
        return None
    return value if 0 <= value < 1e6 else None  # also drops "nan"


class Sensors:
    """The real readings of this computer."""

    FIELDS = "temperature.gpu,memory.free,memory.used,power.draw,utilization.encoder,encoder.stats.sessionCount"

    def card(self, timeout: float = 2.0) -> Card:
        process = subprocess.Popen(
            ["nvidia-smi", f"--query-gpu={self.FIELDS}", "--format=csv,noheader,nounits"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
        try:
            output, _ = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()  # and do not wait: with a hanging driver it cannot be ended
            return Card()
        values = [_number(part.strip()) for part in output.splitlines()[0].split(",")] if output.strip() else []
        if process.returncode != 0 or len(values) != 6:
            return Card()
        whole = [None if value is None else int(value) for value in values]
        return Card(whole[0] or None, whole[1], whole[2], values[3], whole[4], whole[5])

    def cpu(self) -> int | None:
        for folder in Path("/sys/class/hwmon").glob("hwmon*"):
            try:
                if (folder / "name").read_text().strip() == "coretemp":
                    inputs = [int(path.read_text()) for path in folder.glob("temp*_input")]
                    return max(inputs) // 1000 if inputs else None
            except (OSError, ValueError):
                return None
        return None

    def free_memory(self) -> int:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) * 1024
        return 0


class Log:
    """runs.jsonl, and the note about the run that is going on.

    The note is rewritten every second. A watcher that was killed leaves it behind, and the next one turns it into a
    line, so that a run never goes missing from the count, the pause and the check for 75 degrees.
    """

    def __init__(self, folder: Path):
        self.path = folder / "runs.jsonl"
        self.note_path = folder / "running.json"

    def lines(self) -> list[dict]:
        if not self.path.exists():
            return []
        return [json.loads(line) for line in self.path.read_text().splitlines() if line.strip()]

    def add(self, line: dict) -> None:
        with self.path.open("a") as file:
            file.write(json.dumps(line) + "\n")
        self.note_path.unlink(missing_ok=True)

    def note(self, line: dict) -> None:
        fresh = self.note_path.with_suffix(".new")
        fresh.write_text(json.dumps(line))
        fresh.replace(self.note_path)

    def recover(self) -> None:
        if self.note_path.exists():
            self.add({**json.loads(self.note_path.read_text()), "ended_by": "the watcher was killed"})


def not_allowed(lines: list[dict], name: str, no_gpu: bool) -> str | None:
    """Why no further run may start at all, or None."""
    if name == WATCHER_TEST:
        return None
    if not any(
        line["name"] == WATCHER_TEST and line["ended_by"] == "card temperature"
        and line["seconds_to_stop"] <= WATCHER_TEST_SECONDS
        for line in lines
    ):
        return "the watcher has not been tested yet"
    if no_gpu:
        return None
    if any((line["card_max"] or 0) >= CARD_LIMIT for line in lines):
        return f"a run reached {CARD_LIMIT} degrees on the card"
    if sum(line["on_card"] for line in lines) >= MAX_CARD_RUNS:
        return f"{MAX_CARD_RUNS} runs on the card are done"
    return None


def not_ready(sensors, lines: list[dict], no_gpu: bool, now: float) -> str | None:
    """Why a run may not start now, or None."""
    if sensors.free_memory() < START_MEMORY_BYTES:
        return "less than 16 GB of main memory is available"
    cpu = sensors.cpu()
    if cpu is None or cpu >= START_CPU_BELOW:
        return f"the processor is at {cpu} degrees"
    if no_gpu:
        return None
    last = max((line["ended"] for line in lines if not line["no_gpu"]), default=None)
    if last is not None and now - last < PAUSE_SECONDS:
        return f"the last run ended {now - last:.0f} s ago"
    card = sensors.card()
    if card.temperature is None or card.temperature >= START_CARD_BELOW:
        return f"the card is at {card.temperature} degrees"
    if card.free_mib is None or card.free_mib < START_FREE_MIB:
        return f"only {card.free_mib} MiB are free on the card"
    if card.watts is None or card.watts >= START_WATTS_BELOW:
        return f"the card uses {card.watts} W"
    if card.encoder_percent != 0 or card.encoder_sessions != 0:
        return "the video encoder of the card is in use"
    return None


class Run:
    """One command in its own process group, tied to this process."""

    def __init__(self, command: list[str], env: dict[str, str]):
        self.started = time.monotonic()
        self.term_sent: float | None = None
        self.process = subprocess.Popen(
            ["setpriv", "--pdeathsig", "KILL", "--", *command], start_new_session=True, env=env
        )

    def signal_group(self, number: int) -> bool:
        """Send ``number`` to the group (0: only look). False: nothing of it is left."""
        try:
            os.killpg(self.process.pid, number)
            return True
        except ProcessLookupError:
            return False

    def terminate(self) -> None:
        if self.term_sent is None:
            self.term_sent = time.monotonic()
            self.signal_group(signal.SIGTERM)

    def end(self) -> None:
        """TERM, then KILL after 2 s, until nothing of the group is left."""
        self.terminate()
        while self.process.poll() is None or self.signal_group(0):
            if time.monotonic() - self.term_sent >= KILL_AFTER:
                self.signal_group(signal.SIGKILL)
                break
            time.sleep(0.02)
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            print("guard: the process does not end, even after KILL", file=sys.stderr, flush=True)


def watch(run: Run, sensors, line: dict, log: Log, stop_card: int, no_gpu: bool, got_signal: list[int]) -> str:
    """Read once a second until the command ends or a limit is reached. Returns why it ended."""
    limit = CPU_SECONDS if no_gpu else CARD_SECONDS
    watts: list[float] = []
    unreadable = 0
    tick = time.monotonic()
    while True:
        left = limit - (time.monotonic() - run.started)
        card = Card() if no_gpu else sensors.card(max(0.1, min(2.0, left)))
        cpu = sensors.cpu()
        for key, value in (("card_max", card.temperature), ("cpu_max", cpu), ("card_memory_max_mib", card.used_mib)):
            if value is not None:
                line[key] = max(line[key] or 0, value)
        if card.watts is not None:
            watts.append(card.watts)
            line["watts_average"] = round(sum(watts) / len(watts), 1)
        line["ended"] = time.time()
        line["seconds"] = round(time.monotonic() - run.started, 1)
        log.note(line)
        unreadable = unreadable + 1 if cpu is None or (card.temperature is None and not no_gpu) else 0

        if card.temperature is not None and card.temperature >= stop_card:
            return "card temperature"
        if cpu is not None and cpu >= CPU_LIMIT:
            return "processor temperature"
        if unreadable >= 2:
            return "temperature not readable"

        tick = max(tick + 1, time.monotonic())
        while True:
            if got_signal:
                return signal.Signals(got_signal[0]).name
            if run.process.poll() is not None:
                return "finished"
            if time.monotonic() - run.started >= limit:
                return "time"
            if time.monotonic() >= tick:
                break
            time.sleep(0.05)


def guard(name: str, command: list[str], folder: Path, sensors, stop_card: int = CARD_LIMIT, no_gpu: bool = False) -> int:
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / "guard.lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("guard: not started: another run is going on", flush=True)
            return NOT_READY
        return _guard(name, command, Log(folder), sensors, stop_card, no_gpu)


def _guard(name: str, command: list[str], log: Log, sensors, stop_card: int, no_gpu: bool) -> int:
    log.recover()

    if reason := not_allowed(log.lines(), name, no_gpu):
        print(f"guard: no further run: {reason}", flush=True)
        return NOT_ALLOWED
    for reading in range(START_READINGS):
        if reading:
            time.sleep(1)
        if reason := not_ready(sensors, log.lines(), no_gpu, time.time()):
            print(f"guard: not started: {reason}", flush=True)
            return NOT_READY

    env = dict(os.environ)
    if no_gpu:
        env.update(CUDA_VISIBLE_DEVICES="", VK_DRIVER_FILES="/dev/null", VK_ICD_FILENAMES="/dev/null")
    before = None if no_gpu else sensors.card().used_mib
    now = time.time()
    line = {
        "name": name, "started": now, "ended": now, "seconds": 0.0, "no_gpu": no_gpu,
        "on_card": not no_gpu and name != WATCHER_TEST, "card_max": None, "cpu_max": None, "watts_average": None,
        "card_memory_before_mib": before, "card_memory_max_mib": None, "seconds_to_stop": None, "ended_by": None,
    }

    run: Run | None = None
    got_signal: list[int] = []

    def on_signal(number, _frame):
        got_signal.append(number)
        if run is not None:
            run.terminate()

    handlers = {number: signal.signal(number, on_signal) for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
    ended_by = "the watcher failed"
    try:
        log.note(line)  # first, so that the run counts even if the watcher is killed right after the start
        run = Run(command, env)
        ended_by = watch(run, sensors, line, log, stop_card, no_gpu, got_signal)
    finally:
        if run is not None:
            decided = time.monotonic()
            run.end()
            ended = time.monotonic()
            line.update(
                ended=time.time(), seconds=round(ended - run.started, 1), seconds_to_stop=round(ended - decided, 1),
                ended_by=ended_by, exit_code=run.process.returncode,
            )
            log.add(line)
            print(f"guard: {json.dumps(line)}", flush=True)
        for number, handler in handlers.items():
            signal.signal(number, handler)
    if got_signal:
        return 128 + got_signal[0]
    if ended_by != "finished":
        return STOPPED
    code = run.process.returncode
    return code if code >= 0 else 128 - code


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--name", required=True)
    parser.add_argument("--stop-card", type=int, default=CARD_LIMIT, help=f"degrees, {CARD_LIMIT} or less")
    parser.add_argument("--no-gpu", action="store_true", help="work on the processor only; the card is hidden from it")
    parser.add_argument("--folder", type=Path, default=DEFAULT_FOLDER, help="where runs.jsonl is")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("no command")
    if not 0 < args.stop_card <= CARD_LIMIT:
        parser.error(f"--stop-card takes {CARD_LIMIT} or less")
    if args.name == WATCHER_TEST and (command[0] != "sleep" or args.no_gpu):
        parser.error(f"{WATCHER_TEST} runs `sleep` only: it is not counted as a run on the card")
    if not args.no_gpu:
        subprocess.run(["nvidia-smi", "pmon", "-c", "1"], timeout=10, check=False)
    return guard(args.name, command, args.folder, Sensors(), args.stop_card, args.no_gpu)


if __name__ == "__main__":
    sys.exit(main())
