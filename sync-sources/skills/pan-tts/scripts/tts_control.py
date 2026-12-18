"""Playback control for the Qwen3-TTS daemon (PAN-6650): cancel epoch, live volume, speaking.

Stdlib only, so it can be unit-tested without torch or a GPU.
"""
from __future__ import annotations

import math
import threading
from typing import Iterator

CHUNK_SAMPLES = 2400  # 0.1 s at 24 kHz


def clamp_volume(raw: object) -> float | None:
    """A finite number clamped to [0, 1], or None when `raw` is not a finite number."""
    try:
        value = float(raw)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if not math.isfinite(value):
        return None
    return max(0.0, min(value, 1.0))


def chunk_ranges(total: int, size: int = CHUNK_SAMPLES) -> Iterator[tuple[int, int]]:
    for start in range(0, total, size):
        yield start, min(start + size, total)


class PlaybackControl:
    """Shared state between the worker thread and the HTTP threads.

    The epoch counts stops: every speak job carries the epoch it was queued under, and a job whose
    epoch is no longer current never plays (or stops playing at the next chunk).
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._epoch = 0
        self._volume = 1.0
        self._active = False
        self._ends_at = 0.0

    def epoch(self) -> int:
        with self._lock:
            return self._epoch

    def begin_job(self, volume: object) -> None:
        """Mark a speak job active and take its volume as the live gain.

        The gain is set here, not when playback starts, so a POST /volume that arrives while the job
        is being synthesized still applies to that job's audio.
        """
        clamped = clamp_volume(volume)
        with self._lock:
            self._active = True
            self._volume = 1.0 if clamped is None else clamped

    def end_job(self) -> None:
        with self._lock:
            self._active = False

    def begin_playback(self, epoch: int, duration_s: float, now: float) -> bool:
        """Record when the current audio will finish; False (and no change) when `epoch` is stale."""
        with self._lock:
            if epoch != self._epoch:
                return False
            self._ends_at = now + max(0.0, duration_s)
            return True

    def is_current(self, epoch: int) -> bool:
        with self._lock:
            return epoch == self._epoch

    def cancel(self) -> int:
        with self._lock:
            self._epoch += 1
            self._active = False
            self._ends_at = 0.0
            return self._epoch

    def set_volume(self, volume: float) -> None:
        with self._lock:
            self._volume = volume

    def current_volume(self) -> float:
        with self._lock:
            return self._volume

    def speaking(self, now: float) -> bool:
        with self._lock:
            return self._active or now < self._ends_at
