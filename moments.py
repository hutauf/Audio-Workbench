"""Persistent recording moments and exports from existing analysis results."""

from __future__ import annotations

import math
import struct
import wave
from pathlib import Path

import speakers


def validate_range(start: object, end: object, duration: float) -> tuple[float, float]:
    """Validate a nonempty range against the normalized recording duration."""
    try:
        if isinstance(start, bool) or isinstance(end, bool):
            raise ValueError
        first, last = float(start), float(end)
    except (TypeError, ValueError) as exc:
        raise ValueError("Start und Ende müssen gültige Sekundenwerte sein.") from exc
    if not all(math.isfinite(value) for value in (first, last, duration)):
        raise ValueError("Start und Ende müssen endlich sein.")
    if first < 0 or last <= first or last > duration + 0.001:
        raise ValueError("Der Bereich muss innerhalb der Aufnahme liegen und länger als null sein.")
    return first, min(last, duration)


def validate_bookmark(body: object, duration: float) -> tuple[float, float, str]:
    if not isinstance(body, dict):
        raise ValueError("Ungültige Merkliste-Anfrage.")
    start, end = validate_range(body.get("start"), body.get("end"), duration)
    note = body.get("note", "")
    if not isinstance(note, str) or len(note) > 2000:
        raise ValueError("Die Notiz darf höchstens 2000 Zeichen enthalten.")
    return start, end, note.strip()


def subtitle_time(seconds: float, separator: str) -> str:
    milliseconds = max(0, round(seconds * 1000))
    hours, milliseconds = divmod(milliseconds, 3_600_000)
    minutes, milliseconds = divmod(milliseconds, 60_000)
    whole_seconds, milliseconds = divmod(milliseconds, 1000)
    return f"{hours:02}:{minutes:02}:{whole_seconds:02}{separator}{milliseconds:03}"


def transcript_export(payload: dict, fmt: str, selected: tuple[float, float] | None = None,
                      speaker_events: list[dict] | None = None,
                      speaker_names: dict[str, str] | None = None) -> str:
    if fmt not in ("txt", "srt", "vtt"):
        raise ValueError("Unbekanntes Transkriptformat.")
    segments = payload.get("segments") or []
    if not isinstance(segments, list):
        raise ValueError("Das Transkript enthält keine gültigen Segmente.")
    if not segments:
        if fmt == "txt" and selected is None and isinstance(payload.get("text"), str) and payload["text"].strip():
            return payload["text"].strip() + "\n"
        raise ValueError("Für diesen Export fehlen zeitbezogene Transkriptsegmente.")

    rows: list[tuple[float, float, str]] = []
    for segment in segments:
        if not isinstance(segment, dict):
            continue
        try:
            first, last = float(segment["start"]), float(segment["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if not math.isfinite(first) or not math.isfinite(last) or last <= first:
            continue
        content = str(segment.get("text") or "").strip()
        if not content:
            continue
        if speaker_names:
            # Native labels own their segments, even when another voice overlaps them.
            best_label = speakers.label_for_segment(payload, segment)
            best_overlap = 0.0
            for event in (() if best_label else speaker_events or []):
                if not isinstance(event, dict):
                    continue
                try:
                    overlap = max(0.0, min(last, float(event["end"])) - max(first, float(event["start"])))
                except (KeyError, TypeError, ValueError):
                    continue
                if overlap > best_overlap:
                    best_label, best_overlap = event.get("label"), overlap
            name = speaker_names.get(best_label, "")
            if name:
                content = f"{name}: {content}"
        if selected:
            if last <= selected[0] or first >= selected[1]:
                continue
            first = max(first, selected[0]) - selected[0]
            last = min(last, selected[1]) - selected[0]
        rows.append((first, last, content))

    if selected and not rows:
        raise ValueError("Im ausgewählten Bereich gibt es keine Transkriptsegmente.")

    if fmt == "txt":
        return "\n".join(text for _, _, text in rows) + ("\n" if rows else "")
    separator = "," if fmt == "srt" else "."
    blocks = []
    for index, (first, last, content) in enumerate(rows, 1):
        cue = f"{subtitle_time(first, separator)} --> {subtitle_time(last, separator)}\n{content}"
        blocks.append(f"{index}\n{cue}" if fmt == "srt" else cue)
    prefix = "WEBVTT\n\n" if fmt == "vtt" else ""
    return prefix + "\n\n".join(blocks) + ("\n" if blocks else "")


def clip_headers(path: Path, start: float, end: float) -> tuple[bytes, int, int, int]:
    """Return a standalone WAV header and the PCM frame interval to stream."""
    with wave.open(str(path), "rb") as source:
        rate = source.getframerate()
        frame_count = source.getnframes()
        first = min(frame_count, max(0, round(start * rate)))
        last = min(frame_count, max(0, round(end * rate)))
        if last <= first:
            raise ValueError("Der ausgewählte Audiobereich ist zu kurz.")
        frame_size = source.getnchannels() * source.getsampwidth()
        payload_bytes = (last - first) * frame_size
        if source.getcomptype() != "NONE" or payload_bytes > 0xFFFFFFFF - 36:
            raise ValueError("Der ausgewählte WAV-Clip kann nicht exportiert werden.")
        header = struct.pack(
            "<4sI4s4sIHHIIHH4sI",
            b"RIFF", 36 + payload_bytes, b"WAVE", b"fmt ", 16, 1,
            source.getnchannels(), rate, rate * frame_size, frame_size,
            source.getsampwidth() * 8, b"data", payload_bytes,
        )
    return header, first, last, frame_size
