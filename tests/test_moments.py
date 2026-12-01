import io
import json
import tempfile
import threading
import unittest
import wave
from array import array
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import server


class MomentWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.old_data, self.old_db = server.DATA_DIR, server.DB_PATH
        server.DATA_DIR = Path(self.temp.name)
        server.DB_PATH = server.DATA_DIR / 'test.sqlite3'
        server.init_db()
        self.recording_id = 'a' * 32
        self.other_id = 'b' * 32
        self.audio_path = server.DATA_DIR / 'recording.wav'
        self.samples = array('h', [i % 2000 - 1000 for i in range(16000 * 4)])
        with wave.open(str(self.audio_path), 'wb') as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(16000)
            output.writeframes(self.samples.tobytes())
        with server.connect_db() as conn:
            conn.executemany(
                "INSERT INTO recordings(id,original_name,original_path,normalized_path,duration,size_bytes,created_at,status) VALUES(?,?,?,?,?,?,?,?)",
                [(rid, 'example.wav', str(self.audio_path), str(self.audio_path), 4, self.audio_path.stat().st_size, '2026-09-29T00:00:00Z', 'ready')
                 for rid in (self.recording_id, self.other_id)],
            )
        server.save_result(self.recording_id, 'whisper_cpp', {
            'type': 'transcript',
            'segments': [
                {'start': 0, 'end': 1, 'text': 'Erster Satz'},
                {'start': 1, 'end': 2, 'text': 'Zweiter Satz'},
                {'start': 3, 'end': 4, 'text': 'Später'},
            ],
        })
        self.http = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()
        server.DATA_DIR, server.DB_PATH = self.old_data, self.old_db
        self.temp.cleanup()

    def request(self, path, method='GET', body=None):
        data = None if body is None else (json.dumps(body).encode('utf-8') if not isinstance(body, bytes) else body)
        request = Request(
            f'http://127.0.0.1:{self.http.server_port}{path}',
            data=data,
            headers={'Content-Type': 'application/json'} if data is not None else {},
            method=method,
        )
        try:
            with urlopen(request, timeout=10) as response:
                return response.status, dict(response.headers), response.read()
        except HTTPError as error:
            with error:
                return error.code, dict(error.headers), error.read()

    def test_bookmark_create_edit_delete_and_restart(self):
        base = f'/api/recordings/{self.recording_id}/bookmarks'
        self.assertEqual(json.loads(self.request(f'/api/recordings/{self.recording_id}')[2])['bookmarks'], [])
        code, _, body = self.request(base, 'POST', {'start': 0.5, 'end': 1.5, 'note': '  important  '})
        self.assertEqual(code, 201)
        saved = json.loads(body)
        self.assertEqual(saved['note'], 'important')
        self.assertEqual(json.loads(self.request(base)[2])[0]['id'], saved['id'])
        server.init_db()  # schema upgrade/restart must preserve bookmarks
        self.assertEqual(json.loads(self.request(f'/api/recordings/{self.recording_id}')[2])['bookmarks'][0]['id'], saved['id'])
        server.save_result(self.recording_id, 'whisper_cpp', {'type': 'transcript', 'segments': []})
        self.assertEqual(json.loads(self.request(base)[2])[0]['note'], 'important')

        item_url = f'{base}/{saved["id"]}'
        self.assertEqual(self.request(f'/api/recordings/{self.other_id}/bookmarks/{saved["id"]}', 'PUT',
                                      {'start': 0, 'end': 1, 'note': 'wrong owner'})[0], 404)
        code, _, body = self.request(item_url, 'PUT', {'start': 1, 'end': 2, 'note': 'revised'})
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(body)['start'], 1)
        self.assertEqual(json.loads(self.request(base)[2])[0]['note'], 'revised')
        self.assertEqual(self.request(item_url, 'DELETE')[0], 200)
        self.assertEqual(json.loads(self.request(base)[2]), [])
        self.assertEqual(self.request(item_url, 'DELETE')[0], 404)

    def test_rejects_invalid_ranges_and_notes(self):
        base = f'/api/recordings/{self.recording_id}/bookmarks'
        for body in (
            {'start': -1, 'end': 1}, {'start': 2, 'end': 2}, {'start': 1, 'end': 5},
            {'start': 'nan', 'end': 2}, {'start': 0, 'end': 1, 'note': 'x' * 2001},
        ):
            self.assertEqual(self.request(base, 'POST', body)[0], 400)
        self.assertEqual(self.request(base, 'POST', b'{bad json')[0], 400)
        self.assertEqual(json.loads(self.request(base)[2]), [])
        self.assertEqual(self.request(f'/api/recordings/{self.recording_id}/clip?start=2&end=1')[0], 400)
        self.assertEqual(self.request(f'/api/recordings/{self.recording_id}/transcript?start=0.5')[0], 400)

    def test_full_and_selected_transcript_exports(self):
        base = f'/api/recordings/{self.recording_id}/transcript'
        code, headers, body = self.request(base + '?format=txt')
        self.assertEqual(code, 200)
        self.assertIn('attachment', headers['Content-Disposition'])
        self.assertEqual(body.decode(), 'Erster Satz\nZweiter Satz\nSpäter\n')
        code, _, body = self.request(base + '?format=srt&start=0.5&end=1.5')
        self.assertEqual(code, 200)
        self.assertEqual(body.decode(),
                         '1\n00:00:00,000 --> 00:00:00,500\nErster Satz\n\n'
                         '2\n00:00:00,500 --> 00:00:01,000\nZweiter Satz\n')
        code, headers, body = self.request(base + '?format=vtt&start=0.5&end=1.5')
        self.assertEqual(code, 200)
        self.assertTrue(headers['Content-Type'].startswith('text/vtt'))
        self.assertEqual(body.decode(),
                         'WEBVTT\n\n00:00:00.000 --> 00:00:00.500\nErster Satz\n\n'
                         '00:00:00.500 --> 00:00:01.000\nZweiter Satz\n')
        self.assertEqual(self.request(base + '?format=xml')[0], 400)
        self.assertEqual(self.request(base + '?format=srt&start=2.1&end=2.9')[0], 400)
        self.assertEqual(self.request(f'/api/recordings/{self.other_id}/transcript')[0], 409)

    def test_clip_is_exact_standalone_wav(self):
        code, headers, body = self.request(f'/api/recordings/{self.recording_id}/clip?start=0.5&end=1.25')
        self.assertEqual(code, 200)
        self.assertEqual(int(headers['Content-Length']), len(body))
        self.assertIn('attachment', headers['Content-Disposition'])
        with wave.open(io.BytesIO(body), 'rb') as clip:
            self.assertEqual((clip.getframerate(), clip.getnchannels(), clip.getsampwidth()), (16000, 1, 2))
            self.assertEqual(clip.getnframes(), 12000)
            self.assertEqual(clip.readframes(12000), self.samples[8000:20000].tobytes())


if __name__ == '__main__':
    unittest.main()
