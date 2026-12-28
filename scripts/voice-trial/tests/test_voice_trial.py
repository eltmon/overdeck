"""The voice trial's watcher, pacer and score. Needs no torch, no Haru and no graphics card.

    python3 -m unittest discover -s scripts/voice-trial/tests -v
"""

import contextlib
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

KIT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))

import guard  # noqa: E402
import make_report  # noqa: E402
import pacer  # noqa: E402
import run_haru  # noqa: E402
import score  # noqa: E402

GIB = 1024**3
REAL_READINGS = guard.START_READINGS
COOL = guard.Card(temperature=50, free_mib=16000, used_mib=8000, watts=50.0, encoder_percent=0, encoder_sessions=0)
IGNORES_TERM = "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"


def card(**changes) -> guard.Card:
    return guard.Card(**{**vars(COOL), **changes})


class FakeSensors:
    """Cool readings for the start, then ``running`` (its last one repeats)."""

    def __init__(self, start=COOL, running=(COOL,), cpu=(60,), memory=32 * GIB):
        self.start, self.running, self.cpus, self.memory = start, list(running), list(cpu), memory
        self.card_reads = self.cpu_reads = 0

    def card(self, timeout=2.0):
        self.card_reads += 1
        late = self.card_reads - guard.START_READINGS - 2  # those for the start, 1 for the memory before
        return self.start if late < 0 else self.running[min(late, len(self.running) - 1)]

    def cpu(self):
        self.cpu_reads += 1
        late = max(0, self.cpu_reads - guard.START_READINGS - 1)
        return self.cpus[min(late, len(self.cpus) - 1)]

    def free_memory(self):
        return self.memory


def line(name="H1", ended=0.0, **changes) -> dict:
    return {
        "name": name, "started": ended - 60, "ended": ended, "seconds": 60.0, "no_gpu": False,
        "on_card": name != guard.WATCHER_TEST, "card_max": 65, "cpu_max": 70, "watts_average": 200.0,
        "card_memory_before_mib": 8000, "card_memory_max_mib": 18000, "seconds_to_stop": 0.1,
        "ended_by": "finished", **changes,
    }


TESTED = line(guard.WATCHER_TEST, card_max=50, ended_by="card temperature")


def alive(pid: int) -> bool:
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


class GuardCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.pid_file = self.folder / "pid"
        real_sleep = time.sleep
        patch = mock.patch.object(guard.time, "sleep", lambda seconds: real_sleep(min(seconds, 0.05)))
        patch.start()
        self.addCleanup(patch.stop)
        readings = mock.patch.object(guard, "START_READINGS", 5)  # 60 in a real run
        readings.start()
        self.addCleanup(readings.stop)

    def write(self, *lines):
        (self.folder / "runs.jsonl").write_text("".join(json.dumps(entry) + "\n" for entry in lines))

    def lines(self) -> list[dict]:
        return guard.Log(self.folder).lines()

    def run_guard(self, sensors, command=None, name="H1", **options) -> int:
        with contextlib.redirect_stdout(io.StringIO()) as self.output:
            return guard.guard(name, command or ["sleep", "60"], self.folder, sensors, **options)

    def child(self, code: str) -> list[str]:
        """A Python child that writes its process number first."""
        return [sys.executable, "-c", f"import os; open({str(self.pid_file)!r}, 'w').write(str(os.getpid())); {code}"]


class GuardStopTests(GuardCase):
    def assert_stopped(self, sensors, ended_by, **options):
        self.write(TESTED)
        begin = time.monotonic()
        code = self.run_guard(sensors, self.child(IGNORES_TERM), **options)
        self.assertEqual(code, guard.STOPPED, self.output.getvalue())
        last = self.lines()[-1]
        self.assertEqual(last["ended_by"], ended_by)
        self.assertLessEqual(last["seconds_to_stop"], 3)
        self.assertFalse(alive(int(self.pid_file.read_text())))
        return last, time.monotonic() - begin

    def test_card_at_75_ends_a_child_that_ignores_term(self):
        last, _ = self.assert_stopped(FakeSensors(running=[COOL, card(temperature=75)]), "card temperature")
        self.assertEqual(last["card_max"], 75)
        self.assertGreaterEqual(last["seconds_to_stop"], 1.9)  # TERM was not enough, KILL came after 2 s

    def test_processor_at_90(self):
        self.assert_stopped(FakeSensors(cpu=[60, 60, 90]), "processor temperature")

    def test_two_unreadable_temperatures_in_a_row(self):
        gone = card(temperature=None)
        self.assert_stopped(FakeSensors(running=[COOL, gone, gone]), "temperature not readable")

    def test_unreadable_card_then_unreadable_processor(self):
        sensors = FakeSensors(running=[COOL, card(temperature=None), COOL], cpu=[60, 60, 60, None])
        self.assert_stopped(sensors, "temperature not readable")

    def test_one_unreadable_temperature_does_not_end_the_run(self):
        self.write(TESTED)
        gone = card(temperature=None)
        code = self.run_guard(FakeSensors(running=[COOL, gone, COOL, gone, COOL]), ["sleep", "5.5"])
        self.assertEqual((code, self.lines()[-1]["ended_by"]), (0, "finished"))

    def test_time(self):
        self.assertEqual((guard.CARD_SECONDS, guard.CPU_SECONDS), (115, 600))
        with mock.patch.object(guard, "CARD_SECONDS", 1.5):
            last, _ = self.assert_stopped(FakeSensors(), "time")
        self.assertLessEqual(last["seconds"], 1.5 + 3)

    def test_children_of_the_command_end_too(self):
        self.write(TESTED)
        script = f"{sys.executable} -c \"{IGNORES_TERM}\" & echo $! > {self.pid_file}; wait"
        code = self.run_guard(FakeSensors(running=[COOL, COOL, card(temperature=80)]), ["bash", "-c", script])
        self.assertEqual(code, guard.STOPPED)
        time.sleep(0.05)
        self.assertFalse(alive(int(self.pid_file.read_text())))

    def test_an_error_in_the_watcher_ends_the_run(self):
        self.write(TESTED)
        sensors = FakeSensors(running=[COOL])
        with mock.patch.object(guard, "watch", side_effect=RuntimeError("broken")), self.assertRaises(RuntimeError):
            self.run_guard(sensors, self.child("import time; time.sleep(60)"))
        self.assertEqual(self.lines()[-1]["ended_by"], "the watcher failed")
        self.assertFalse(self.pid_file.exists() and alive(int(self.pid_file.read_text())))

    def test_the_exit_code_of_the_command_is_kept(self):
        self.write(TESTED)
        self.assertEqual(self.run_guard(FakeSensors(), ["bash", "-c", "exit 5"]), 5)


class GuardSignalTests(GuardCase):
    """The watcher as a process of its own, with made-up readings."""

    def start(self) -> tuple[subprocess.Popen, int]:
        self.write(TESTED)
        code = (
            f"import sys; sys.path[:0] = [{str(KIT)!r}, {str(Path(__file__).parent)!r}]\n"
            "import guard, test_voice_trial as t\nfrom pathlib import Path\n"
            "guard.START_READINGS = 1\n"
            f"sys.exit(guard.guard('H1', {self.child(IGNORES_TERM)!r}, Path({str(self.folder)!r}), t.FakeSensors()))"
        )
        watcher = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.DEVNULL)
        self.addCleanup(watcher.wait)
        self.addCleanup(watcher.kill)
        deadline = time.monotonic() + 10
        while not (self.pid_file.exists() and self.pid_file.read_text()):
            self.assertLess(time.monotonic(), deadline, "the child did not start")
            time.sleep(0.05)
        return watcher, int(self.pid_file.read_text())

    def assert_dead_within(self, pid: int, seconds: float):
        deadline = time.monotonic() + seconds
        while alive(pid):
            self.assertLess(time.monotonic(), deadline, "the child is still running")
            time.sleep(0.02)

    def test_term_int_and_hup(self):
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            with self.subTest(number.name):
                self.pid_file.unlink(missing_ok=True)
                watcher, pid = self.start()
                time.sleep(0.2)  # let the child set its handler
                watcher.send_signal(number)
                self.assert_dead_within(pid, 3)
                self.assertEqual(watcher.wait(timeout=5), 128 + number)
                self.assertEqual(self.lines()[-1]["ended_by"], number.name)

    def test_a_killed_watcher_ends_the_run_and_the_run_still_counts(self):
        watcher, pid = self.start()
        os.kill(watcher.pid, signal.SIGKILL)
        watcher.wait()
        self.assert_dead_within(pid, 3)
        self.assertEqual(len(self.lines()), 1)

        self.assertEqual(self.run_guard(FakeSensors()), guard.NOT_READY)  # the pause counts from the killed run
        self.assertEqual(self.lines()[-1]["ended_by"], "the watcher was killed")
        self.assertTrue(self.lines()[-1]["on_card"])


class GuardStartTests(GuardCase):
    def assert_not_started(self, code, sensors=None, **options):
        before = len(self.lines())
        self.assertEqual(self.run_guard(sensors or FakeSensors(), self.child("pass"), **options), code)
        self.assertFalse(self.pid_file.exists())
        self.assertEqual(len(self.lines()), before)

    def test_conditions_not_met(self):
        self.write(TESTED)
        cases = {
            "card at 60": FakeSensors(start=card(temperature=60)),
            "card not readable": FakeSensors(start=card(temperature=None)),
            "too little graphics memory": FakeSensors(start=card(free_mib=13 * 1024 - 1)),
            "100 W": FakeSensors(start=card(watts=100.0)),
            "encoder working": FakeSensors(start=card(encoder_percent=3)),
            "encoder opened": FakeSensors(start=card(encoder_sessions=1)),
            "encoder not readable": FakeSensors(start=card(encoder_percent=None)),
            "too little main memory": FakeSensors(memory=16 * GIB - 1),
            "processor at 80": FakeSensors(cpu=[80]),
        }
        for name, sensors in cases.items():
            with self.subTest(name):
                self.assert_not_started(guard.NOT_READY, sensors)

    def test_pause_of_120_seconds(self):
        self.write(TESTED, line(ended=time.time() - 110))
        self.assert_not_started(guard.NOT_READY)
        self.write(TESTED, line(ended=time.time() - 121))
        self.assertEqual(self.run_guard(FakeSensors(), ["true"]), 0)

    def test_a_full_minute_of_good_readings_in_a_row(self):
        self.assertEqual(REAL_READINGS, 60)
        self.write(TESTED)
        sensors = FakeSensors()
        readings = iter([COOL, COOL, COOL, COOL, card(temperature=61)])
        sensors.card = lambda timeout=2.0: next(readings)
        self.assert_not_started(guard.NOT_READY, sensors)

    def test_no_second_run_at_the_same_time(self):
        self.write(TESTED)
        with (self.folder / "guard.lock").open("w") as lock:
            guard.fcntl.flock(lock, guard.fcntl.LOCK_EX)
            self.assert_not_started(guard.NOT_READY)

    def test_no_run_before_the_watcher_test(self):
        self.assert_not_started(guard.NOT_ALLOWED)
        for broken in ({"ended_by": "finished"}, {"seconds_to_stop": 3.5}):
            self.write({**TESTED, **broken})
            self.assert_not_started(guard.NOT_ALLOWED)
        self.write()
        self.assert_not_started(guard.NOT_ALLOWED, no_gpu=True)

    def test_the_watcher_test_opens_the_way(self):
        code = self.run_guard(FakeSensors(), name=guard.WATCHER_TEST, stop_card=40)
        self.assertEqual(code, guard.STOPPED)
        self.assertEqual(self.lines()[-1]["ended_by"], "card temperature")
        self.assertIsNone(guard.not_allowed(self.lines(), "C1", False))

    def test_no_run_after_14(self):
        self.write(TESTED, *[line(f"R{number}") for number in range(13)])
        self.assertIsNone(guard.not_allowed(self.lines(), "R", False))
        self.write(TESTED, *[line(f"R{number}") for number in range(14)])
        self.assert_not_started(guard.NOT_ALLOWED)

    def test_no_run_on_the_card_after_75_degrees(self):
        self.write(TESTED, line(card_max=75, ended_by="card temperature"))
        self.assert_not_started(guard.NOT_ALLOWED)
        self.assertEqual(self.run_guard(FakeSensors(), ["true"], no_gpu=True), 0)

    def test_no_gpu_hides_the_card_and_is_not_counted(self):
        self.write(TESTED)
        sensors = FakeSensors(start=card(temperature=None))
        code = self.run_guard(sensors, ["bash", "-c", 'test -z "$CUDA_VISIBLE_DEVICES" -a -n "$VK_DRIVER_FILES"'],
                              no_gpu=True)
        self.assertEqual(code, 0)
        self.assertFalse(self.lines()[-1]["on_card"])

    def test_command_line_refuses_weaker_limits(self):
        for arguments in (
            ["--name", "H1", "--stop-card", "76", "--", "true"],
            ["--name", guard.WATCHER_TEST, "--", "python3", "x.py"],
            ["--name", "H1", "--"],
        ):
            with self.subTest(arguments), mock.patch.object(sys, "argv", ["guard.py", *arguments]):
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                    guard.main()
                self.assertEqual(error.exception.code, 2)


class SensorTests(unittest.TestCase):
    def read(self, script: str, **options) -> guard.Card:
        with tempfile.TemporaryDirectory() as directory:
            program = Path(directory) / "nvidia-smi"
            program.write_text(f"#!/bin/sh\n{script}\n")
            program.chmod(0o755)
            with mock.patch.dict(os.environ, {"PATH": f"{directory}:{os.environ['PATH']}"}):
                return guard.Sensors().card(**options)

    def test_reads_a_line(self):
        self.assertEqual(self.read("echo '53, 16157, 7982, 48.03, 0, 0'"), guard.Card(53, 16157, 7982, 48.03, 0, 0))

    def test_what_cannot_be_read_is_none(self):
        self.assertIsNone(self.read("echo '[N/A], 16157, 7982, nan, 0, 0'").temperature)
        self.assertIsNone(self.read("echo '[N/A], 16157, 7982, nan, 0, 0'").watts)
        self.assertEqual(self.read("exit 9"), guard.Card())
        self.assertEqual(self.read("exec sleep 5", timeout=0.2), guard.Card())


PAD, EOP = 0, 1
LOUD, QUIET = -20.0, -60.0


def tokens(p: pacer.Pacer, own: list[int], loudness: list[float]) -> list:
    return [p.next(token, loud) for token, loud in zip(own, loudness, strict=True)]


class PacerTests(unittest.TestCase):
    def test_burst(self):
        p = pacer.Pacer("burst", [[11, 12], [13]], PAD, EOP)
        got = tokens(p, [99] * 11, [QUIET] * 4 + [LOUD, QUIET, QUIET, LOUD] + [QUIET] * 3)
        self.assertEqual(got, [EOP, 11, 12, 13, PAD, PAD, PAD, PAD, PAD, PAD, PAD])
        self.assertEqual([p.next(99, QUIET) for _ in range(3)], [None] * 3)

    def test_own_pauses(self):
        p = pacer.Pacer("own-pauses", [[11, 12, 13]], PAD, EOP)
        own = [99, PAD, 50, EOP, 51, *[PAD] * 8, PAD, PAD, 52, 53, 54, PAD, 55]
        want = [EOP, PAD, 11, PAD, 12, *[PAD] * 8, EOP, PAD, 13, PAD, PAD, PAD, None]
        self.assertEqual(tokens(p, own, [QUIET] * len(own)), want)

    def test_phrases(self):
        p = pacer.Pacer("phrases", [[11, 12, 13], [14]], PAD, EOP, words=[2, 1])
        got = tokens(p, [99] * 12, [LOUD] * 8 + [QUIET] * 4)
        self.assertEqual(got, [EOP, 11, 12, 13, PAD, PAD, EOP, 14, PAD, PAD, PAD, None])

    def test_phrase_with_more_tokens_than_time(self):
        p = pacer.Pacer("phrases", [[11, 12, 13, 14], [15]], PAD, EOP, words=[1, 1])
        self.assertEqual(tokens(p, [99] * 7, [LOUD] * 7), [EOP, 11, 12, 13, 14, EOP, 15])

    def test_the_tail_ends_after_38_frames(self):
        for way in pacer.WAYS:
            with self.subTest(way):
                p = pacer.Pacer(way, [[11]], PAD, EOP, words=[1])
                self.assertEqual(tokens(p, [99] * 42, [LOUD] * 42), [EOP, 11, *[PAD] * 38, None, None])

    def test_silent(self):
        p = pacer.Pacer("silent", [], PAD, EOP)
        self.assertEqual(tokens(p, [99, EOP, PAD] * 40, [LOUD, QUIET, QUIET] * 40), [PAD] * 120)

    def test_cut_phrases(self):
        self.assertEqual(
            pacer.cut_phrases("Two tests failed, and both are in the login form."),
            ["Two tests failed,", "and both are in the login", "form."],
        )


class FakeSession:
    """Frame n has the sound [n]; remembers the token that each step was given."""

    def __init__(self):
        self.count, self.token, self.used, self.heard = 0, None, [], []

    def frame(self):
        self.count += 1
        return SimpleNamespace(audio=[self.count - 1], token=99)

    def start(self):
        return self.frame()

    def step(self, audio):
        self.used.append(self.token)
        self.heard.append(audio)
        self.token = 99  # Haru's own pick
        return self.frame()

    def set_token(self, token):
        self.token = token


class SayTests(unittest.TestCase):
    def say(self, **options):
        session = FakeSession()
        p = pacer.Pacer("burst", [[11, 12]], PAD, EOP)
        said, finished = run_haru.say(
            session, ["q1", "q2", "q3", "q4"], "silence", p, session.set_token, lambda audio: QUIET, **options
        )
        return session, said, finished

    def test_pad_while_the_question_plays_and_only_the_given_part_is_kept(self):
        session, said, finished = self.say()
        self.assertTrue(finished)
        self.assertEqual(session.heard, ["q1", "q2", "q3", "q4"] + ["silence"] * 6)
        self.assertEqual(session.used, [PAD] * 4 + [EOP, 11, 12] + [PAD] * 3)
        self.assertEqual([frame.audio[0] for frame in said], [4, 5, 6, 7, 8, 9])  # frame 10 is Haru's own again

    def test_a_text_that_does_not_end_is_cut(self):
        _, said, finished = self.say(max_frames=2)
        self.assertEqual((len(said), finished), (2, False))

    def test_first_run(self):
        flags = [False, True, False, True, True, True]
        self.assertEqual(run_haru.first_run(flags, 0, 2), 3)
        self.assertEqual(run_haru.first_run(flags, 4, 2), 4)
        self.assertIsNone(run_haru.first_run(flags, 0, 4))

    def test_text_numbers(self):
        self.assertEqual(run_haru.text_numbers("7-12"), [7, 8, 9, 10, 11, 12])
        self.assertEqual(run_haru.text_numbers("7"), [7])


class ScoreTests(unittest.TestCase):
    def setUp(self):
        self.texts = score.load_texts()
        self.right = {number: text["text"] for number, text in self.texts.items()}

    def test_the_texts_hold_their_key_words(self):
        self.assertEqual(sorted(self.texts), list(range(1, 13)))
        for number, text in self.texts.items():
            self.assertTrue(score.key_heard(text["key"], self.right[number]), number)

    def test_numbers_are_the_same_words(self):
        for heard in ("Issue 7835 is ready for review", "issue 7-8-3-5 is ready for review.",
                      "Issue seven, eight, three, five is ready for review"):
            self.assertEqual(score.wrong_share(self.right[4], heard), 0)
        self.assertEqual(score.normalize("It took eleven minutes, four more."), ["it", "took", "11", "minutes", "4", "more"])

    def test_wrong_share(self):
        self.assertEqual(score.wrong_share("The tests pass now.", "the test pass"), 0.5)
        self.assertEqual(score.wrong_share("The tests pass now.", ""), 1)

    def test_yes(self):
        almost = {**self.right, 1: "yes"}  # one text may be lost, with its key word
        self.assertEqual(score.verdict(self.texts, self.right, almost, almost), "yes")

    def test_no(self):
        two_lost = {**self.right, 1: "yes", 2: "no"}
        self.assertEqual(score.verdict(self.texts, self.right, two_lost, self.right), "no")
        self.assertEqual(score.verdict(self.texts, self.right, self.right, two_lost), "no")
        no_keys = {**self.right, 5: self.right[5].replace("eleven", "seven"), 3: self.right[3].replace("not ", "")}
        self.assertEqual(score.verdict(self.texts, self.right, no_keys, self.right), "no")
        one_word_each = {number: text.rsplit(" ", 1)[0] for number, text in self.right.items()}
        self.assertEqual(score.verdict(self.texts, self.right, one_word_each, self.right), "no")
        self.assertTrue(score.passes(self.texts, one_word_each, one_word_each))  # measured against the baseline

    def test_not_known(self):
        half = {number: text for number, text in self.right.items() if number <= 6}
        self.assertEqual(score.verdict(self.texts, self.right, self.right, half), "not known")
        self.assertEqual(score.verdict(self.texts, self.right, self.right, {}), "not known")

    def test_best_way(self):
        runs = {"burst": {1: "the", 2: self.right[2]}, "own-pauses": {1: self.right[1], 2: self.right[2]},
                "phrases": {1: self.right[1], 2: "two"}}
        self.assertEqual(score.best_way(self.texts, runs), "own-pauses")
        with self.assertRaises(ValueError):
            score.best_way(self.texts, {**runs, "burst": {1: "the"}})


class ReportTests(unittest.TestCase):
    def test_a_missing_run_stands_as_not_tried(self):
        texts = score.load_texts()
        said = {number: text["text"] for number, text in texts.items()}
        table = make_report.texts_table(texts, said, {1: "The tests fail | now."}, {})
        self.assertIn("| 1 | The tests pass now. | The tests fail \\| now. | 0% | 25% | not tried | no / not tried |", table)
        self.assertIn("| 2 | Two tests failed, and both are in the login form. | not tried | 0% | not tried |", table)

    def test_the_runs_show_their_temperature_and_only_card_runs_count(self):
        run = {"name": "C1", "seconds": 5.1, "no_gpu": False, "card_max": 50, "cpu_max": 92,
               "card_memory_max_mib": 2048, "card_memory_before_mib": 1024, "ended_by": "processor temperature"}
        table = make_report.runs_table([run, {**run, "name": "C2", "no_gpu": True}])
        self.assertIn("| C1 | 5.1 | 50 °C | 92 °C | 2.0 GiB, 1.0 GiB of it before the run | processor temperature |", table)
        self.assertIn("| C2 | not tried |", table)

    def test_the_worst_texts_are_among_the_samples(self):
        texts = score.load_texts()
        said = {number: text["text"] for number, text in texts.items()}
        self.assertEqual(make_report.pick(texts, {**said, 7: "", 10: ""}), [2, 3, 5, 7, 8, 10, 12])
        self.assertEqual(make_report.pick(texts, {}), [])

    def test_the_page_shows_heard_text_as_text(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "a.ogg"
            file.write_bytes(b"sound")
            page = make_report.page([{"title": "T", "file": file, "wanted": "w", "heard": "<script>"}])
        self.assertIn("<dd>&lt;script&gt;</dd>", page)
        self.assertNotIn("http", page)


if __name__ == "__main__":
    unittest.main()
