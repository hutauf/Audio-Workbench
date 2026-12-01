// Test the actual UI functions without a browser or external test dependencies.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
const selected = [
  ['mergeChatTranscript', 'renderTranscriptSection'],
  ['renderChatSection', 'renderSpeakerSection'],
  ['renderSpeakerSection', 'renderSoundEventsSection'],
  ['renderEvents', 'renderAnalysisCards'],
  ['renderAnalysisCards', 'showModal'],
].map(([first, next]) => source.slice(source.indexOf(`function ${first}(`), source.indexOf(`function ${next}(`))).join('\n');

let transcript = {segments: [
  {start: 0, end: 3, text: 'Hello'},
  {start: 1, end: 2, text: 'Reply'},
  {start: 3, end: 4, text: ''},
]};
let diarization = {derived_from: 'whisper_cpp', events: [
  {start: 0, end: 3, label: 'spk:0', speaker_index: 0, source_segment_index: 0, display_label: 'Sprecher 1'},
  {start: 1, end: 2, label: 'spk:1', speaker_index: 1, source_segment_index: 1, display_label: 'Sprecher 2'},
]};
const context = {
  state: {detail: {speaker_names: {'spk:1': 'Bob <script>'}}, speakerDrafts: {}},
  getTranscript: () => transcript,
  getResult: id => id === 'diarization' ? diarization : id === 'whisper_cpp' ? transcript : null,
  escapeHtml: text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
  formatDuration: seconds => String(seconds),
};
vm.createContext(context);
vm.runInContext(selected, context);
const messages = context.mergeChatTranscript();
assert.equal(messages.length, 2, 'empty reviewed segments do not create bubbles');
assert.equal(messages[0].speaker, 'Sprecher 1');
assert.equal(messages[1].speaker, 'Bob <script>', 'overlapping speech keeps its native owner');
assert.equal(messages[1].speakerIndex, 1);
const chat = context.renderChatSection();
assert.match(chat, /Konversation/);
assert.match(chat, /chat-message left/);
assert.match(chat, /chat-message right/);
assert.match(chat, /Bob &lt;script&gt;/);
assert.match(context.renderSpeakerSection(), /Sprecher 2/);
const cards = context.renderAnalysisCards({jobs: [{analyzer_id: 'diarization', status: 'done', name: 'Sprecher \/ Gemini Transcribe', derived_from: 'whisper_cpp'}]}, {}, {}, {});
assert.match(cards, /Gemini Transcribe/);
assert.match(cards, /Aus Transkript/);
assert.doesNotMatch(cards, /class="rerun-button" data-analyzer-id="diarization"/);

// Existing local diarization still assigns unlabelled text by temporal overlap.
diarization = {events: [{start: 1, end: 2, label: 'LOCAL', speaker_index: 0}]};
assert.equal(context.mergeChatTranscript()[1].speaker, 'LOCAL');
console.log('Chat tests passed: native overlap, names, escaping, empty edits, derived card, legacy fallback.');
