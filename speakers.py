"""Speaker timelines derived from native transcript labels, without inference."""
from __future__ import annotations

import math


def _range(segment):
    try:
        first, last = float(segment['start']), float(segment['end'])
    except (KeyError, TypeError, ValueError):
        return None
    if not math.isfinite(first) or not math.isfinite(last) or not 0 <= first < last:
        return None
    return first, last


def block_for_segment(payload, segment):
    """Independent Gemini calls cannot establish speaker identity across chunks."""
    if payload.get('method') != 'gemini_transcribe':
        return None
    try:
        size = float(payload.get('chunk_seconds', 0))
    except (TypeError, ValueError):
        return None
    times = _range(segment)
    if not times or not math.isfinite(size) or size <= 0:
        return None
    return int(((times[0] + times[1]) / 2) // size) + 1


def label_for_segment(payload, segment):
    raw = segment.get('speaker')
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 100:
        return None
    raw = raw.strip()
    block = block_for_segment(payload, segment)
    return f'block_{block}/{raw}' if block is not None else raw


def from_transcript(payload):
    """Project the effective transcript to the existing diarization contract."""
    if not payload or not isinstance(payload.get('segments'), list):
        return None
    events, indices, local_indices, blocks = [], {}, {}, set()
    for index, segment in enumerate(payload['segments']):
        if not isinstance(segment, dict) or not str(segment.get('text') or '').strip():
            continue
        label, times = label_for_segment(payload, segment), _range(segment)
        if not label or not times:
            continue
        if label not in indices:
            indices[label] = len(indices)
        block = block_for_segment(payload, segment)
        group = local_indices.setdefault(block, {})
        if label not in group:
            group[label] = len(group) + 1
        display = f'Sprecher {group[label]}'
        if block is not None:
            blocks.add(block)
            display = f'Block {block} · {display}'
        events.append({
            'start': times[0], 'end': times[1], 'label': label,
            'display_label': display, 'speaker_index': indices[label],
            'source_segment_index': index,
        })
    if not events:
        return None
    scoped = bool(blocks)
    return {
        'type': 'timeline', 'method': payload.get('method', 'transcript_speakers'),
        'model': payload.get('model'), 'derived_from': 'whisper_cpp',
        'speaker_scope': 'chunk' if scoped else 'recording',
        'block_count': len(blocks), 'events': events,
        'analysis_note': (
            'Sprecherlabels gelten je Analyseblock. Gleiche Personen können in verschiedenen Blöcken andere Labels erhalten; Namen lassen sich pro Block vergeben.'
            if scoped else 'Sprecherlabels aus dem Transkript; Namen gelten für diese Aufnahme.'
        ),
    }
