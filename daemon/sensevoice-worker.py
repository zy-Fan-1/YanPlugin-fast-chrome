#!/usr/bin/env python3
"""Offline SenseVoiceSmall + Silero VAD microphone worker for Fast Chrome.

Communicates via UTF-8 JSON lines over stdout (and accepts control commands on stdin).
Uses `sherpa-onnx` + `sounddevice` + `numpy`. Never downloads anything at runtime.
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import sys
import threading
import time
from pathlib import Path

import numpy as np
import sherpa_onnx
import sounddevice as sd

SAMPLE_RATE = 16000
FRAME_SAMPLES = 512  # 32ms @ 16kHz (required by Silero VAD)
DEFAULT_MODEL_SUBDIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"


def emit(obj: dict) -> None:
    line = json.dumps(obj, ensure_ascii=False)
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def resolve_paths(model_dir_arg: str | None) -> tuple[Path, Path, Path]:
    base = Path(model_dir_arg) if model_dir_arg else (Path.home() / ".fast-chrome" / "models")
    sv_dir = base / DEFAULT_MODEL_SUBDIR
    model_path = sv_dir / "model.int8.onnx"
    if not model_path.is_file():
        model_path = sv_dir / "model.onnx"
    tokens_path = sv_dir / "tokens.txt"
    vad_path = base / "silero_vad.onnx"
    return model_path, tokens_path, vad_path


def normalize_lang(raw: str) -> str:
    s = (raw or "").strip().lower()
    if s.startswith("en"):
        return "en"
    if s.startswith("zh"):
        # SenseVoice "auto" handles Chinese + English mixed commands best
        return "auto"
    return "auto"


def clean_text(text: str) -> str:
    s = (text or "").strip()
    # Strip any residual SenseVoice special tags just in case
    while s.startswith("<|") and "|>" in s:
        end = s.find("|>")
        s = s[end + 2 :].strip()
    return s


def create_recognizer(model_path: Path, tokens_path: Path, lang: str) -> sherpa_onnx.OfflineRecognizer:
    threads = max(2, min(4, os.cpu_count() or 4))
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_path),
        tokens=str(tokens_path),
        language=normalize_lang(lang),
        use_itn=True,
        num_threads=threads,
        provider="cpu",
    )


def create_vad(vad_path: Path) -> sherpa_onnx.VoiceActivityDetector:
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = str(vad_path)
    cfg.silero_vad.threshold = 0.48
    cfg.silero_vad.min_silence_duration = 0.55
    cfg.silero_vad.min_speech_duration = 0.18
    cfg.silero_vad.max_speech_duration = 16.0
    cfg.sample_rate = SAMPLE_RATE
    return sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=30)


def decode_segment(recognizer: sherpa_onnx.OfflineRecognizer, samples: np.ndarray) -> str:
    if samples.size < int(SAMPLE_RATE * 0.2):
        return ""
    stream = recognizer.create_stream()
    stream.accept_waveform(SAMPLE_RATE, samples.astype(np.float32, copy=False))
    recognizer.decode_stream(stream)
    return clean_text(stream.result.text)


def run_capture(recognizer: sherpa_onnx.OfflineRecognizer, vad_path: Path, lang: str) -> None:
    vad = create_vad(vad_path)
    audio_q: queue.Queue[np.ndarray] = queue.Queue(maxsize=200)
    stop_evt = threading.Event()

    def stdin_watcher() -> None:
        try:
            for line in sys.stdin:
                s = line.strip().lower()
                if s in ("stop", "quit", "exit"):
                    stop_evt.set()
                    break
                if s.startswith("{"):
                    try:
                        cmd = json.loads(s)
                        if cmd.get("cmd") in ("stop", "quit"):
                            stop_evt.set()
                            break
                    except Exception:
                        pass
        except Exception:
            pass

    threading.Thread(target=stdin_watcher, daemon=True).start()

    last_level_ts = 0.0
    last_level_val = -1
    last_partial_ts = 0.0
    in_speech = False
    pending_buf = np.zeros(0, dtype=np.float32)
    active_samples: list[np.ndarray] = []
    decode_lock = threading.Lock()
    partial_busy = threading.Event()

    def run_partial_decode(snapshot: np.ndarray) -> None:
        try:
            with decode_lock:
                text = decode_segment(recognizer, snapshot)
            if text and not stop_evt.is_set():
                emit({"type": "interim", "text": text})
        except Exception:
            pass
        finally:
            partial_busy.clear()

    def callback(indata, frames, time_info, status):  # noqa: ARG001
        if stop_evt.is_set():
            return
        mono = indata[:, 0].copy()
        try:
            audio_q.put_nowait(mono)
        except queue.Full:
            pass

    try:
        with sd.InputStream(
            samplerate=SAMPLE_RATE,
            channels=1,
            dtype="float32",
            blocksize=FRAME_SAMPLES,
            callback=callback,
        ):
            emit({
                "type": "ready",
                "lang": lang,
                "engine": "SenseVoiceSmall (int8 ONNX)",
            })

            while not stop_evt.is_set():
                try:
                    chunk = audio_q.get(timeout=0.06)
                except queue.Empty:
                    continue

                # Compute RMS level (0..100) for capsule wave animation
                now = time.monotonic()
                rms = float(np.sqrt(np.mean(chunk * chunk))) if chunk.size else 0.0
                lvl = int(min(100, round(rms * 380.0)))
                if (now - last_level_ts >= 0.09) or (lvl >= 10 and last_level_val < 10):
                    last_level_ts = now
                    last_level_val = lvl
                    emit({"type": "level", "level": lvl})

                pending_buf = np.concatenate((pending_buf, chunk))
                while pending_buf.size >= FRAME_SAMPLES:
                    frame = pending_buf[:FRAME_SAMPLES]
                    pending_buf = pending_buf[FRAME_SAMPLES:]
                    vad.accept_waveform(frame)
                    if in_speech:
                        active_samples.append(frame)

                detected = vad.is_speech_detected()
                if detected and not in_speech:
                    in_speech = True
                    active_samples = []
                    last_partial_ts = now
                    emit({"type": "interim", "text": "正在识别…"})
                elif not detected and in_speech:
                    in_speech = False
                    active_samples = []

                # Live streaming preview while speaking (throttled, non-blocking)
                if in_speech and active_samples and (now - last_partial_ts >= 0.65) and not partial_busy.is_set():
                    total_len = sum(a.size for a in active_samples)
                    if total_len >= int(SAMPLE_RATE * 0.45):
                        last_partial_ts = now
                        partial_busy.set()
                        snap = np.concatenate(active_samples)[-int(SAMPLE_RATE * 10):]
                        threading.Thread(target=run_partial_decode, args=(snap,), daemon=True).start()

                while not vad.empty():
                    seg = np.asarray(vad.front.samples, dtype=np.float32)
                    vad.pop()
                    with decode_lock:
                        text = decode_segment(recognizer, seg)
                    if text:
                        emit({"type": "final", "text": text, "confidence": 0.99})
                    else:
                        emit({"type": "interim", "text": ""})
    except Exception as exc:
        emit({"type": "error", "message": f"麦克风监听失败: {exc}"})
        return

    # Flush any tail speech segment when stopped manually
    try:
        vad.flush()
        while not vad.empty():
            seg = np.asarray(vad.front.samples, dtype=np.float32)
            vad.pop()
            with decode_lock:
                text = decode_segment(recognizer, seg)
            if text:
                emit({"type": "final", "text": text, "confidence": 0.99})
    except Exception:
        pass


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

    parser = argparse.ArgumentParser()
    parser.add_argument("--lang", default="zh-CN")
    parser.add_argument("--model-dir", default=None)
    parser.add_argument("--test-wav", default=None)
    args = parser.parse_args()

    model_path, tokens_path, vad_path = resolve_paths(args.model_dir)
    if not model_path.is_file() or not tokens_path.is_file():
        emit({"type": "error", "message": f"未找到 SenseVoice 模型文件: {model_path}"})
        return 1
    if not vad_path.is_file():
        emit({"type": "error", "message": f"未找到 Silero VAD 模型文件: {vad_path}"})
        return 1

    try:
        recognizer = create_recognizer(model_path, tokens_path, args.lang)
    except Exception as exc:
        emit({"type": "error", "message": f"SenseVoice 模型加载失败: {exc}"})
        return 1

    if args.test_wav:
        import wave

        with wave.open(args.test_wav, "rb") as wf:
            raw = wf.readframes(wf.getnframes())
            samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        t0 = time.perf_counter()
        text = decode_segment(recognizer, samples)
        ms = int((time.perf_counter() - t0) * 1000)
        emit({"type": "test", "text": text, "ms": ms})
        return 0

    run_capture(recognizer, vad_path, args.lang)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
