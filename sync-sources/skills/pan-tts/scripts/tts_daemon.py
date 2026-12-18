#!/usr/bin/env python3
"""
Qwen3-TTS HTTP daemon — keeps the 1.7B model resident in VRAM and speaks
strings on demand via POST /speak.

Designed as a backend for pan-tts (and anything else that wants a local
low-latency TTS endpoint). One worker thread drains a bounded queue, so
requests beyond max_queue are rejected with 429 rather than starting a
second GPU generation.

POST /speak             { "text": "...", "voice": "Vivian", "instruct": "...", "volume": 0.8 }
POST /extract-embedding { "design": "...", "text": "..." }
POST /stop              {} -> { "stopped": true, "dropped": <n> }
                        Stops speech now: cancels the current job, drops queued speak jobs
                        (extract-embedding jobs stay queued) and kills pw-play.
POST /volume            { "volume": 0.4 } -> { "volume": 0.4 }
                        Sets the live gain of the playing utterance and of queued speak jobs.
GET  /health            { "ok": true, "queue": <depth>, "speaking": <bool>, "model": "...", "pid": <pid> }

Playback is chunked (0.1 s per write) so a stop or a volume change takes effect at the next
chunk; see tts_control.py (PAN-6650).
"""

from __future__ import annotations

import gc
import http.server
import io
import json
import math
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any

import numpy as np
import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel
from tts_control import CHUNK_SAMPLES, PlaybackControl, chunk_ranges, clamp_volume

HOST = os.environ.get("QWEN_TTS_HOST", "127.0.0.1")
DEFAULT_PORT = 8787
PORT_ENV = os.environ.get("QWEN_TTS_PORT", str(DEFAULT_PORT))
MODEL_ID = os.environ.get("QWEN_TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice")
DEFAULT_VOICE = os.environ.get("QWEN_TTS_VOICE", "Vivian")
DEFAULT_INSTRUCT = os.environ.get(
    "QWEN_TTS_INSTRUCT",
    (
        "Speak like the Star Trek Enterprise ship computer: calm, measured, "
        "precise diction, neutral affect, subtly synthetic, each phrase "
        "cleanly articulated with a slight formal cadence and no emotional "
        "inflection."
    ),
)
DEFAULT_MAX_QUEUE = 6
MAX_QUEUE_ENV = os.environ.get("QWEN_TTS_MAX_QUEUE", str(DEFAULT_MAX_QUEUE))
DEFAULT_MAX_REQUEST_BYTES = 64 * 1024
MAX_REQUEST_BYTES_ENV = os.environ.get("QWEN_TTS_MAX_REQUEST_BYTES", str(DEFAULT_MAX_REQUEST_BYTES))
DEFAULT_MAX_TEXT_CHARS = 4096
MAX_TEXT_CHARS_ENV = os.environ.get("QWEN_TTS_MAX_TEXT_CHARS", str(DEFAULT_MAX_TEXT_CHARS))
DEFAULT_MAX_EXTRACT_CHARS = 2000
MAX_EXTRACT_CHARS_ENV = os.environ.get("QWEN_TTS_MAX_EXTRACT_CHARS", str(DEFAULT_MAX_EXTRACT_CHARS))
DEFAULT_QWEN_SPEAKER_EMBEDDING_DIMS = 512
SPEAKER_EMBEDDING_DIMS_ENV = os.environ.get(
    "QWEN_TTS_SPEAKER_EMBEDDING_DIMS",
    str(DEFAULT_QWEN_SPEAKER_EMBEDDING_DIMS),
)
AUTH_TOKEN = os.environ.get("QWEN_TTS_AUTH_TOKEN", "").strip()
ALLOWED_ORIGINS = {
    origin.strip()
    for origin in os.environ.get("QWEN_TTS_ALLOWED_ORIGINS", "").split(",")
    if origin.strip()
}
SAMPLE_RATE = 24000
PLAYER_IDLE_TIMEOUT = 10.0  # seconds to keep pw-play open after last utterance

PORT = DEFAULT_PORT
MAX_QUEUE = DEFAULT_MAX_QUEUE
MAX_REQUEST_BYTES = DEFAULT_MAX_REQUEST_BYTES
MAX_TEXT_CHARS = DEFAULT_MAX_TEXT_CHARS
MAX_EXTRACT_CHARS = DEFAULT_MAX_EXTRACT_CHARS
QWEN_SPEAKER_EMBEDDING_DIMS = DEFAULT_QWEN_SPEAKER_EMBEDDING_DIMS
MODEL: Qwen3TTSModel | None = None
MODEL_DESIGN: Qwen3TTSModel | None = None
MODEL_BASE: Qwen3TTSModel | None = None
_ACTIVE_MODEL: str | None = None
WORK_QUEUE: "queue.Queue[dict[str, Any]]" = queue.Queue(maxsize=MAX_QUEUE)
MODEL_LOCK = threading.Lock()
_MODEL_INIT_LOCK = threading.Lock()
CONTROL = PlaybackControl()
# Guards _PLAYER_PROC: the worker thread starts and closes the player, and POST /stop kills it
# from an HTTP thread.
PLAYER_LOCK = threading.Lock()


def log(msg: str) -> None:
    print(f"[qwen-tts] {msg}", flush=True)


def parse_int_env(name: str, raw: str, *, minimum: int = 0, maximum: int | None = None) -> int:
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer, got {raw!r}") from exc
    if value < minimum:
        raise ValueError(f"{name} must be >= {minimum}, got {value}")
    if maximum is not None and value > maximum:
        raise ValueError(f"{name} must be <= {maximum}, got {value}")
    return value


def validate_text_field(value: Any, max_chars: int) -> str | None:
    text = str(value or "").strip()
    if not text or len(text) > max_chars:
        return None
    return text


def normalize_clone_embedding(embedding_data: Any) -> list[float]:
    if not isinstance(embedding_data, list):
        raise ValueError("invalid_embedding")
    if not embedding_data or len(embedding_data) > QWEN_SPEAKER_EMBEDDING_DIMS:
        raise ValueError("invalid_embedding")

    embedding: list[float] = []
    for value in embedding_data:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("invalid_embedding")
        numeric_value = float(value)
        if not math.isfinite(numeric_value):
            raise ValueError("invalid_embedding")
        embedding.append(numeric_value)
    return embedding


def release_models_except(active: str) -> None:
    global MODEL, MODEL_DESIGN, MODEL_BASE, _ACTIVE_MODEL
    released = False
    if active != "custom" and MODEL is not None:
        MODEL = None
        released = True
    if active != "design" and MODEL_DESIGN is not None:
        MODEL_DESIGN = None
        released = True
    if active != "base" and MODEL_BASE is not None:
        MODEL_BASE = None
        released = True
    if released:
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    _ACTIVE_MODEL = active


def load_model() -> None:
    global MODEL
    if MODEL is not None:
        return
    with _MODEL_INIT_LOCK:
        if MODEL is not None:
            return
        release_models_except("custom")
        log(f"loading {MODEL_ID} on cuda:0 (bfloat16)…")
        t0 = time.time()
        MODEL = Qwen3TTSModel.from_pretrained(
            MODEL_ID,
            device_map="cuda:0",
            dtype=torch.bfloat16,
        )
        log(f"model loaded in {time.time() - t0:.1f}s")


def load_design_model() -> None:
    global MODEL_DESIGN
    if MODEL_DESIGN is not None:
        return
    with _MODEL_INIT_LOCK:
        if MODEL_DESIGN is not None:
            return
        release_models_except("design")
        log("loading VoiceDesign model on cuda:0 (bfloat16)…")
        t0 = time.time()
        MODEL_DESIGN = Qwen3TTSModel.from_pretrained(
            "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign",
            device_map="cuda:0",
            dtype=torch.bfloat16,
        )
        log(f"VoiceDesign model loaded in {time.time() - t0:.1f}s")


def load_base_model() -> None:
    global MODEL_BASE
    if MODEL_BASE is not None:
        return
    with _MODEL_INIT_LOCK:
        if MODEL_BASE is not None:
            return
        release_models_except("base")
        log("loading Base model on cuda:0 (bfloat16)…")
        t0 = time.time()
        MODEL_BASE = Qwen3TTSModel.from_pretrained(
            "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
            device_map="cuda:0",
            dtype=torch.bfloat16,
        )
        log(f"Base model loaded in {time.time() - t0:.1f}s")


def _extract_audio(result: Any) -> np.ndarray:
    audio = result[0] if isinstance(result, (tuple, list)) else result
    if hasattr(audio, "cpu"):
        audio = audio.cpu()
    if hasattr(audio, "numpy"):
        audio = audio.numpy()
    audio = np.squeeze(audio)
    if audio.ndim == 2 and audio.shape[0] <= 2:
        audio = audio.T  # channels-last for soundfile
    if audio.ndim != 1:
        raise ValueError(f"Unexpected audio shape: {audio.shape}")
    return audio


def build_voice_clone_prompt(embedding_data: list) -> dict[str, Any]:
    assert MODEL_BASE is not None
    embedding = normalize_clone_embedding(embedding_data)
    spk_emb = torch.tensor(embedding, dtype=torch.bfloat16, device=MODEL_BASE.device)
    return {
        "ref_code": [None],
        "ref_spk_embedding": [spk_emb],
        "x_vector_only_mode": [True],
        "icl_mode": [False],
    }


def synthesize(
    text: str,
    voice: str,
    instruct: str,
    mode: str = "custom",
    embedding: list | None = None,
) -> np.ndarray:
    if embedding is not None:
        load_base_model()
        assert MODEL_BASE is not None
        voice_clone_prompt = build_voice_clone_prompt(embedding)
        with MODEL_LOCK:
            result = MODEL_BASE.generate_voice_clone(
                text=text,
                language="English",
                voice_clone_prompt=voice_clone_prompt,
            )
        return _extract_audio(result)

    if mode == "design":
        load_design_model()
        assert MODEL_DESIGN is not None
        with MODEL_LOCK:
            result = MODEL_DESIGN.generate_voice_design(
                text=text,
                language="English",
                instruct=voice,
            )
        return _extract_audio(result)

    load_model()
    assert MODEL is not None
    with MODEL_LOCK:
        result = MODEL.generate_custom_voice(
            text=text,
            language="English",
            speaker=voice,
            instruct=instruct,
        )
    return _extract_audio(result)


def extract_embedding(design: str, text: str) -> list:
    tmp_path = None
    try:
        load_design_model()
        assert MODEL_DESIGN is not None
        with MODEL_LOCK:
            result = MODEL_DESIGN.generate_voice_design(
                text=text,
                language="English",
                instruct=design,
            )
        audio = _extract_audio(result)

        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
            tmp_path = f.name
        sf.write(tmp_path, audio, samplerate=SAMPLE_RATE)

        load_base_model()
        assert MODEL_BASE is not None
        with MODEL_LOCK:
            prompt_items = MODEL_BASE.create_voice_clone_prompt(
                ref_audio=tmp_path,
                ref_text=text,
                x_vector_only_mode=True,
            )
        if not prompt_items:
            raise ValueError("voice_clone_prompt_empty")
        spk_emb = prompt_items[0].ref_spk_embedding
        return spk_emb.detach().cpu().tolist()
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


# ─── Audio playback: persistent pw-play stream ────────────────────────────────

_PLAYER_PROC: subprocess.Popen | None = None


def _get_default_sink_state() -> str:
    """Return the state of the default PulseAudio/PipeWire sink."""
    try:
        default_result = subprocess.run(
            ["pactl", "info"],
            capture_output=True,
            text=True,
            check=False,
            timeout=2.0,
        )
        default_sink = ""
        for line in default_result.stdout.splitlines():
            if line.startswith("Default Sink:"):
                default_sink = line.split(":", 1)[1].strip()
                break
        if not default_sink:
            return "SUSPENDED"

        sinks_result = subprocess.run(
            ["pactl", "list", "short", "sinks"],
            capture_output=True,
            text=True,
            check=False,
            timeout=2.0,
        )
        for line in sinks_result.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) >= 5 and parts[1] == default_sink:
                return parts[4].strip()
    except Exception:
        pass
    return "SUSPENDED"


def _ensure_player() -> tuple[subprocess.Popen, bool]:
    """Start or return the existing pw-play subprocess."""
    global _PLAYER_PROC
    with PLAYER_LOCK:
        created = False
        if _PLAYER_PROC is None or _PLAYER_PROC.poll() is not None:
            _PLAYER_PROC = subprocess.Popen(
                [
                    "pw-play",
                    "--rate", str(SAMPLE_RATE),
                    "--format", "f32",
                    "--channels", "1",
                    "-",
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            created = True
        return _PLAYER_PROC, created


def _close_player() -> None:
    """Close the pw-play subprocess so the audio sink can suspend."""
    global _PLAYER_PROC
    with PLAYER_LOCK:
        if _PLAYER_PROC is not None:
            try:
                _PLAYER_PROC.stdin.close()
            except OSError:
                pass
            try:
                _PLAYER_PROC.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                _PLAYER_PROC.kill()
                _PLAYER_PROC.wait()
            _PLAYER_PROC = None


def _kill_player() -> None:
    """Kill pw-play at once, dropping its buffered audio (POST /stop)."""
    global _PLAYER_PROC
    with PLAYER_LOCK:
        if _PLAYER_PROC is not None:
            try:
                _PLAYER_PROC.kill()
            except OSError:
                pass
            try:
                _PLAYER_PROC.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                log("pw-play did not exit within 2s of kill")
            _PLAYER_PROC = None


def play_audio(audio: np.ndarray, epoch: int) -> None:
    """Write `audio` to pw-play in CHUNK_SAMPLES chunks at the live volume.

    Before each chunk it checks the epoch, so POST /stop silences the utterance at the next chunk,
    and reads CONTROL.current_volume(), so POST /volume changes the playing utterance. It never
    replays after a stop or after any chunk was written.
    """
    for attempt in range(2):
        if not CONTROL.is_current(epoch):
            return
        player, created = _ensure_player()

        # Only probe PipeWire sink state when we spawn a fresh player. Reused
        # players already keep the sink warm, so the fast path can skip the
        # extra pactl subprocess overhead.
        sink_state = _get_default_sink_state() if created else "RUNNING"
        # PAN-1028 regression: 600ms is enough for typical PipeWire+USB DAC resume,
        # but DisplayPort/HDMI audio sinks (e.g. GA102 HDMI 2) take 1.0-1.5s to wake
        # from suspend. Bump to 1.5s for SUSPENDED to cover the slower hardware path
        # with margin. Cost: 1.5s of leading silence on cold-start utterances only —
        # warm pw-play stays at 0.05s.
        prepend_secs = 1.50 if sink_state == "SUSPENDED" else 0.05
        silence = np.zeros(int(SAMPLE_RATE * prepend_secs), dtype=np.float32)
        samples = np.concatenate([silence, audio.astype(np.float32)])
        # A stop that landed while the player was starting must not mark the daemon as speaking.
        if not CONTROL.begin_playback(epoch, len(samples) / SAMPLE_RATE, time.monotonic()):
            return
        written = False
        try:
            for start, end in chunk_ranges(len(samples), CHUNK_SAMPLES):
                if not CONTROL.is_current(epoch):
                    return
                chunk = samples[start:end] * CONTROL.current_volume()
                player.stdin.write(chunk.astype(np.float32).tobytes())
                written = True
            player.stdin.flush()
            return
        except (BrokenPipeError, OSError):
            _close_player()
            # A stop killed the player, or audio already went out: never replay.
            if not CONTROL.is_current(epoch) or written or attempt == 1:
                return


# Qwen3-TTS sometimes never emits its end token and keeps generating: a 5 s chunk came out as 50.6 s of whispering and
# babble on a live stream (2026-11-07; viewers heard "creepy whispers", "Japanese/ASMR"). Normal speech runs 12-16
# characters per second, so audio much longer than the text can need is a runaway: synthesize once more, and if the
# second take runs away too, keep only the plausible length.
RUNAWAY_CPS = 9.0  # slower than any real delivery
RUNAWAY_PAD_S = 4.0


def runaway_limit(text: str) -> float:
    return RUNAWAY_PAD_S + len(text) / RUNAWAY_CPS


def worker() -> None:
    while True:
        try:
            job = WORK_QUEUE.get(timeout=PLAYER_IDLE_TIMEOUT)
        except queue.Empty:
            _close_player()
            continue
        is_speak = job.get("type") != "extract-embedding"
        try:
            if not is_speak:
                result_queue = job["result_queue"]
                try:
                    embedding = extract_embedding(job["design"], job["text"])
                    result_queue.put({"ok": True, "embedding": embedding})
                except Exception as exc:  # noqa: BLE001
                    log(f"extract-embedding failed: {exc}")
                    result_queue.put({"ok": False, "error": str(exc)})
                continue

            # A speak job carries the epoch it was queued under; a POST /stop since then makes it
            # stale, so it is neither synthesized nor played.
            epoch = job.get("epoch", -1)
            CONTROL.begin_job(job.get("volume", 1.0))
            if not CONTROL.is_current(epoch):
                log("cancelled before synthesis")
                continue
            t0 = time.time()
            audio = synthesize(
                job["text"],
                job["voice"],
                job["instruct"],
                job.get("mode", "custom"),
                job.get("embedding"),
            )
            limit = runaway_limit(job["text"])
            if len(audio) / SAMPLE_RATE > limit:
                log(f"runaway take: {len(audio) / SAMPLE_RATE:.1f}s for {len(job['text'])} chars "
                    f"(limit {limit:.1f}s); synthesizing again")
                audio = synthesize(
                    job["text"],
                    job["voice"],
                    job["instruct"],
                    job.get("mode", "custom"),
                    job.get("embedding"),
                )
                if len(audio) / SAMPLE_RATE > limit:
                    log(f"runaway again: {len(audio) / SAMPLE_RATE:.1f}s; trimmed to {limit:.1f}s")
                    audio = audio[: int(limit * SAMPLE_RATE)]
            gen_secs = time.time() - t0
            dur = len(audio) / SAMPLE_RATE
            log(
                f"spoke {dur:.1f}s in {gen_secs:.1f}s "
                f"(rtf={gen_secs / max(dur, 0.001):.2f})"
            )
            if not CONTROL.is_current(epoch):
                log("cancelled before playback")
                continue
            play_audio(audio, epoch)
        except Exception as exc:  # noqa: BLE001
            log(f"synthesis failed: {exc}")
        finally:
            if is_speak:
                CONTROL.end_job()
            WORK_QUEUE.task_done()


def stop_playback() -> int:
    """POST /stop: cancel the current job, drop queued speak jobs, kill pw-play.

    Returns the number of dropped speak jobs. Queued extract-embedding jobs stay queued in order,
    because their HTTP handlers are blocked waiting for a result. The queue is filtered in place
    under its mutex, so a concurrent /speak can never fill the slots the kept jobs need.
    """
    CONTROL.cancel()
    with WORK_QUEUE.mutex:
        kept = [job for job in WORK_QUEUE.queue if job.get("type") == "extract-embedding"]
        dropped = len(WORK_QUEUE.queue) - len(kept)
        WORK_QUEUE.queue.clear()
        WORK_QUEUE.queue.extend(kept)
        # Dropped jobs will never reach the worker's task_done().
        WORK_QUEUE.unfinished_tasks -= dropped
        if WORK_QUEUE.unfinished_tasks == 0:
            WORK_QUEUE.all_tasks_done.notify_all()
        WORK_QUEUE.not_full.notify_all()
    _kill_player()
    if dropped:
        log(f"stopped; dropped {dropped} queued speak job(s)")
    else:
        log("stopped")
    return dropped


def set_live_volume(volume: float) -> None:
    """POST /volume: change the gain of the playing utterance and of every queued speak job."""
    CONTROL.set_volume(volume)
    # WORK_QUEUE.mutex is a plain Lock: touch only the deque here (qsize()/get() would deadlock).
    with WORK_QUEUE.mutex:
        for job in WORK_QUEUE.queue:
            if job.get("type") != "extract-embedding":
                job["volume"] = volume


BODY_TOO_LARGE = object()


class Handler(http.server.BaseHTTPRequestHandler):
    def _origin_allowed(self) -> bool:
        origin = self.headers.get("Origin")
        return not origin or origin in ALLOWED_ORIGINS

    def _authorized(self) -> bool:
        header_token = self.headers.get("X-Overdeck-TTS-Token", "").strip()
        auth_header = self.headers.get("Authorization", "").strip()
        bearer_token = auth_header.removeprefix("Bearer ").strip() if auth_header.startswith("Bearer ") else ""
        return bool(AUTH_TOKEN) and (header_token == AUTH_TOKEN or bearer_token == AUTH_TOKEN)

    def _cors(self) -> None:
        origin = self.headers.get("Origin")
        if origin and origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Overdeck-TTS-Token, Authorization")

    def _json(self, status: int, body: dict[str, Any]) -> None:
        payload = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self._cors()
        self.end_headers()
        self.wfile.write(payload)

    def do_OPTIONS(self) -> None:  # noqa: N802
        if not self._origin_allowed():
            self._json(403, {"error": "origin_not_allowed"})
            return
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            self._json(
                200,
                {
                    "ok": True,
                    "queue": WORK_QUEUE.qsize(),
                    "speaking": CONTROL.speaking(time.monotonic()),
                    "model": MODEL_ID,
                    "pid": os.getpid(),
                },
            )
            return
        self._json(404, {"error": "not_found"})

    def _read_body(self) -> Any:
        raw_len = self.headers.get("Content-Length", "0") or "0"
        try:
            length = max(0, int(raw_len))
        except ValueError:
            length = 0
        if length > MAX_REQUEST_BYTES:
            return BODY_TOO_LARGE
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            return json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return {}

    def do_POST(self) -> None:  # noqa: N802
        if not self._origin_allowed():
            self._json(403, {"error": "origin_not_allowed"})
            return
        if not self._authorized():
            self._json(401, {"error": "unauthorized"})
            return

        body = self._read_body()
        if body is BODY_TOO_LARGE:
            self._json(413, {"error": "request_too_large"})
            return
        if not isinstance(body, dict):
            self._json(400, {"error": "expected_object"})
            return

        if self.path == "/speak":
            text = validate_text_field(body.get("text"), MAX_TEXT_CHARS)
            if not text:
                self._json(400, {"error": "invalid_text"})
                return
            embedding = body.get("embedding")
            if embedding is not None:
                try:
                    embedding = normalize_clone_embedding(embedding)
                except ValueError:
                    self._json(400, {"error": "invalid_embedding"})
                    return
            raw_volume = body.get("volume", 1.0)
            try:
                volume = float(raw_volume)
            except (ValueError, TypeError):
                self._json(400, {"error": "invalid_volume"})
                return
            try:
                WORK_QUEUE.put_nowait(
                    {
                        "text": text,
                        "voice": str(body.get("voice") or DEFAULT_VOICE),
                        "instruct": str(body.get("instruct") or DEFAULT_INSTRUCT),
                        "volume": volume,
                        "mode": str(body.get("mode") or "custom"),
                        "embedding": embedding,
                        "epoch": CONTROL.epoch(),
                    }
                )
            except queue.Full:
                self._json(429, {"error": "queue_full", "depth": WORK_QUEUE.qsize()})
                return
            self._json(202, {"queued": True, "depth": WORK_QUEUE.qsize()})
            return

        if self.path == "/extract-embedding":
            design = validate_text_field(body.get("design"), MAX_EXTRACT_CHARS)
            text = validate_text_field(body.get("text"), MAX_EXTRACT_CHARS)
            if not design or not text:
                self._json(400, {"error": "missing_design_or_text"})
                return

            result_queue: "queue.Queue[dict[str, Any]]" = queue.Queue(maxsize=1)
            try:
                WORK_QUEUE.put_nowait(
                    {
                        "type": "extract-embedding",
                        "design": design,
                        "text": text,
                        "result_queue": result_queue,
                    }
                )
            except queue.Full:
                self._json(429, {"error": "queue_full", "depth": WORK_QUEUE.qsize()})
                return

            try:
                result = result_queue.get(timeout=180)
            except queue.Empty:
                self._json(503, {"error": "extract_embedding_timeout"})
                return

            if result.get("ok"):
                self._json(200, {"embedding": result["embedding"]})
                return
            if result.get("error") == "voice_clone_prompt_empty":
                self._json(422, {"error": "voice_clone_prompt_empty"})
                return
            self._json(500, {"error": "extract_embedding_failed"})
            return

        if self.path == "/stop":
            self._json(200, {"stopped": True, "dropped": stop_playback()})
            return

        if self.path == "/volume":
            volume = clamp_volume(body.get("volume"))
            if volume is None:
                self._json(400, {"error": "invalid_volume"})
                return
            set_live_volume(volume)
            self._json(200, {"volume": volume})
            return

        self._json(404, {"error": "not_found"})

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return


def main() -> int:
    global PORT, MAX_QUEUE, MAX_REQUEST_BYTES, MAX_TEXT_CHARS, MAX_EXTRACT_CHARS, QWEN_SPEAKER_EMBEDDING_DIMS, WORK_QUEUE

    if not AUTH_TOKEN:
        log("QWEN_TTS_AUTH_TOKEN is required")
        return 1

    try:
        PORT = parse_int_env("QWEN_TTS_PORT", PORT_ENV, minimum=1, maximum=65535)
        MAX_QUEUE = parse_int_env("QWEN_TTS_MAX_QUEUE", MAX_QUEUE_ENV, minimum=1)
        MAX_REQUEST_BYTES = parse_int_env("QWEN_TTS_MAX_REQUEST_BYTES", MAX_REQUEST_BYTES_ENV, minimum=1)
        MAX_TEXT_CHARS = parse_int_env("QWEN_TTS_MAX_TEXT_CHARS", MAX_TEXT_CHARS_ENV, minimum=1)
        MAX_EXTRACT_CHARS = parse_int_env("QWEN_TTS_MAX_EXTRACT_CHARS", MAX_EXTRACT_CHARS_ENV, minimum=1)
        QWEN_SPEAKER_EMBEDDING_DIMS = parse_int_env(
            "QWEN_TTS_SPEAKER_EMBEDDING_DIMS",
            SPEAKER_EMBEDDING_DIMS_ENV,
            minimum=1,
        )
    except ValueError as exc:
        log(f"invalid env var: {exc}")
        return 1

    WORK_QUEUE = queue.Queue(maxsize=MAX_QUEUE)
    load_model()
    threading.Thread(target=worker, daemon=True).start()
    server = http.server.ThreadingHTTPServer((HOST, PORT), Handler)
    log(f"listening on http://{HOST}:{PORT}  (POST /speak, POST /extract-embedding, POST /stop, POST /volume, GET /health)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("shutting down")
    finally:
        _close_player()
    return 0


if __name__ == "__main__":
    sys.exit(main())
