"""Unit tests for tts_control (PAN-6650). Run: python3 -m unittest discover -s <this dir> -p 'test_tts_control.py'"""
from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from tts_control import CHUNK_SAMPLES, PlaybackControl, chunk_ranges, clamp_volume  # noqa: E402


class ClampVolumeTest(unittest.TestCase):
    def test_accepts_numbers_and_numeric_strings(self) -> None:
        self.assertEqual(clamp_volume(0.4), 0.4)
        self.assertEqual(clamp_volume("0.4"), 0.4)

    def test_clamps_to_unit_range(self) -> None:
        self.assertEqual(clamp_volume(-1), 0.0)
        self.assertEqual(clamp_volume(2), 1.0)

    def test_rejects_non_finite_and_non_numeric(self) -> None:
        for raw in (None, "x", float("nan"), float("inf"), float("-inf"), {}):
            with self.subTest(raw=raw):
                self.assertIsNone(clamp_volume(raw))


class ChunkRangesTest(unittest.TestCase):
    def test_splits_into_fixed_chunks_with_a_short_tail(self) -> None:
        self.assertEqual(list(chunk_ranges(5000, 2400)), [(0, 2400), (2400, 4800), (4800, 5000)])

    def test_default_chunk_is_a_tenth_of_a_second(self) -> None:
        self.assertEqual(CHUNK_SAMPLES, 2400)
        self.assertEqual(list(chunk_ranges(0)), [])


class PlaybackControlTest(unittest.TestCase):
    def test_cancel_makes_earlier_epochs_stale(self) -> None:
        control = PlaybackControl()
        epoch = control.epoch()
        self.assertTrue(control.is_current(epoch))
        new_epoch = control.cancel()
        self.assertFalse(control.is_current(epoch))
        self.assertTrue(control.is_current(new_epoch))

    def test_speaking_while_active_and_until_playback_ends(self) -> None:
        control = PlaybackControl()
        self.assertFalse(control.speaking(100.0))
        control.begin_job(1.0)
        self.assertTrue(control.speaking(100.0))
        self.assertTrue(control.begin_playback(control.epoch(), 2.0, 100.0))
        control.end_job()
        self.assertTrue(control.speaking(101.9))
        self.assertFalse(control.speaking(102.1))

    def test_cancel_stops_speaking(self) -> None:
        control = PlaybackControl()
        control.begin_job(1.0)
        control.begin_playback(control.epoch(), 10.0, 100.0)
        control.cancel()
        self.assertFalse(control.speaking(100.5))

    def test_begin_playback_ignores_a_stale_epoch(self) -> None:
        control = PlaybackControl()
        stale = control.epoch()
        control.cancel()
        self.assertFalse(control.begin_playback(stale, 10.0, 100.0))
        self.assertFalse(control.speaking(100.5))

    def test_begin_job_takes_the_job_volume_and_set_volume_overrides_it(self) -> None:
        control = PlaybackControl()
        control.begin_job(0.3)
        self.assertEqual(control.current_volume(), 0.3)
        control.set_volume(0.8)
        self.assertEqual(control.current_volume(), 0.8)
        # A volume change during synthesis survives the start of playback.
        control.begin_playback(control.epoch(), 1.0, 0.0)
        self.assertEqual(control.current_volume(), 0.8)
        # The next job starts from its own volume.
        control.begin_job(0.5)
        self.assertEqual(control.current_volume(), 0.5)

    def test_begin_job_falls_back_to_full_volume_for_invalid_input(self) -> None:
        control = PlaybackControl()
        control.set_volume(0.2)
        control.begin_job("loud")
        self.assertEqual(control.current_volume(), 1.0)


if __name__ == "__main__":
    unittest.main()
