"""HTTP coverage for the user review layer and analyzer reruns."""

import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import server


class ReviewWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.old_data, self.old_db = server.DATA_DIR, server.DB_PATH
        server.DATA_DIR = Path(self.temp.name)
        server.DB_PATH = server.DATA_DIR / "workbench.sqlite3"
        server.init_db()
        self.recording_id = "a" * 32
        self.other_id = "b" * 32
        with server.connect_db() as conn:
            conn.executemany(
                """INSERT INTO recordings(id,original_name,original_path,duration,size_bytes,created_at,status)
                   VALUES(?,?,?,?,?,?,?)""",
                [(rid, "conversation.wav", "unused.wav", 4, 1, "2026-09-30T00:00:00Z", "ready")
                 for rid in (self.recording_id, self.other_id)],
            )
        server.save_result(self.recording_id, "whisper_cpp", {
            "type": "transcript", "text": "wrong words Second line", "language": "en",
            "segments": [
                {"start": 0, "end": 1, "text": "wrong words"},
                {"start": 1, "end": 2, "text": "Second line"},
            ],
        })
        server.save_result(self.recording_id, "diarization", {
            "type": "timeline", "events": [
                {"start": 0, "end": 1, "label": "SPEAKER_00", "speaker_index": 0},
                {"start": 1, "end": 2, "label": "SPEAKER_01", "speaker_index": 1},
            ],
        })
        self.http = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()
        server.DATA_DIR, server.DB_PATH = self.old_data, self.old_db
        self.temp.cleanup()

    def request(self, path, method="GET", body=None):
        data = None if body is None else (json.dumps(body).encode("utf-8") if not isinstance(body, bytes) else body)
        request = Request(
            f"http://127.0.0.1:{self.http.server_port}{path}", data=data,
            headers={"Content-Type": "application/json"} if data is not None else {}, method=method,
        )
        try:
            with urlopen(request, timeout=10) as response:
                return response.status, response.read()
        except HTTPError as error:
            with error:
                return error.code, error.read()

    def detail(self):
        return json.loads(self.request(f"/api/recordings/{self.recording_id}")[1])

    def test_corrections_drive_export_and_search_without_changing_generated_result(self):
        base = f"/api/recordings/{self.recording_id}"
        self.assertIsNone(self.detail()["transcript_review"])
        code, body = self.request(base + "/transcript/edit", "PUT", {"index": 0, "text": "  corrected words  "})
        self.assertEqual(code, 200, body)
        self.assertEqual(json.loads(body)["text"], "corrected words")
        detail = self.detail()
        self.assertEqual(detail["transcript_review"]["payload"]["text"], "corrected words Second line")
        self.assertEqual(detail["transcript_review"]["payload"]["segments"][0]["text"], "corrected words")
        self.assertEqual(next(r for r in detail["results"] if r["analyzer_id"] == "whisper_cpp")["payload"]["segments"][0]["text"], "wrong words")
        self.assertEqual(self.request(base + "/transcript?format=txt")[1].decode(), "corrected words\nSecond line\n")
        self.assertIn("corrected words", self.request(base + "/transcript?format=srt")[1].decode())
        self.assertIn("corrected words", self.request(base + "/transcript?format=vtt")[1].decode())
        self.assertEqual(json.loads(self.request("/api/recordings?q=corrected&source=transcript")[1])["total"], 1)
        self.assertEqual(json.loads(self.request("/api/recordings?q=wrong&source=transcript")[1])["total"], 0)

        server.save_result(self.recording_id, "whisper_cpp", {
            "type": "transcript", "segments": [{"start": 0, "end": 3, "text": "brand new model output"}],
        })
        detail = self.detail()
        self.assertTrue(detail["transcript_review"]["newer_generated_result"])
        self.assertEqual(detail["transcript_review"]["payload"]["segments"][0]["text"], "corrected words")
        self.assertEqual(next(r for r in detail["results"] if r["analyzer_id"] == "whisper_cpp")["payload"]["segments"][0]["text"], "brand new model output")
        self.assertEqual(self.request(base + "/transcript?format=txt")[1].decode(), "corrected words\nSecond line\n")
        self.assertEqual(json.loads(self.request("/api/recordings?q=corrected&source=transcript")[1])["total"], 1)
        self.assertEqual(json.loads(self.request("/api/recordings?q=brand&source=transcript")[1])["total"], 0)
        server.init_db()
        self.assertEqual(self.detail()["transcript_review"]["payload"]["segments"][0]["text"], "corrected words")

    def test_speaker_names_survive_rerun_and_appear_in_exports(self):
        base = f"/api/recordings/{self.recording_id}"
        code, body = self.request(base + "/speaker-names", "PUT", {"label": "SPEAKER_00", "name": "  Alice  "})
        self.assertEqual(code, 200, body)
        self.assertEqual(json.loads(body)["speaker_names"], {"SPEAKER_00": "Alice"})
        self.assertEqual(self.request(base + "/transcript?format=txt")[1].decode(), "Alice: wrong words\nSecond line\n")
        self.assertIn("Alice: wrong words", self.request(base + "/transcript?format=srt")[1].decode())
        self.assertIn("Alice: wrong words", self.request(base + "/transcript?format=vtt")[1].decode())
        server.save_result(self.recording_id, "diarization", {
            "type": "timeline", "events": [{"start": 0, "end": 2, "label": "SPEAKER_00", "speaker_index": 0}],
        })
        server.init_db()
        self.assertEqual(self.detail()["speaker_names"], {"SPEAKER_00": "Alice"})
        self.assertEqual(self.request(base + "/transcript?format=txt")[1].decode(), "Alice: wrong words\nAlice: Second line\n")
        server.save_result(self.recording_id, "diarization", {
            "type": "timeline", "events": [{"start": 0, "end": 2, "label": "SPEAKER_99", "speaker_index": 0}],
        })
        self.assertEqual(self.detail()["speaker_names"], {"SPEAKER_00": "Alice"})
        self.assertEqual(self.request(base + "/transcript?format=txt")[1].decode(), "wrong words\nSecond line\n")
        code, body = self.request(base + "/speaker-names", "PUT", {"label": "SPEAKER_00", "name": ""})
        self.assertEqual(code, 200, body)
        self.assertEqual(json.loads(body)["speaker_names"], {})

    def test_empty_correction_removes_false_segment_from_export(self):
        base = f"/api/recordings/{self.recording_id}"
        self.assertEqual(self.request(base + "/transcript/edit", "PUT", {"index": 1, "text": "  "})[0], 200)
        self.assertEqual(self.detail()["transcript_review"]["payload"]["segments"][1]["text"], "")
        self.assertEqual(self.request(base + "/transcript?format=txt")[1].decode(), "wrong words\n")
        self.assertEqual(json.loads(self.request("/api/recordings?q=Second&source=transcript")[1])["total"], 0)

    def test_invalid_edits_do_not_create_review_or_names(self):
        base = f"/api/recordings/{self.recording_id}"
        for body in ({"index": -1, "text": "x"}, {"index": True, "text": "x"},
                     {"index": 2, "text": "x"}, {"index": 0, "text": "x" * 4001}):
            self.assertEqual(self.request(base + "/transcript/edit", "PUT", body)[0], 400)
        self.assertEqual(self.request(base + "/transcript/edit", "PUT", b"{bad")[0], 400)
        self.assertIsNone(self.detail()["transcript_review"])
        self.assertEqual(self.request(f"/api/recordings/{self.other_id}/transcript/edit", "PUT", {"index": 0, "text": "x"})[0], 409)
        self.assertEqual(self.request(f"/api/recordings/{'c'*32}/transcript/edit", "PUT", {"index": 0, "text": "x"})[0], 404)
        self.assertEqual(self.request(base + "/speaker-names", "PUT", {"label": "absent", "name": "Alice"})[0], 400)
        self.assertEqual(self.request(base + "/speaker-names", "PUT", {"label": "SPEAKER_00", "name": "x" * 81})[0], 400)
        self.assertEqual(self.request(f"/api/recordings/{self.other_id}/speaker-names", "PUT", {"label": "SPEAKER_00", "name": "Alice"})[0], 409)
        self.assertEqual(self.detail()["speaker_names"], {})


if __name__ == "__main__":
    unittest.main()
