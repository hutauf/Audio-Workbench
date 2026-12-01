"""Regression coverage for native speakers without a separate inference job."""
import copy
import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.request import Request, urlopen
from unittest.mock import patch

import server
import speakers


def native_transcript():
    return {
        'type': 'transcript', 'method': 'gemini_transcribe', 'model': 'gemini-3.5-transcribe',
        'segments': [
            {'start': 0, 'end': 3, 'text': 'Guten Morgen.', 'speaker': 'spk:0'},
            {'start': 1, 'end': 2, 'text': 'Hallo!', 'speaker': 'spk:1'},
        ],
    }


class SpeakerProjectionTests(unittest.TestCase):
    def test_native_events_keep_segment_ownership_and_source_unchanged(self):
        payload = native_transcript()
        before = copy.deepcopy(payload)
        timeline = speakers.from_transcript(payload)
        self.assertEqual([e['source_segment_index'] for e in timeline['events']], [0, 1])
        self.assertEqual([e['label'] for e in timeline['events']], ['spk:0', 'spk:1'])
        self.assertEqual([e['speaker_index'] for e in timeline['events']], [0, 1])
        self.assertEqual(timeline['derived_from'], 'whisper_cpp')
        self.assertEqual(payload, before)

    def test_independent_chunks_cannot_share_identity_by_label_number(self):
        payload = native_transcript()
        payload['chunk_seconds'] = 300
        payload['segments'].append({'start': 300, 'end': 302, 'text': 'Andere Stimme.', 'speaker': 'spk:0'})
        timeline = speakers.from_transcript(payload)
        self.assertEqual(timeline['speaker_scope'], 'chunk')
        self.assertEqual(timeline['block_count'], 2)
        self.assertEqual([e['label'] for e in timeline['events']], ['block_1/spk:0', 'block_1/spk:1', 'block_2/spk:0'])

    def test_empty_corrections_and_invalid_timing_do_not_create_speakers(self):
        payload = native_transcript()
        payload['segments'][0]['text'] = ''
        payload['segments'][1]['end'] = float('nan')
        self.assertIsNone(speakers.from_transcript(payload))


class NativeSpeakerWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.previous = server.DATA_DIR, server.DB_PATH
        server.DATA_DIR = Path(self.temp.name)
        server.DB_PATH = server.DATA_DIR / 'workbench.sqlite3'
        server.init_db()
        self.rid = 'a' * 32
        with server.connect_db() as conn:
            conn.execute('INSERT INTO recordings(id,original_name,original_path,duration,size_bytes,created_at,status) VALUES(?,?,?,?,?,?,?)',
                         (self.rid, 'conversation.wav', 'unused', 400, 1, '2026-10-25T00:00:00Z', 'ready'))
        server.save_result(self.rid, 'whisper_cpp', native_transcript())
        # This old analysis must remain stored while the effective native labels take priority.
        server.save_result(self.rid, 'diarization', {'type': 'timeline', 'events': [
            {'start': 0, 'end': 4, 'label': 'LEGACY', 'speaker_index': 0},
        ]})
        self.http = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()
        server.DATA_DIR, server.DB_PATH = self.previous
        self.temp.cleanup()

    def request(self, suffix='', body=None):
        data = json.dumps(body).encode() if body is not None else None
        request = Request(f'http://127.0.0.1:{self.http.server_port}/api/recordings/{self.rid}' + suffix,
                          data=data, headers={'Content-Type': 'application/json'}, method='PUT' if data else 'GET')
        with urlopen(request, timeout=5) as response:
            return response.read()

    def detail(self):
        return json.loads(self.request())

    def test_existing_recording_get_is_read_only_and_never_calls_api(self):
        with server.connect_db() as conn:
            before = list(conn.execute('SELECT * FROM results').fetchall())
        with patch('gemini_transcribe.urlopen', side_effect=AssertionError('No inference on GET')):
            detail = self.detail()
        diarization = next(r['payload'] for r in detail['results'] if r['analyzer_id'] == 'diarization')
        self.assertEqual([e['label'] for e in diarization['events']], ['spk:0', 'spk:1'])
        job = next(j for j in detail['jobs'] if j['analyzer_id'] == 'diarization')
        self.assertEqual((job['status'], job['derived_from']), ('done', 'whisper_cpp'))
        with server.connect_db() as conn:
            self.assertEqual([tuple(r) for r in conn.execute('SELECT * FROM results')], [tuple(r) for r in before])
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM jobs').fetchone()[0], 0)

    def test_names_corrections_and_exports_use_native_owner_during_overlap(self):
        for label, name in [('spk:0', 'Alice'), ('spk:1', 'Bob')]:
            self.request('/speaker-names', {'label': label, 'name': name})
        self.assertEqual(self.request('/transcript?format=txt').decode(), 'Alice: Guten Morgen.\nBob: Hallo!\n')
        self.assertIn('Bob: Hallo!', self.request('/transcript?format=srt').decode())
        self.assertIn('Bob: Hallo!', self.request('/transcript?format=vtt').decode())
        self.request('/transcript/edit', {'index': 1, 'text': 'Korrigiert!'})
        server.init_db()
        self.assertEqual(self.detail()['speaker_names'], {'spk:0': 'Alice', 'spk:1': 'Bob'})
        self.assertIn('Bob: Korrigiert!', self.request('/transcript?format=txt').decode())
        generated = next(r['payload'] for r in self.detail()['results'] if r['analyzer_id'] == 'whisper_cpp')
        self.assertEqual(generated['segments'][1]['text'], 'Hallo!')
        # A newer result must not relabel a corrected transcript that remains active.
        newer = native_transcript()
        newer['segments'][1]['speaker'] = 'new-speaker'
        server.save_result(self.rid, 'whisper_cpp', newer)
        detail = self.detail()
        self.assertTrue(detail['transcript_review']['newer_generated_result'])
        timeline = next(r['payload'] for r in detail['results'] if r['analyzer_id'] == 'diarization')
        self.assertEqual(timeline['events'][1]['label'], 'spk:1')

    def test_chunk_names_remain_separate_in_exports(self):
        payload = native_transcript()
        payload['chunk_seconds'] = 300
        payload['segments'].append({'start': 300, 'end': 302, 'text': 'Später.', 'speaker': 'spk:0'})
        server.save_result(self.rid, 'whisper_cpp', payload)
        self.request('/speaker-names', {'label': 'block_1/spk:0', 'name': 'Alice'})
        self.request('/speaker-names', {'label': 'block_2/spk:0', 'name': 'Carol'})
        text = self.request('/transcript?format=txt').decode()
        self.assertIn('Alice: Guten Morgen.', text)
        self.assertIn('Carol: Später.', text)


if __name__ == '__main__':
    unittest.main()
