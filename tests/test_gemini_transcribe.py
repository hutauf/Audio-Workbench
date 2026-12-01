import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
import wave

from analyzers.chunked import analyze_chunks
from gemini_transcribe import GeminiTranscribeAnalyzer, parse_result


def response(words, text='Guten Morgen!', reason='STOP'):
    return {'candidates': [{'finishReason': reason, 'content': {'parts': [
        {'audioTranscription': {'text': text, 'speakerLabel': 'spk_1', 'words': words}}
    ]}}]}


class GeminiTranscribeTests(unittest.TestCase):
    def test_current_interactions_api_word_annotations(self):
        payload = {'status': 'completed', 'steps': [{'type': 'model_output', 'content': [{
            'type': 'text', 'text': 'Guten Morgen!', 'annotations': [
                {'type': 'word_info', 'text': 'Guten', 'start_offset': '1.25s', 'end_offset': '1.6s', 'speaker': 'spk_1'},
                {'type': 'word_info', 'text': 'Morgen!', 'start_offset': '1.6s', 'end_offset': '2.1s', 'speaker': 'spk_1'},
            ]}]}]}
        result = parse_result(payload, 3)
        self.assertEqual(result['text'], 'Guten Morgen!')
        self.assertEqual(result['segments'], [{'start': 1.25, 'end': 2.1, 'text': 'Guten Morgen!', 'speaker': 'spk_1'}])
        payload['steps'][0]['content'][0]['annotations'] = []
        with self.assertRaisesRegex(RuntimeError, 'Wortzeitstempel'):
            parse_result(payload, 3)

    def test_overlapping_speakers_and_rounded_word_offsets(self):
        payload = {'status': 'completed', 'steps': [{'type': 'model_output', 'content': [{
            'type': 'text', 'text': 'Hallo ja zusammen', 'annotations': [
                {'type': 'word_info', 'text': 'Hallo', 'start_offset': '1s', 'end_offset': '1.5s', 'speaker': 'spk_1'},
                {'type': 'word_info', 'text': 'zusammen', 'start_offset': '2s', 'end_offset': '2.5s', 'speaker': 'spk_1'},
                {'type': 'word_info', 'text': 'ja', 'start_offset': '1.2s', 'end_offset': '1.2s', 'speaker': 'spk_2'},
                {'type': 'word_info', 'text': 'gut.', 'start_offset': '1.3s', 'end_offset': '1.4s', 'speaker': 'spk_2'},
            ]}]}]}
        result = parse_result(payload, 3)
        self.assertEqual([s['start'] for s in result['segments']], [1, 1.2, 2])
        self.assertIn('ja gut.', result['text'])

    def test_real_word_offsets_and_speaker_are_preserved(self):
        payload = response([
            {'word': 'Guten', 'startOffset': '1.25s', 'endOffset': '1.6s'},
            {'word': 'Morgen!', 'startOffset': '1.6s', 'endOffset': '2.1s'},
        ])
        result = parse_result(payload, 3)
        self.assertEqual(result['segments'], [{'start': 1.25, 'end': 2.1, 'text': 'Guten Morgen!', 'speaker': 'spk_1'}])
        del payload['candidates'][0]['content']['parts'][0]['audioTranscription']['text']
        self.assertEqual(parse_result(payload, 3)['text'], 'Guten Morgen!')

    def test_missing_timing_and_partial_outputs_cannot_be_saved_as_success(self):
        for payload in (response([]), response([], reason='MAX_TOKENS'), {'candidates': []}):
            with self.subTest(payload=payload), self.assertRaises(RuntimeError):
                parse_result(payload, 3)

    def test_invalid_offsets_are_rejected(self):
        for start, end in (('NaNs', '1s'), ('2s', '1s'), ('0s', '20s')):
            with self.subTest(start=start), self.assertRaises(ValueError):
                parse_result(response([{'word': 'Hallo', 'startOffset': start, 'endOffset': end}]), 3)

    def test_upload_cleanup_is_confirmed_only_after_delete(self):
        for name, delete_error, expected in (
            ('files/audio', None, True),
            ('files/audio', RuntimeError('delete failed'), False),
            ('', None, False),
        ):
            with self.subTest(name=name, delete_error=delete_error), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / 'audio.wav'
                with wave.open(str(path), 'wb') as audio:
                    audio.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                    audio.writeframes(bytes(32000))
                upload_session = io.BytesIO()
                upload_session.headers = {'x-goog-upload-url': 'https://upload.googleapis.com/session'}
                uploaded = io.BytesIO(json.dumps({'file': {'name': name, 'uri': 'fixture'}}).encode())
                transcription = io.BytesIO(json.dumps(response([
                    {'word': 'Hallo!', 'startOffset': '0s', 'endOffset': '0.5s'},
                ], text='Hallo!')).encode())
                analyzer = GeminiTranscribeAnalyzer()
                with patch.dict('os.environ', {'GEMINI_API_KEY': 'test-key', 'AUDIO_WORKBENCH_GEMINI_API_KEY_FILE': ''}):
                    with patch.object(analyzer, '_open', side_effect=[upload_session, uploaded, transcription,
                                                                     delete_error or io.BytesIO()]) as request:
                        result = analyzer.analyze(path)
                self.assertIs(result['temporary_upload_deleted'], expected)
                self.assertEqual(result['text'], 'Hallo!')
                self.assertEqual(request.call_count, 4 if name else 3)
                if name:
                    self.assertEqual(request.call_args.kwargs['method'], 'DELETE')

    def test_chunked_upload_cleanup_checks_every_block(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'audio.wav'
            with wave.open(str(path), 'wb') as audio:
                audio.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                audio.writeframes(bytes(32000 * 5))
            for confirmations, expected in (((True, False, True), False), ((True, True, True), True)):
                with self.subTest(confirmations=confirmations):
                    chunks = iter(confirmations)
                    def transcribe(_path):
                        return {'type': 'transcript', 'method': 'gemini_transcribe',
                                'temporary_upload_deleted': next(chunks), 'segments': []}
                    result = analyze_chunks(transcribe, path, chunk_seconds=2, context_seconds=0.5)
                    self.assertIs(result['temporary_upload_deleted'], expected)

    def test_quota_failure_is_one_attempt_and_does_not_expose_key(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'audio.wav'
            with wave.open(str(path), 'wb') as output:
                output.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                output.writeframes(b'\0\0' * 16000)
            error = HTTPError('https://example.invalid', 429, 'test-key', {}, io.BytesIO(b'test-key'))
            with patch.dict('os.environ', {'GEMINI_API_KEY': 'test-key', 'AUDIO_WORKBENCH_GEMINI_API_KEY_FILE': ''}), patch('gemini_transcribe.urlopen', side_effect=error) as call:
                with self.assertRaisesRegex(RuntimeError, 'Kontingent') as caught:
                    GeminiTranscribeAnalyzer().analyze(path)
                self.assertNotIn('test-key', str(caught.exception))
                self.assertEqual(call.call_count, 1)
                request = call.call_args.args[0]
                body = json.loads(request.data)
                self.assertEqual(body, {'file': {'display_name': 'audio-workbench'}})
                self.assertEqual(request.get_header('X-goog-upload-header-content-type'), 'audio/wav')


if __name__ == '__main__':
    unittest.main()
