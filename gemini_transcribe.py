"""Dedicated Gemini Transcribe API adapter; no local inference or agent CLI."""
from __future__ import annotations

import json
import http.client
import math
import os
from pathlib import Path
import re
import socket
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, HTTPSHandler, build_opener
import wave


def _ipv4_connection(address, timeout, source_address=None):
    """Avoid this Pi's slow IPv6 route; cap all TCP connection attempts together."""
    deadline = time.monotonic() + 15
    last_error = TimeoutError('Gemini connection timed out')
    for family, kind, protocol, _, target in socket.getaddrinfo(address[0], address[1], socket.AF_INET, socket.SOCK_STREAM):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        connection = socket.socket(family, kind, protocol)
        connection.settimeout(min(3, remaining))
        try:
            if source_address:
                connection.bind(source_address)
            connection.connect(target)
            connection.settimeout(timeout)
            return connection
        except OSError as error:
            last_error = error
            connection.close()
    raise last_error


class _GoogleHTTPSConnection(http.client.HTTPSConnection):
    def connect(self):
        self._create_connection = _ipv4_connection
        super().connect()


class _GoogleHTTPSHandler(HTTPSHandler):
    def https_open(self, request):
        return self.do_open(_GoogleHTTPSConnection, request, context=self._context, check_hostname=self._check_hostname)


urlopen = build_opener(_GoogleHTTPSHandler()).open


def seconds(value):
    if isinstance(value, str) and value.endswith('s'):
        value = value[:-1]
    result = float(value)
    if not math.isfinite(result) or result < 0:
        raise ValueError('Ungültiger Zeitstempel der Transkriptions-API.')
    return result


def parse_result(payload, duration):
    if 'status' in payload:
        if payload['status'] != 'completed':
            raise RuntimeError('Gemini hat keine vollständige Transkription geliefert.')
        # Current Interactions API: native word annotations, not model-generated JSON.
        parts = []
        for step in payload.get('steps', []) or payload.get('outputs', []):
            contents = step.get('content', []) if 'content' in step else [step]
            for content in contents:
                if content.get('type') != 'text':
                    continue
                words = [row for row in content.get('annotations', []) if row.get('type') == 'word_info']
                if content.get('text', '').strip() and not words:
                    raise RuntimeError('Gemini lieferte Text ohne angeforderte Wortzeitstempel; keine Zeiten erfinden.')
                for word in words:
                    parts.append({'audioTranscription': {
                        'speakerLabel': word.get('speaker'),
                        'words': [{'word': word['text'], 'startOffset': word['start_offset'], 'endOffset': word['end_offset']}],
                    }})
        # Group all words of each consecutive speaker into one part before sentence splitting.
        # Speaker turns may overlap; the API can emit annotations in turn order.
        parts.sort(key=lambda part: seconds(part['audioTranscription']['words'][0]['startOffset']))
        grouped = []
        for part in parts:
            audio = part['audioTranscription']
            if grouped and grouped[-1]['audioTranscription']['speakerLabel'] == audio['speakerLabel']:
                grouped[-1]['audioTranscription']['words'].extend(audio['words'])
            else:
                grouped.append(part)
        payload = {'candidates': [{'finishReason': 'STOP', 'content': {'parts': grouped}}]}
    candidates = payload.get('candidates', [])
    if not candidates or candidates[0].get('finishReason') != 'STOP':
        raise RuntimeError('Gemini hat keine vollständige Transkription geliefert.')
    parts = candidates[0].get('content', {}).get('parts', [])
    segments, transcript = [], []
    last_start = 0.0
    for part in parts:
        audio = part.get('audioTranscription')
        if not isinstance(audio, dict):
            continue
        text = str(audio.get('text') or '').strip()
        if text:
            transcript.append(text)
        words = audio.get('words', [])
        if text and not words:
            raise RuntimeError('Gemini lieferte Text ohne angeforderte Wortzeitstempel; keine Zeiten erfinden.')
        pending = None
        for word in words:
            start, end = seconds(word['startOffset']), seconds(word['endOffset'])
            token = str(word['word']).strip()
            # The service rounds some short words to an instantaneous offset.
            # Keep them as part of their surrounding spoken segment.
            if not token or start < last_start or start >= duration or not start <= end <= duration + 0.5:
                raise ValueError('Ungültiges Wortsegment der Transkriptions-API.')
            last_start = start
            if pending and (end - pending['start'] > 12 or start - pending['end'] > 1.2):
                segments.append(pending)
                pending = None
            if pending is None:
                pending = {'start': round(start, 3), 'end': round(min(end, duration), 3), 'text': token}
                if audio.get('speakerLabel'):
                    pending['speaker'] = audio['speakerLabel']
            else:
                separator = '' if re.match(r'^[,.;:!?)]', token) else ' '
                pending['text'] += separator + token
                pending['end'] = round(min(end, duration), 3)
            if re.search(r'[.!?]["\u201c\u201d]?$' , token):
                segments.append(pending)
                pending = None
        if pending:
            segments.append(pending)
    if not any('audioTranscription' in part for part in parts):
        raise RuntimeError('Antwort enthält keine Daten des Transkriptionsmodells.')
    for index in range(len(segments) - 1, -1, -1):
        row = segments[index]
        if row['end'] > row['start']:
            continue
        if index > 0 and segments[index - 1].get('speaker') == row.get('speaker'):
            previous = segments[index - 1]
            previous['text'] += ' ' + row['text']
            previous['end'] = max(previous['end'], row['end'])
            del segments[index]
        elif index + 1 < len(segments) and segments[index + 1].get('speaker') == row.get('speaker'):
            following = segments[index + 1]
            following['text'] = row['text'] + ' ' + following['text']
            following['start'] = min(following['start'], row['start'])
            del segments[index]
        else:
            raise RuntimeError('Gemini lieferte ein isoliertes Wort ohne zeitliche Dauer.')
    return {'text': ' '.join(transcript) if transcript else ' '.join(row['text'] for row in segments), 'segments': segments}


class GeminiTranscribeAnalyzer:
    def __init__(self):
        self.model = 'gemini-3.5-transcribe'

    def _open(self, url, key, data=None, headers=None, method='POST'):
        request = Request(url, data=data, headers=headers or {}, method=method)
        try:
            return urlopen(request, timeout=180)
        except HTTPError as exc:
            code = exc.code
            exc.close()
            if code == 429:
                message = 'Gemini-Kontingent erschöpft oder Rate Limit erreicht; kein automatischer Wiederholungsversuch.'
            elif code in (401, 403):
                message = 'Gemini API-Key oder Modellberechtigung ungültig.'
            elif code == 404:
                message = 'Gemini Transcribe ist für diesen API-Zugang nicht verfügbar.'
            else:
                message = 'Gemini-Transkription fehlgeschlagen (HTTP %s).' % code
            raise RuntimeError(message) from None
        except (URLError, TimeoutError):
            raise RuntimeError('Gemini-Transkription: Verbindung fehlgeschlagen oder Zeitlimit überschritten.') from None

    def analyze(self, normalized_path):
        key_file = os.environ.get('AUDIO_WORKBENCH_GEMINI_API_KEY_FILE')
        key = Path(key_file).read_text(encoding='utf-8-sig').strip() if key_file else os.environ.get('GEMINI_API_KEY', '').strip()
        if not key:
            raise RuntimeError('Gemini API-Key fehlt; kein lokaler Modell-Fallback.')
        path = Path(normalized_path)
        if path.stat().st_size > 12 * 1024 * 1024:
            raise ValueError('Gemini-Transkription erwartet Audioblöcke bis 12 MiB.')
        with wave.open(str(path), 'rb') as source:
            duration = source.getnframes() / source.getframerate()
        if not 0 < duration <= 305:
            raise ValueError('Gemini-Transkription erwartet Blöcke bis 305 Sekunden.')
        api = 'https://generativelanguage.googleapis.com'
        headers = {'x-goog-api-key': key, 'Content-Type': 'application/json'}
        upload_headers = {**headers, 'X-Goog-Upload-Protocol': 'resumable',
                          'X-Goog-Upload-Command': 'start',
                          'X-Goog-Upload-Header-Content-Length': str(path.stat().st_size),
                          'X-Goog-Upload-Header-Content-Type': 'audio/wav'}
        with self._open(api + '/upload/v1beta/files', key,
                        json.dumps({'file': {'display_name': 'audio-workbench'}}).encode(), upload_headers) as response:
            upload_url = response.headers.get('x-goog-upload-url', '')
        parsed_url = urlparse(upload_url)
        if parsed_url.scheme != 'https' or not (parsed_url.hostname or '').endswith('.googleapis.com'):
            raise RuntimeError('Gemini lieferte keine gültige Upload-Adresse.')
        uploaded = None
        upload_deleted = False
        try:
            with self._open(upload_url, key, path.read_bytes(), {
                'Content-Type': 'audio/wav', 'X-Goog-Upload-Offset': '0',
                'X-Goog-Upload-Command': 'upload, finalize',
            }) as response:
                uploaded = json.load(response)['file']
            payload = {
                'model': self.model,
                'input': [{'type': 'audio', 'uri': uploaded['uri'], 'mime_type': 'audio/wav'}],
                'generation_config': {'transcription_config': {
                    'language_codes': [], 'mode': {'type': 'verbatim',
                        'timestamp_granularities': ['word'], 'diarization_mode': 'speaker'},
                }},
            }
            with self._open(api + '/v1beta/interactions', key, json.dumps(payload).encode(), headers) as response:
                result = json.load(response)
        finally:
            if uploaded and re.fullmatch(r'files/[A-Za-z0-9_-]+', uploaded.get('name', '')):
                try:
                    with self._open(api + '/v1beta/' + uploaded['name'], key, headers={'x-goog-api-key': key}, method='DELETE'):
                        upload_deleted = True
                except RuntimeError:
                    pass
        parsed = parse_result(result, duration)
        return {
            'type': 'transcript', 'method': 'gemini_transcribe', 'model': self.model,
            'language': 'auto', **parsed, 'temporary_upload_deleted': upload_deleted,
            'analysis_note': 'Gemini Transcribe API; Wortzeitstempel zu Sprechabschnitten gruppiert, Sprecherlabels vom Transkriptionsmodell.',
        }
