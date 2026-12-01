"""User-reviewed transcripts and speaker names, separate from analyzer results."""

from __future__ import annotations

import hashlib
import json
from typing import Any

import library
import speakers


def transcript_state(conn: Any, recording_id: str) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """Return the effective transcript and public metadata about any review."""
    generated = conn.execute(
        "SELECT payload_json FROM results WHERE recording_id=? AND analyzer_id='whisper_cpp'",
        (recording_id,),
    ).fetchone()
    review = conn.execute(
        "SELECT payload_json,source_hash,updated_at FROM transcript_reviews WHERE recording_id=?",
        (recording_id,),
    ).fetchone()
    if review:
        payload = json.loads(review["payload_json"])
        return payload, {
            "payload": payload,
            "updated_at": review["updated_at"],
            "newer_generated_result": bool(generated and _digest(generated["payload_json"]) != review["source_hash"]),
        }
    return (json.loads(generated["payload_json"]), None) if generated else (None, None)


def edit_segment(conn: Any, recording_id: str, body: object, timestamp: str) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise ValueError("Ungültige Transkriptkorrektur.")
    index, text = body.get("index"), body.get("text")
    if isinstance(index, bool) or not isinstance(index, int) or index < 0:
        raise ValueError("Ungültiger Segmentindex.")
    if not isinstance(text, str) or len(text) > 4000:
        raise ValueError("Der Segmenttext darf höchstens 4000 Zeichen enthalten.")

    generated = conn.execute(
        "SELECT payload_json FROM results WHERE recording_id=? AND analyzer_id='whisper_cpp'",
        (recording_id,),
    ).fetchone()
    review = conn.execute(
        "SELECT payload_json,source_hash FROM transcript_reviews WHERE recording_id=?",
        (recording_id,),
    ).fetchone()
    if not review and not generated:
        raise LookupError("Für diese Aufnahme liegt noch kein Transkript vor.")
    payload = json.loads(review["payload_json"] if review else generated["payload_json"])
    segments = payload.get("segments")
    if not isinstance(segments, list) or index >= len(segments) or not isinstance(segments[index], dict):
        raise ValueError("Transkriptsegment nicht gefunden.")
    segments[index]["text"] = text.strip()
    payload["text"] = " ".join(str(segment.get("text") or "").strip() for segment in segments).strip()
    source_hash = review["source_hash"] if review else _digest(generated["payload_json"])
    conn.execute(
        """INSERT INTO transcript_reviews(recording_id,payload_json,source_hash,updated_at)
           VALUES(?,?,?,?) ON CONFLICT(recording_id) DO UPDATE SET
           payload_json=excluded.payload_json,updated_at=excluded.updated_at""",
        (recording_id, json.dumps(payload, ensure_ascii=False), source_hash, timestamp),
    )
    library.index_result(conn, recording_id, "whisper_cpp", payload)
    return {"index": index, "text": segments[index]["text"], "updated_at": timestamp}


def diarization_state(conn: Any, recording_id: str, transcript: dict | None = None) -> dict | None:
    """Use native speaker labels from the effective transcript before legacy analysis."""
    if transcript is None:
        transcript, _ = transcript_state(conn, recording_id)
    native = speakers.from_transcript(transcript)
    if native is not None:
        return native
    row = conn.execute(
        "SELECT payload_json FROM results WHERE recording_id=? AND analyzer_id='diarization'",
        (recording_id,),
    ).fetchone()
    return json.loads(row['payload_json']) if row else None


def speaker_names(conn: Any, recording_id: str) -> dict[str, str]:
    return {
        row["speaker_label"]: row["friendly_name"]
        for row in conn.execute(
            "SELECT speaker_label,friendly_name FROM speaker_names WHERE recording_id=? ORDER BY speaker_label",
            (recording_id,),
        )
    }


def save_speaker_name(conn: Any, recording_id: str, body: object, timestamp: str) -> dict[str, str]:
    if not isinstance(body, dict):
        raise ValueError("Ungültiger Sprechername.")
    label, name = body.get("label"), body.get("name")
    if not isinstance(label, str) or not label or len(label) > 128:
        raise ValueError("Ungültiges Sprecherlabel.")
    if not isinstance(name, str) or len(name) > 80:
        raise ValueError("Der Sprechername darf höchstens 80 Zeichen enthalten.")
    generated = diarization_state(conn, recording_id)
    previous = conn.execute(
        "SELECT 1 FROM speaker_names WHERE recording_id=? AND speaker_label=?",
        (recording_id, label),
    ).fetchone()
    if not generated and not previous:
        raise LookupError("Für diese Aufnahme liegen noch keine Sprechersegmente vor.")
    events = (generated.get("events") or []) if generated else []
    if not previous and not any(isinstance(event, dict) and event.get("label") == label for event in events):
        raise ValueError("Sprecherlabel nicht gefunden.")
    name = name.strip()
    if name:
        conn.execute(
            """INSERT INTO speaker_names(recording_id,speaker_label,friendly_name,updated_at)
               VALUES(?,?,?,?) ON CONFLICT(recording_id,speaker_label) DO UPDATE SET
               friendly_name=excluded.friendly_name,updated_at=excluded.updated_at""",
            (recording_id, label, name, timestamp),
        )
    else:
        conn.execute(
            "DELETE FROM speaker_names WHERE recording_id=? AND speaker_label=?",
            (recording_id, label),
        )
    return speaker_names(conn, recording_id)


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()
