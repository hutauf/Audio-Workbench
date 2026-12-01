const state = { recordings: [], selectedId: null, detail: null, pollTimer: null, resizeObserver: null,
  offset: 0, total: 0, limit: 50, listRequest: 0, detailRequest: 0, visualRequest: 0,
  viewStart: 0, viewSeconds: 30, visual: null, signature: null, pendingSeek: null,
  rangeStart: null, rangeEnd: null, rangePlayback: false, loopSelection: false,
  bookmarkEditingId: null, exportFormat: 'txt', transcriptEditingIndex: null,
  transcriptDraft: '', speakerDrafts: {}, selectedSoundLabel: null, soundEventOffset: 0,
  soundQuery: '', soundSortKey: 'active_seconds', soundSortDirection: 'desc' };

const $ = (selector) => document.querySelector(selector);

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatDuration(seconds) {
  if (seconds == null) return "wird berechnet";
  const total = Math.max(0, Math.round(Number(seconds)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function formatMomentTime(seconds) {
  if (seconds == null) return '';
  const centiseconds = Math.round(seconds * 100);
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor((centiseconds % 360000) / 6000);
  const wholeSeconds = Math.floor((centiseconds % 6000) / 100);
  const fraction = String(centiseconds % 100).padStart(2, '0');
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(wholeSeconds).padStart(2, '0')}.${fraction}`;
}

function parseMomentTime(value) {
  const normalized = value.trim().replace(',', '.');
  if (!/^\d+(?::[0-5]?\d){0,2}(?:\.\d{1,2})?$/.test(normalized)) return null;
  const parts = normalized.split(':').map(Number);
  if (parts.length > 1 && parts.at(-1) >= 60) return null;
  return parts.reduce((seconds, part) => seconds * 60 + part, 0);
}

function hasMomentRange() {
  return Number.isFinite(state.rangeStart) && Number.isFinite(state.rangeEnd) &&
    state.rangeStart >= 0 && state.rangeEnd > state.rangeStart &&
    state.rangeEnd <= Number(state.detail?.duration || 0) + 0.001;
}

function setMomentRange(start, end) {
  const duration = Number(state.detail?.duration || 0);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > duration + 0.001) {
    showToast('Bitte einen Bereich innerhalb der Aufnahme wählen.');
    return false;
  }
  state.rangeStart = start;
  state.rangeEnd = Math.min(end, duration);
  if (state.rangePlayback) $('#audio-player')?.pause();
  state.rangePlayback = false;
  updateMomentControls();
  drawVisuals();
  return true;
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exponent).toFixed(exponent ? 1 : 0)} ${units[exponent]}`;
}

function formatDate(value) {
  if (!value) return "";
  return new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function statusText(status) {
  return ({ queued: "wartet", normalizing: "normalisiert", processing: "analysiert", ready: "bereit", partial: "teilweise", failed: "fehler" })[status] || status || "unbekannt";
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("visible");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove("visible"), 3500);
}

async function api(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function refreshList() {
  const request = ++state.listRequest;
  const params = new URLSearchParams({offset: state.offset, limit: state.limit});
  for (const key of ['q','source','sort','status','tag','after','before','confidence']) {
    const element = $(key === 'q' ? '#library-query' : `#library-${key}`);
    if (element?.value) params.set(key, element.value);
  }
  const page = await api(`/api/recordings?${params}`);
  if (request !== state.listRequest) return;
  state.recordings = page.items;
  state.offset = page.offset;
  state.total = page.total;
  renderList();
  if (!state.selectedId) renderEmpty();
  window.clearTimeout(state.listTimer);
  if (page.pending) state.listTimer = window.setTimeout(() => refreshList().catch(e => showToast(e.message)), 4000);
}

function renderList() {
  const list = $("#recording-list");
  $('#page-info').textContent = `${state.total ? state.offset+1 : 0}–${Math.min(state.offset+state.limit, state.total)} / ${state.total}`;
  $('#page-prev').disabled = state.offset === 0;
  $('#page-next').disabled = state.offset+state.limit >= state.total;
  if (!state.recordings.length) {
    list.innerHTML = `<div class="empty-list">Keine passenden Aufnahmen. Filter ändern oder Dateien importieren.</div>`;
    return;
  }
  list.innerHTML = state.recordings.map((recording) => `
    <article class="library-entry"><button class="recording-item ${recording.id === state.selectedId ? "is-selected" : ""}" data-recording-id="${recording.id}">
      <span class="recording-icon">◒</span>
      <span>
        <span class="recording-name">${escapeHtml(recording.original_name)}</span>
        <span class="recording-meta"><span class="recording-status ${escapeHtml(recording.status)}"></span>${formatDuration(recording.duration)} · ${formatDate(recording.created_at)}</span>
      </span>
    </button>
    ${recording.tags.length ? `<div class="recording-tags">${recording.tags.map(escapeHtml).join(' · ')}</div>` : ''}
    ${recording.matches.map(match => `<button class="search-match" data-match-id="${recording.id}" data-start="${match.start ?? ''}"><small>${escapeHtml(match.source)} ${match.start != null ? formatDuration(match.start) : ''}</small>${escapeHtml(match.text)}</button>`).join('')}
    </article>`).join("");
  list.querySelectorAll("[data-recording-id]").forEach((button) => {
    button.addEventListener("click", () => selectRecording(button.dataset.recordingId));
  });
  list.querySelectorAll('[data-match-id]').forEach(button => button.addEventListener('click', () => selectRecording(button.dataset.matchId, button.dataset.start === '' ? null : Number(button.dataset.start))));
}

function renderEmpty() {
  $("#main-content").innerHTML = `
    <div class="content-width empty-state">
      <div class="empty-inner">
        <div class="eyebrow">Audio ist das Primärobjekt</div>
        <h1>Alles hören.<br /><span class="green-text">Mehr sehen.</span></h1>
        <p>Importiere eine Aufnahme und die Workbench legt automatisch eine lokale Arbeitskopie an. Danach laufen die ersten Analyzer über dieselbe Datei.</p>
        <div class="empty-architecture">
          <div class="architecture-card"><div class="architecture-number">01</div><strong>Import</strong><span>M4A, MP3, WAV, FLAC, OGG und mehr</span></div>
          <div class="architecture-card"><div class="architecture-number">02</div><strong>Analyse</strong><span>Unabhängige Jobs, eine lokale Queue</span></div>
          <div class="architecture-card"><div class="architecture-number">03</div><strong>Ergebnisse</strong><span>Zeitbezogene Kacheln und Ereignisse</span></div>
        </div>
      </div>
    </div>`;
}

async function selectRecording(id, start = null) {
  clearTimeout(state.viewTimer);
  clearTimeout(state.pollTimer);
  if (id !== state.selectedId) {
    state.detail = null;
    state.rangeStart = null;
    state.rangeEnd = null;
    state.rangePlayback = false;
    state.loopSelection = false;
    state.bookmarkEditingId = null;
    state.exportFormat = 'txt';
    state.transcriptEditingIndex = null;
    state.transcriptDraft = '';
    state.speakerDrafts = {};
    $('#main-content').innerHTML = '<div class="content-width empty-state">Aufnahme wird geladen …</div>';
  }
  state.selectedId = id;
  state.pendingSeek = start;
  state.viewStart = Math.max(0, (start ?? 0)-2);
  state.visual = null;
  state.signature = null;
  state.visualRequest++;
  renderList();
  await refreshDetail();
}

async function refreshDetail() {
  if (!state.selectedId) return renderEmpty();
  try {
    const id = state.selectedId;
    const request = ++state.detailRequest;
    const detail = await api(`/api/recordings/${id}`);
    if (id !== state.selectedId || request !== state.detailRequest) return;
    const signature = JSON.stringify(detail);
    state.detail = detail;
    if (signature !== state.signature) {
      state.signature = signature;
      renderDetail();
      await loadVisual();
    }
    schedulePolling();
  } catch (error) {
    showToast(error.message);
  }
}

function getResult(id) {
  return state.detail?.results?.find((item) => item.analyzer_id === id)?.payload;
}

function getTranscript() {
  return state.detail?.transcript_review?.payload || getResult('whisper_cpp') || {};
}

function renderDetail() {
  const item = state.detail;
  const previousPlayer = $('#audio-player');
  const keepPlayer = previousPlayer?.dataset.recordingId === item.id;
  const wasPlaying = keepPlayer && !previousPlayer.paused;
  const tagDraft = keepPlayer ? $('#recording-tags')?.value : null;
  const momentDraft = keepPlayer ? $('#moment-note')?.value : null;
  const profile = getResult("audio_profile") || {};
  const vadId = getResult("vad_silero") ? "vad_silero" : "vad_energy";
  const vad = getResult(vadId) || {};
  const waveform = getResult("waveform") || {};
  const transcript = getResult("whisper_cpp");
  const missingUploadConfirmation = transcript?.method === "gemini_transcribe" && transcript.temporary_upload_deleted === false;
  const activeJobs = (item.jobs || []).filter((job) => job.status !== "done");
  const readyCount = (item.jobs || []).filter((job) => job.status === "done").length;
  const totalJobs = item.jobs?.length || 3;
  const eventCount = vad.events?.length || 0;
  const vadLabel = vad.method === "sherpa-onnx/silero-vad" ? "Silero VAD / sherpa-onnx" : "Energie-Baseline, noch kein ML-Modell";
  $("#main-content").innerHTML = `
    <div class="content-width">
      <div class="topline">
        <div class="breadcrumb">Aufnahmen <span>/</span> ${escapeHtml(item.original_name)}</div>
        <div class="header-actions"><button class="small-button" id="copy-id">ID kopieren</button><button class="small-button" id="reload-detail">↻</button></div>
      </div>
      <header class="recording-header">
        <div>
          <div class="eyebrow">Aufnahme / ${escapeHtml(formatDate(item.created_at))}</div>
          <h1 title="${escapeHtml(item.original_name)}">${escapeHtml(item.original_name)}</h1>
          <div class="recording-subline"><span>${formatBytes(item.size_bytes)}</span><span>${item.channels || "?"} Kanal</span><span>${item.sample_rate ? `${item.sample_rate / 1000} kHz Arbeitskopie` : "Arbeitskopie wird erstellt"}</span></div>
        </div>
        <div class="state-pill ${escapeHtml(item.status)}">${escapeHtml(statusText(item.status))}</div>
      </header>
      ${item.error ? `<div class="error-panel">${escapeHtml(item.error)}</div>` : ""}
      ${activeJobs.length && item.status !== "ready" && item.status !== "partial" ? `<div class="queue-panel"><span class="queue-spinner"></span><span><strong>${readyCount}/${totalJobs} Analyzer fertig</strong><br />Die nächsten Jobs laufen lokal in der Reihenfolge der Queue.</span></div>` : ""}
      <section class="player-panel">
        <div><div class="player-caption">Mono-Arbeitskopie</div><audio id="audio-player" data-recording-id="${item.id}" controls preload="metadata" src="${item.audio_url}"></audio></div>
        <div class="player-note"><strong>Original geschützt</strong>${formatDuration(profile.duration_seconds ?? item.duration)} · ${formatBytes(item.size_bytes)} Import</div>
      </section>
      <form id="tag-editor" class="tag-editor"><label>Tags (durch Komma getrennt)<input id="recording-tags" value="${escapeHtml((item.tags || []).join(', '))}" placeholder="Garten, Interview, Projekt …" /></label><button class="small-button">Speichern</button></form>

      <div class="section-title"><h2>Audio-Timeline</h2><span>${eventCount} Sprachbereiche erkannt</span></div>
      <section class="timeline-panel">
        <div class="timeline-navigation"><label>Zeitfenster <select id="view-seconds"><option value="0">Gesamte Aufnahme</option><option value="5">5 Sekunden</option><option value="15">15 Sekunden</option><option value="30">30 Sekunden</option><option value="60">60 Sekunden</option></select></label><button class="small-button" id="view-prev">←</button><button class="small-button" id="view-player">Zur Abspielposition</button><button class="small-button" id="view-next">→</button><span id="view-range"></span></div>
        <input id="view-position" type="range" min="0" max="${Math.max(0, (item.duration || 0)-state.viewSeconds)}" step="0.1" value="${state.viewStart}" aria-label="Zeitfenster verschieben" />
        <div class="timeline-toolbar"><span>Amplitude / Zeit</span><div class="timeline-legend"><span class="legend-item"><i class="legend-swatch speech"></i>Sprache</span><span class="legend-item"><i class="legend-swatch playhead"></i>Position</span></div></div>
        <div class="waveform-wrap"><canvas id="waveform-canvas"></canvas><div class="timeline-labels"><span id="view-label-start">0:00</span><span id="view-label-end">${formatDuration(item.duration)}</span></div></div>
        <div class="spectrogram-wrap"><canvas id="spectrogram-canvas"></canvas><span class="spectrogram-label">Frequenz / Spektrogramm</span></div>
        <div class="timeline-help" id="view-help">Zeitfenster werden nachgeladen. Ziehe auf der Waveform für eine Auswahl; ein Klick springt zur Position.</div>
      </section>

      ${renderMomentsSection(item)}

      <div class="section-title"><h2>Analyse-Layer</h2><span>${readyCount} von ${totalJobs} aktiv</span></div>
      <section class="metrics-grid">
        <div class="metric-card"><div class="metric-label">Dauer</div><div class="metric-value">${formatDuration(profile.duration_seconds ?? item.duration)}</div><div class="metric-note">normalisiert</div></div>
        <div class="metric-card"><div class="metric-label">RMS</div><div class="metric-value">${profile.rms_dbfs != null ? `${profile.rms_dbfs} dBFS` : "…"}</div><div class="metric-note">mittlerer Pegel</div></div>
        <div class="metric-card"><div class="metric-label">Peak</div><div class="metric-value">${profile.peak_dbfs != null ? `${profile.peak_dbfs} dBFS` : "…"}</div><div class="metric-note">höchster Sample-Pegel</div></div>
        <div class="metric-card"><div class="metric-label">Sprache</div><div class="metric-value">${vad.active_seconds != null ? formatDuration(vad.active_seconds) : "…"}</div><div class="metric-note">${escapeHtml(vadLabel)}</div></div>
        <div class="metric-card"><div class="metric-label">Dynamik</div><div class="metric-value">${profile.crest_factor != null ? `${profile.crest_factor}×` : "…"}</div><div class="metric-note">Crest Factor</div></div>
      </section>

      <div class="section-title"><h2>Analyzer</h2><span>Plugins liefern zeitbezogene Ergebnisse</span></div>
      <section class="analysis-grid">${renderAnalysisCards(item, profile, vad, waveform, vadId)}</section>

      <div class="section-title"><h2>Sprachaktivität</h2><span>${escapeHtml(vadLabel)}</span></div>
      <section class="event-list">${renderEvents(vad.events || [], "Noch keine Sprachbereiche. Sobald der VAD-Job fertig ist, erscheinen sie hier.")}</section>

      ${missingUploadConfirmation ? '<div class="review-notice" id="gemini-upload-notice" role="status">Bei mindestens einem Audioupload an Google fehlt die Löschbestätigung.</div>' : ''}
      ${renderTranscriptSection()}
      ${renderChatSection()}
      ${renderSpeakerSection()}
      ${renderSoundEventsSection()}
    </div>`;
  if (keepPlayer) $('#audio-player').replaceWith(previousPlayer);
  if (wasPlaying) previousPlayer.play().catch(() => {});
  if (tagDraft != null) $('#recording-tags').value = tagDraft;
  if (momentDraft != null) $('#moment-note').value = momentDraft;
  $('#view-seconds').value = String(state.viewSeconds);
  $('#transcript-format').value = state.exportFormat;
  if (state.pendingSeek != null) {
    const player = $('#audio-player');
    const seek = state.pendingSeek;
    const apply = () => { player.currentTime = seek; };
    if (player.readyState) apply(); else player.addEventListener('loadedmetadata', apply, {once: true});
    state.pendingSeek = null;
  }
  bindDetailEvents();
  updateMomentControls();
  drawVisuals();
}

function renderMomentsSection(item) {
  const bookmarks = item.bookmarks || [];
  return `
    <div class="section-title"><h2>Auswahl & Merkliste</h2><span>${bookmarks.length} ${bookmarks.length === 1 ? 'gespeicherter Bereich' : 'gespeicherte Bereiche'}</span></div>
    <section class="moments-panel">
      <p class="moments-help">Ziehe auf der Waveform oder setze Start und Ende an der Abspielposition. Zeiten: Min:Sek.Hundertstel.</p>
      <div class="moments-controls">
        <label>Start<input id="moment-start" type="text" inputmode="decimal" placeholder="0:00.00" aria-label="Auswahl Startzeit" /></label>
        <button id="moment-set-start" class="small-button" type="button">Start = Position</button>
        <label>Ende<input id="moment-end" type="text" inputmode="decimal" placeholder="0:00.00" aria-label="Auswahl Endzeit" /></label>
        <button id="moment-set-end" class="small-button" type="button">Ende = Position</button>
      </div>
      <div class="moments-actions">
        <button id="moment-play" class="small-button" type="button">Bereich abspielen</button>
        <label class="loop-toggle"><input id="moment-loop" type="checkbox" /> Wiederholen</label>
        <button id="moment-clip" class="small-button" type="button">Audio-Auswahl herunterladen (WAV)</button>
        <span id="moment-range-label" aria-live="polite">Kein Bereich ausgewählt</span>
      </div>
      <form id="moment-form" class="moment-form">
        <label>Notiz zum Bereich<textarea id="moment-note" maxlength="2000" rows="2" placeholder="Was ist hier zu hören?"></textarea></label>
        <div class="moment-form-actions"><button id="moment-save" class="small-button" type="submit">Bereich merken</button><button id="moment-cancel-edit" class="small-button" type="button" hidden>Bearbeitung abbrechen</button></div>
      </form>
      <div class="moment-export">
        <label>Transkriptformat <select id="transcript-format"><option value="txt">TXT</option><option value="srt">SRT</option><option value="vtt">VTT</option></select></label>
        <button id="transcript-full-download" class="small-button" type="button">Gesamtes Transkript</button>
        <button id="transcript-selection-download" class="small-button" type="button">Transkript der Auswahl</button>
        <span>${getResult('whisper_cpp') ? 'Auswahl-Zeitstempel beginnen bei 0:00.' : 'Für diese Aufnahme liegt noch kein Transkript vor.'}</span>
      </div>
      <div class="bookmarks-list" id="bookmarks-list">
        ${bookmarks.length ? bookmarks.map(bookmark => `
          <div class="bookmark-row">
            <div class="bookmark-copy"><strong>${formatMomentTime(bookmark.start)} – ${formatMomentTime(bookmark.end)}</strong><span>${bookmark.note ? escapeHtml(bookmark.note) : 'Ohne Notiz'}</span></div>
            <div class="bookmark-actions"><button class="small-button" type="button" data-bookmark-play="${bookmark.id}">Abspielen</button><button class="small-button" type="button" data-bookmark-edit="${bookmark.id}">Bearbeiten</button><button class="small-button" type="button" data-bookmark-delete="${bookmark.id}">Löschen</button></div>
          </div>`).join('') : '<p class="bookmarks-empty">Noch keine Bereiche gespeichert.</p>'}
      </div>
    </section>`;
}

function updateMomentControls() {
  const start = $('#moment-start'), end = $('#moment-end');
  if (!start || !end) return;
  if (document.activeElement !== start) start.value = formatMomentTime(state.rangeStart);
  if (document.activeElement !== end) end.value = formatMomentTime(state.rangeEnd);
  const selected = hasMomentRange();
  for (const id of ['moment-play', 'moment-clip', 'moment-save']) $(`#${id}`).disabled = !selected;
  $('#moment-loop').checked = state.loopSelection;
  $('#moment-range-label').textContent = selected ? `${formatMomentTime(state.rangeStart)} – ${formatMomentTime(state.rangeEnd)}` : 'Kein Bereich ausgewählt';
  const transcript = getResult('whisper_cpp');
  const timed = Boolean(transcript?.segments?.length);
  const selectionHasTranscript = selected && timed && transcript.segments.some(segment =>
    segment && Number(segment.end) > state.rangeStart && Number(segment.start) < state.rangeEnd);
  const format = $('#transcript-format').value;
  $('#transcript-full-download').disabled = !transcript || (format !== 'txt' && !timed);
  $('#transcript-selection-download').disabled = !selectionHasTranscript;
  $('#moment-save').textContent = state.bookmarkEditingId ? 'Änderung speichern' : 'Bereich merken';
  $('#moment-cancel-edit').hidden = !state.bookmarkEditingId;
}

function mergeChatTranscript() {
  const transcript = getTranscript();
  const diarization = getResult("diarization") || {};
  const names = state.detail?.speaker_names || {};

  if (!transcript.segments || transcript.segments.length === 0) return null;

  const segments = transcript.segments;
  const speakers = diarization.events || [];

  // Match each transcript segment with speaker based on MAXIMUM OVERLAP
  const chatMessages = segments.map((seg, segmentIndex) => {
    const nativeSpeaker = speakers.find(sp => sp.source_segment_index === segmentIndex);
    let bestSpeaker = nativeSpeaker || null;
    let maxOverlap = 0;

    // Calculate overlap with each speaker event
    (nativeSpeaker || diarization.derived_from ? [] : speakers).forEach(sp => {
      const overlapStart = Math.max(seg.start, sp.start);
      const overlapEnd = Math.min(seg.end, sp.end);
      const overlap = Math.max(0, overlapEnd - overlapStart);

      if (overlap > maxOverlap) {
        maxOverlap = overlap;
        bestSpeaker = sp;
      }
    });

    return {
      start: seg.start,
      end: seg.end,
      text: seg.text,
      speaker: bestSpeaker ? (names[bestSpeaker.label] || bestSpeaker.display_label || bestSpeaker.label) : "Nicht zugeordnet",
      speakerIndex: bestSpeaker ? bestSpeaker.speaker_index : -1,
      overlap: maxOverlap
    };
  });

  // Keep individual segments (no grouping) for transparency
  return chatMessages.filter(msg => String(msg.text || '').trim()).map(msg => ({
    speaker: msg.speaker,
    speakerIndex: msg.speakerIndex,
    start: msg.start,
    end: msg.end,
    texts: [msg.text],
    overlap: msg.overlap
  }));
}

function renderTranscriptSection() {
  const transcript = getTranscript();
  if (!transcript.segments || transcript.segments.length === 0) return "";
  const review = state.detail?.transcript_review;
  const fullText = transcript.segments.map(s => s.text || '').filter(Boolean).join(' ');

  return `
    <div class="section-title"><h2>Transkript</h2><span>${transcript.segments.length} Segmente · ${escapeHtml(transcript.language || "de")}${review ? ' · Korrigierte Fassung' : ''}</span></div>
    <section class="transcript-panel">
      ${review?.newer_generated_result ? `<div class="review-notice">Eine neue Analyse liegt vor. Deine korrigierte Fassung bleibt aktiv.
        <details class="generated-comparison"><summary>Neue Analyse vergleichen</summary>
          ${(getResult('whisper_cpp')?.segments || []).map(seg => `<div><span>${formatDuration(seg.start)} – ${formatDuration(seg.end)}</span>${escapeHtml(seg.text || '—')}</div>`).join('') || '<div>Keine neuen Segmente.</div>'}
        </details>
      </div>` : ''}
      <div class="transcript-full">${escapeHtml(fullText)}</div>
      <div class="transcript-segments">${transcript.segments.map((seg, index) => `
        <div class="transcript-segment" data-start="${seg.start}">
          <span class="transcript-time">${formatDuration(seg.start)} – ${formatDuration(seg.end)}</span>
          <span class="transcript-text">${escapeHtml(seg.text || '—')}</span>
          <button type="button" class="small-button transcript-edit-button" data-transcript-edit="${index}" aria-label="Segment ${index + 1} korrigieren">Korrigieren</button>
        </div>
        ${state.transcriptEditingIndex === index ? `<form class="transcript-edit-form" id="transcript-edit-form">
          <label for="transcript-edit-text">Text für Segment ${index + 1}</label>
          <textarea id="transcript-edit-text" maxlength="4000" rows="3">${escapeHtml(state.transcriptDraft)}</textarea>
          <div class="transcript-edit-actions"><button class="small-button" type="submit">Korrektur speichern</button><button class="small-button" type="button" id="transcript-edit-cancel">Abbrechen</button></div>
        </form>` : ''}
      `).join("")}</div>
    </section>`;
}

function renderChatSection() {
  const transcript = getTranscript();
  const diarization = getResult("diarization") || {};

  // Only show chat if we have both transcript and diarization
  if (!transcript.segments || transcript.segments.length === 0) return "";
  if (!diarization.events || diarization.events.length === 0) return "";

  const chatMessages = mergeChatTranscript();
  if (!chatMessages) return "";

  const speakers = [...new Set(diarization.events.map(e => e.label))];

  return `
    <div class="section-title"><h2>Konversation</h2><span>${speakers.length} ${diarization.speaker_scope === 'chunk' ? 'Sprecherlabels' : 'Sprecher'} · ${chatMessages.length} Nachrichten</span></div>
    <section class="chat-panel">
      ${chatMessages.map(msg => {
        const speakerColor = ["blue", "green", "amber", "purple", "pink"][msg.speakerIndex % 5] || "blue";
        const alignment = msg.speakerIndex % 2 === 0 ? "left" : "right";
        return `
          <div class="chat-message ${alignment}" data-start="${msg.start}">
            <div class="chat-bubble ${speakerColor}">
              <div class="chat-speaker">${escapeHtml(msg.speaker)}</div>
              ${msg.texts.map(text => `<div class="chat-text">${escapeHtml(text)}</div>`).join("")}
              <div class="chat-time">${formatDuration(msg.start)}</div>
            </div>
          </div>
        `;
      }).join("")}
    </section>`;
}

function renderSpeakerSection() {
  const diarization = getResult("diarization") || {};
  const names = state.detail?.speaker_names || {};
  const events = diarization.events || [];
  if (!events.length && !Object.keys(names).length) return "";
  const speakers = [...new Set(events.map(e => e.label))];
  const olderNames = Object.entries(names).filter(([label]) => !speakers.includes(label));
  const displayLabel = label => events.find(event => event.label === label)?.display_label || label;
  const speakerForm = (label, older = false) => `<form class="speaker-name-form" data-speaker-label="${escapeHtml(label)}">
    <label><span>${escapeHtml(displayLabel(label))}</span><input type="text" maxlength="80" placeholder="Name eingeben" value="${escapeHtml(state.speakerDrafts[label] ?? names[label] ?? '')}" /></label>
    <button class="small-button" type="submit">${older ? 'Aktualisieren' : 'Speichern'}</button>
  </form>`;
  return `
    <div class="section-title"><h2>Sprecher benennen</h2><span>${speakers.length} Sprecherlabels · ${events.length} Segmente</span></div>
    <section class="speaker-name-panel">
      <p>Gib den erkannten Labels Namen für diese Aufnahme. Nach einer neuen Sprecheranalyse solltest du die Zuordnung prüfen.</p>
      ${diarization.derived_from ? `<p>${escapeHtml(diarization.analysis_note || '')}</p>` : ''}
      ${speakers.map(label => speakerForm(label)).join('')}
      ${olderNames.length ? `<p class="older-speaker-names">Frühere Zuordnungen ohne aktuelles Label. Du kannst sie hier ändern oder mit leerem Namen entfernen.</p>${olderNames.map(([label]) => speakerForm(label, true)).join('')}` : ''}
    </section>
    <section class="event-list">${renderEvents(events.map(event => ({...event, label: names[event.label] ? `${names[event.label]} (${displayLabel(event.label)})` : displayLabel(event.label)})), "Keine Sprecher erkannt.")}</section>`;
}

function renderSoundEventsSection() {
  const yamnet = getResult("yamnet") || {};
  const birdnet = getResult("birdnet") || {};
  const hasYamnet = Boolean(getResult('yamnet'));
  const hasBirdnet = birdnet.events && birdnet.events.length > 0;
  if (!hasYamnet && !hasBirdnet) return "";
  let html = '<div class="section-title"><h2>Sound Events</h2><span>';
  if (hasYamnet) html += 'YAMNet: ' + (yamnet.events || []).length + ' Ereignisse · ';
  if (hasBirdnet) html += 'BirdNET: ' + birdnet.events.length;
  html += '</span></div>';

  if (hasYamnet) {
    const summary = getYamnetSummary(yamnet);
    const classCount = yamnet.class_names?.length || 521;
    const topLabels = [...summary].sort((a, b) => b.active_seconds - a.active_seconds || b.hit_count - a.hit_count).slice(0, 6);
    if (!summary.some(row => row.label === state.selectedSoundLabel)) state.selectedSoundLabel = topLabels[0] ? topLabels[0].label : null;
    const selected = state.selectedSoundLabel;
    const selectedSummary = summary.find(row => row.label === selected);
    const selectedEvents = (yamnet.events || []).filter(event => event.label === selected).sort((a, b) => a.start - b.start);
    const pageSize = 20;
    const pageCount = Math.max(1, Math.ceil(selectedEvents.length / pageSize));
    state.soundEventOffset = Math.min(state.soundEventOffset, (pageCount - 1) * pageSize);
    const shownEvents = selectedEvents.slice(state.soundEventOffset, state.soundEventOffset + pageSize);
    const cards = topLabels.map(row =>
      '<button type="button" class="sound-summary-card ' + (row.label === selected ? 'is-selected' : '') +
      '" data-sound-select="' + escapeHtml(row.label) + '"><span>' + escapeHtml(row.label) +
      '</span><strong>' + formatSoundSeconds(row.active_seconds) + '</strong><small>' + row.hit_count +
      ' Treffer · ' + row.event_count + ' Abschnitte</small></button>'
    ).join('');
    const detailCaption = selectedSummary
      ? formatSoundSeconds(selectedSummary.active_seconds) + ' geschätzte Aktivzeit · ' + selectedSummary.hit_count +
        ' Treffer · maximale Fenstersicherheit ' + Math.round(selectedSummary.confidence * 100) + ' %'
      : '';
    const shownRange = selectedEvents.length
      ? (state.soundEventOffset + 1) + '–' + Math.min(state.soundEventOffset + pageSize, selectedEvents.length) + ' / ' + selectedEvents.length
      : '0 Ereignisse';

    html += '<section class="sound-events-panel"><div class="sound-panel-heading"><div><h3>YAMNet / AudioSet</h3><p>' + classCount + ' AudioSet-Klassen · Top 5 je Fenster ab ' +
      Math.round((yamnet.threshold == null ? 0.2 : yamnet.threshold) * 100) + ' %</p></div></div>' +
      (cards ? '<div class="sound-summary-cards">' + cards + '</div>' : '<div class="no-events">Keine Treffer über der Schwelle erkannt.</div>') +
      '<div class="sound-chart-heading"><h4>Zeitlicher Verlauf</h4><span>Farbton = Klasse · Deckkraft = Konfidenz · Klick springt zur Audiozeit</span></div>' +
      (yamnet.frame_count != null
        ? '<div class="sound-chart-wrap"><canvas id="sound-heatmap" tabindex="0" role="img" aria-label="Zeitverlauf der YAMNet-Klassen. Das Zeitfenster oben steuert Zoom und Ausschnitt. Klick springt zur Audioposition."></canvas><div class="sound-chart-tooltip" id="sound-chart-tooltip" hidden></div></div>'
        : '<p class="sound-chart-note">Für ältere YAMNet-Ergebnisse ist noch keine Zeitmatrix gespeichert. Starte YAMNet über „Analyzer“ erneut, um den Verlauf zu erzeugen.</p>') +
      '<div class="sound-table-heading"><h4>Klassenübersicht</h4><label>Suchen<input id="sound-label-search" type="search" value="' +
      escapeHtml(state.soundQuery) + '" placeholder="Klassenname …"></label></div><div id="sound-label-table">' +
      renderYamnetTable(summary) + '</div><div class="sound-selected-heading"><div><h4>' +
      escapeHtml(selected || 'Keine Klasse ausgewählt') + '</h4><span>' + detailCaption +
      '</span></div><div class="sound-event-pages"><button type="button" class="small-button" data-sound-page="prev" ' +
      (state.soundEventOffset <= 0 ? 'disabled' : '') + '>Zurück</button><span>' + shownRange +
      '</span><button type="button" class="small-button" data-sound-page="next" ' +
      (state.soundEventOffset + pageSize >= selectedEvents.length ? 'disabled' : '') + '>Weiter</button></div></div>' +
      '<div class="event-list compact">' + renderEvents(shownEvents, selected ? 'Für diese Klasse sind keine Ereignisse gespeichert.' : 'Keine Klasse ausgewählt.') + '</div>' +
      '<p class="sound-chart-note">Aktivzeit zählt Treffer × Fensterschrittweite, damit die 50-%-Überlappung nicht doppelt zählt. Werte sind Modellkonfidenzen und nicht kalibriert.</p></section>';
  }

  if (hasBirdnet) {
    const topLabels = birdnet.top_labels?.slice(0, 10) || [];
    html += '<section class="sound-events-panel"><h3>BirdNET / Vogelstimmen</h3>' +
      (topLabels.length ? '<div class="top-labels">' + topLabels.map(l => '<span class="label-tag bird">' +
        escapeHtml(l.label) + ' <em>' + Math.round(l.confidence * 100) + '%</em></span>').join('') + '</div>' : '') +
      '<div class="event-list compact">' + renderEvents(birdnet.events, 'Keine Vögel erkannt.') + '</div></section>';
  }
  return html;
}

function getYamnetSummary(yamnet) {
  const labels = yamnet.top_labels || [];
  if (labels.some(row => row.hit_count != null && row.active_seconds != null)) return labels;
  const frameDuration = Number(yamnet.frame_duration_seconds || 0.96);
  const hop = Number(yamnet.frame_hop_seconds || 0.48);
  const summary = new Map(labels.map(row => [row.label, {
    label: row.label, confidence: Number(row.confidence || 0), hit_count: 0, active_seconds: 0, event_count: 0,
  }]));
  for (const event of yamnet.events || []) {
    const row = summary.get(event.label) || {
      label: event.label, confidence: 0, hit_count: 0, active_seconds: 0, event_count: 0,
    };
    const hits = Number(event.hit_count || Math.max(1,
      Math.round((Number(event.end) - Number(event.start) - frameDuration) / hop) + 1));
    row.hit_count += hits;
    row.active_seconds += Number(event.active_seconds ?? hits * hop);
    row.event_count += 1;
    row.confidence = Math.max(row.confidence, Number(event.confidence || 0));
    summary.set(event.label, row);
  }
  return [...summary.values()].sort((a, b) => b.active_seconds - a.active_seconds || b.hit_count - a.hit_count);
}

function formatSoundSeconds(value) {
  const seconds = Number(value || 0);
  return seconds.toFixed(seconds < 10 ? 1 : 0) + ' s';
}

function renderYamnetTable(summary) {
  const query = state.soundQuery.trim().toLocaleLowerCase();
  const rows = summary.filter(row => !query || row.label.toLocaleLowerCase().includes(query));
  rows.sort((a, b) => {
    const direction = state.soundSortDirection === 'asc' ? 1 : -1;
    const first = a[state.soundSortKey], second = b[state.soundSortKey];
    return (typeof first === 'string' ? first.localeCompare(second) :
      Number(first || 0) - Number(second || 0)) * direction;
  });
  const shown = rows.slice(0, 100);
  if (!shown.length) return '<p class="sound-chart-note">Keine Klasse passt zur Suche.</p>';
  return '<div class="sound-table-scroll"><table class="sound-label-table"><thead><tr>' +
    '<th><button type="button" data-sound-sort="label">Klasse</button></th>' +
    '<th><button type="button" data-sound-sort="active_seconds">Aktivzeit</button></th>' +
    '<th><button type="button" data-sound-sort="hit_count">Treffer</button></th>' +
    '<th><button type="button" data-sound-sort="confidence">Max. Konfidenz</button></th></tr></thead><tbody>' +
    shown.map(row => '<tr class="' + (row.label === state.selectedSoundLabel ? 'is-selected' : '') +
      '"><td><button type="button" class="sound-table-label" data-sound-select="' + escapeHtml(row.label) +
      '">' + escapeHtml(row.label) + '</button></td><td>' + formatSoundSeconds(row.active_seconds) +
      '</td><td>' + row.hit_count + '</td><td>' + Math.round(row.confidence * 100) + ' %</td></tr>').join('') +
    '</tbody></table></div>' + (rows.length > shown.length
      ? '<p class="sound-chart-note">' + rows.length + ' Trefferklassen; zur Übersicht werden die ersten 100 gezeigt.</p>' : '');
}

function renderEvents(events, emptyMessage = "Noch keine Ereignisse.") {
  if (!events.length) return `<div class="no-events">${emptyMessage}</div>`;
  return events.map((event) => {
    const confidence = event.confidence == null ? "Modell" : `${Math.round(event.confidence * 100)} %`;
    return `<div class="event-row" data-start="${event.start}"><span class="event-time">${formatDuration(event.start)}–${formatDuration(event.end)}</span><span class="event-label">${escapeHtml(event.label)}</span><span class="event-confidence">${confidence}</span></div>`;
  }).join("");
}

function renderAnalysisCards(item, profile, vad, waveform, vadId = "vad_energy") {
  const job = (id) => item.jobs?.find((entry) => entry.analyzer_id === id) || {};
  const statusIcon = (id) => {
    const st = job(id).status;
    if (st === "done") return '<span class="status-icon done">✓</span>';
    if (st === "failed") return '<span class="status-icon failed">✗</span>';
    if (st === "running") return '<span class="status-icon running">→</span>';
    if (st === "queued") return '<span class="status-icon queued">⋯</span>';
    return '<span class="status-icon">○</span>';
  };
  const resultButton = (id, result) => {
    if (!result || job(id).status !== "done") return "";
    let preview = "Details →";
    if (result.segments?.length) preview = `${result.segments.length} Segmente →`;
    else if (result.events?.length) preview = `${result.events.length} Events →`;
    else if (result.waveform?.length) preview = `${result.waveform.length} Bins →`;
    return `<button class="result-button" data-analyzer-id="${id}">${preview}</button>`;
  };
  const readyCard = (icon, title, description, id) => {
    const result = getResult(id);
    return `
      <article class="analysis-card ready">
        <div class="analysis-top">
          <div class="analysis-icon">${icon}</div>
          <div class="analysis-actions">
            ${job(id).derived_from ? '<span class="analysis-badge" title="Wird mit dem Transkript aktualisiert">Aus Transkript</span>' : `<button class="rerun-button" data-analyzer-id="${id}" title="Neu ausführen">↻</button>`}
            ${statusIcon(id)}
          </div>
        </div>
        <h3>${title}</h3>
        <p>${description}</p>
        <div class="analysis-footer">
          ${resultButton(id, result)}
        </div>
      </article>`;
  };
  const planned = (icon, title, description, technology) => `<article class="analysis-card planned"><div class="analysis-top"><div class="analysis-icon">${icon}</div><div class="analysis-badge">später</div></div><h3>${title}</h3><p>${description}</p><div class="analysis-footer"><span>${technology}</span><span>Plugin-Slot</span></div></article>`;
  const configuredOrPlanned = (id, icon, readyTitle, readyDescription, plannedTitle, plannedDescription, technology) => (
    job(id).status ? readyCard(icon, readyTitle, readyDescription, id) : planned(icon, plannedTitle, plannedDescription, technology)
  );
  return [
    readyCard("∿", "Audio-Profil", "Pegel, Kanalzahl und Arbeitskopie", "audio_profile"),
    readyCard("⌁", "Waveform & Spektrum", "Downsampled für schnelle Navigation", "waveform"),
    readyCard("◌", vadId === "vad_silero" ? "Sprachaktivität / Silero" : "Sprachaktivität", vadId === "vad_silero" ? "ML-Segmente über sherpa-onnx" : "Zeitbereiche über Energie-Schwelle", vadId),
    configuredOrPlanned("whisper_cpp", "Aa", job("whisper_cpp").name || "Transkript", job("whisper_cpp").description || "Speech-to-Text-Ausgabe", "Transkript", "Speech-to-Text nur auf erkannte Sprachbereiche", "sherpa-onnx / Whisper"),
    configuredOrPlanned("diarization", "••", job("diarization").name || "Sprecher / Diarisierung", job("diarization").description || "Sprechersegmente", "Sprecher", "Sprecher innerhalb einer Aufnahme trennen und benennen", "Diarisierung"),
    configuredOrPlanned("yamnet", "✣", "Sound Events / YAMNet", "AudioSet-Klassen auf Zeitfenstern", "Sound Events", "Geräusche, Musik, Tiere und Umgebung", "YAMNet / PANNs"),
    configuredOrPlanned("birdnet", "♧", "Vogelstimmen / BirdNET", "BirdNET v2.4 Artenerkennung", "Vogelstimmen", "Arten und Zeitbereiche im Audio", "BirdNET lokal"),
    planned("⌂", "Ort / Szene", "Akustische Umgebung wie Wald oder U-Bahn", "DCASE ASC"),
  ].join("");
}


function showModal(analyzerId, result) {
  const modalHtml = `
    <div class="modal-overlay" id="modal-overlay">
      <div class="modal-panel">
        <div class="modal-header">
          <h2>${analyzerId}</h2>
          <button class="modal-close" id="modal-close">✕</button>
        </div>
        <div class="modal-body">${renderModalContent(analyzerId, result)}</div>
      </div>
    </div>`;
  document.body.insertAdjacentHTML("beforeend", modalHtml);
  $("#modal-close").addEventListener("click", closeModal);
  $("#modal-overlay").addEventListener("click", (e) => { if (e.target.id === "modal-overlay") closeModal(); });
}

function closeModal() {
  $("#modal-overlay")?.remove();
}

function renderModalContent(analyzerId, result) {
  if (analyzerId === "whisper_cpp" && result.segments) {
    // Check if we have diarization for chat view
    const diarization = getResult("diarization") || {};
    const hasSpeakers = diarization.events && diarization.events.length > 0;
    const chatMessages = hasSpeakers ? mergeChatTranscript() : null;

    if (hasSpeakers && chatMessages) {
      return `<div class="modal-chat">
        ${chatMessages.map(msg => {
          const speakerColor = ["blue", "green", "amber", "purple", "pink"][msg.speakerIndex % 5] || "blue";
          const alignment = msg.speakerIndex % 2 === 0 ? "left" : "right";
          return `
            <div class="chat-message ${alignment}">
              <div class="chat-bubble ${speakerColor}">
                <div class="chat-speaker">${escapeHtml(msg.speaker)}</div>
                ${msg.texts.map(text => `<div class="chat-text">${escapeHtml(text)}</div>`).join("")}
                <div class="chat-time">${formatDuration(msg.start)}</div>
              </div>
            </div>
          `;
        }).join("")}
      </div>`;
    }

    return `<div class="modal-transcript">
      <div class="modal-full-text">${escapeHtml(result.text || result.segments.map(s => s.text).join(" "))}</div>
      <div class="modal-segments">${result.segments.map(seg => `
        <div class="modal-segment">
          <span class="modal-time">${formatDuration(seg.start)} – ${formatDuration(seg.end)}</span>
          <span class="modal-text">${escapeHtml(seg.text)}</span>
        </div>
      `).join("")}</div>
    </div>`;
  }
  if ((analyzerId === "yamnet" || analyzerId === "birdnet") && result.events) {
    const topLabels = result.top_labels?.slice(0, 15) || [];
    return `<div class="modal-events">
      ${topLabels.length ? `<div class="modal-top-labels">${topLabels.map(l => `<span class="modal-label-tag ${analyzerId === "birdnet" ? "bird" : ""}">${escapeHtml(l.label)} <em>${Math.round(l.confidence * 100)}%</em></span>`).join("")}</div>` : ""}
      <div class="modal-event-list">${result.events.map(e => `
        <div class="modal-event-row">
          <span class="modal-event-time">${formatDuration(e.start)} – ${formatDuration(e.end)}</span>
          <span class="modal-event-label">${escapeHtml(e.label)}</span>
          <span class="modal-event-conf">${Math.round((e.confidence || 0) * 100)}%</span>
        </div>
      `).join("")}</div>
    </div>`;
  }
  if ((analyzerId === "diarization" || analyzerId.startsWith("vad")) && result.events) {
    return `<div class="modal-events">
      <div class="modal-event-list">${result.events.map(e => `
        <div class="modal-event-row">
          <span class="modal-event-time">${formatDuration(e.start)} – ${formatDuration(e.end)}</span>
          <span class="modal-event-label">${escapeHtml(analyzerId === 'diarization' ? (state.detail?.speaker_names?.[e.label] || e.display_label || e.label) : e.label)}</span>
          <span class="modal-event-conf">${e.confidence != null ? Math.round(e.confidence * 100) + "%" : "—"}</span>
        </div>
      `).join("")}</div>
    </div>`;
  }
  return `<pre class="modal-json">${escapeHtml(JSON.stringify(result, null, 2))}</pre>`;
}

function playMoment() {
  if (!hasMomentRange()) return;
  const player = $('#audio-player');
  if (!player) return;
  state.rangePlayback = true;
  player.currentTime = state.rangeStart;
  player.play().catch(error => { state.rangePlayback = false; showToast(error.message); });
}

function downloadMoment(url) {
  const link = document.createElement('a');
  link.href = url;
  document.body.append(link);
  link.click();
  link.remove();
}

function selectionParams() {
  return new URLSearchParams({start: String(state.rangeStart), end: String(state.rangeEnd)});
}

function selectSoundLabel(label) {
  state.selectedSoundLabel = label;
  state.soundEventOffset = 0;
  renderDetail();
}

function bindSoundLabelButtons() {
  document.querySelectorAll('[data-sound-select]').forEach(button => {
    button.onclick = () => selectSoundLabel(button.dataset.soundSelect);
  });
}

function refreshSoundTable() {
  const container = $('#sound-label-table');
  if (!container) return;
  container.innerHTML = renderYamnetTable(getYamnetSummary(getResult('yamnet') || {}));
  bindSoundLabelButtons();
  bindSoundSortButtons(container);
}

function bindSoundSortButtons(container) {
  if (!container) return;
  container.querySelectorAll('[data-sound-sort]').forEach(button => {
    button.onclick = () => {
      const key = button.dataset.soundSort;
      state.soundSortDirection = state.soundSortKey === key && state.soundSortDirection === 'desc' ? 'asc' : 'desc';
      state.soundSortKey = key;
      refreshSoundTable();
    };
  });
}

function seekToSoundTime(time) {
  const player = $('#audio-player');
  if (!player) return;
  state.rangePlayback = false;
  const duration = Number(state.detail?.duration || 0);
  const seek = Math.max(0, Math.min(duration, time));
  if (player.readyState) player.currentTime = seek;
  else state.pendingSeek = seek;
  if (state.viewSeconds) {
    state.viewStart = Math.max(0, Math.min(seek - state.viewSeconds / 2, Math.max(0, duration - state.viewSeconds)));
    loadVisual();
  }
  player.play().catch(() => {});
}

function bindSoundHeatmap() {
  const canvas = $('#sound-heatmap');
  if (!canvas) return;
  const tooltip = $('#sound-chart-tooltip');
  canvas.onpointermove = event => {
    const point = soundHeatmapPoint(canvas, event);
    if (!point || !tooltip) { if (tooltip) tooltip.hidden = true; return; }
    const yamnet = getResult('yamnet') || {};
    const hit = nearestSoundFrame(yamnet, point.time, point.row.class_index);
    const confidence = hit ? Math.round(Number(hit[1]) * 100) + ' %' : 'unter Schwelle';
    tooltip.textContent = point.row.label + ' · ' + formatDuration(point.time) + ' · ' + confidence;
    tooltip.hidden = false;
    const bounds = canvas.getBoundingClientRect();
    tooltip.style.left = Math.min(bounds.width - 190, Math.max(8, event.clientX - bounds.left + 12)) + 'px';
    tooltip.style.top = Math.max(6, event.clientY - bounds.top + 12) + 'px';
  };
  canvas.onpointerleave = () => { if (tooltip) tooltip.hidden = true; };
  canvas.onclick = event => {
    const point = soundHeatmapPoint(canvas, event);
    if (!point) return;
    state.selectedSoundLabel = point.row.label;
    state.soundEventOffset = 0;
    renderDetail();
    seekToSoundTime(point.time);
  };
}

function bindSoundControls() {
  bindSoundLabelButtons();
  const search = $('#sound-label-search');
  if (search) search.oninput = () => {
    state.soundQuery = search.value;
    refreshSoundTable();
  };
  bindSoundSortButtons($('#sound-label-table'));
  document.querySelectorAll('[data-sound-page]').forEach(button => {
    button.onclick = () => {
      state.soundEventOffset = Math.max(0, state.soundEventOffset + (button.dataset.soundPage === 'next' ? 20 : -20));
      renderDetail();
    };
  });
  bindSoundHeatmap();
}

function bindDetailEvents() {
  bindSoundControls();
  $('#tag-editor').addEventListener('submit', async event => {
    event.preventDefault();
    const id = state.detail.id;
    try {
      const result = await api(`/api/recordings/${id}/tags`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({tags: $('#recording-tags').value.split(',').map(t => t.trim()).filter(Boolean)})});
      if (state.detail?.id === id) {
        state.detail.tags = result.tags;
        $('#recording-tags').value = result.tags.join(', ');
      }
      showToast('Tags gespeichert');
      await refreshList();
      await loadTags();
    } catch (error) { showToast(error.message); }
  });
  $('#view-seconds').addEventListener('change', event => { state.viewSeconds = Number(event.target.value); loadVisual(); });
  $('#view-position').addEventListener('input', event => {
    state.viewStart = Number(event.target.value);
    clearTimeout(state.viewTimer);
    state.viewTimer = setTimeout(loadVisual, 150);
  });
  $('#view-prev').onclick = () => { state.viewStart -= state.viewSeconds; loadVisual(); };
  $('#view-next').onclick = () => { state.viewStart += state.viewSeconds; loadVisual(); };
  $('#view-player').onclick = () => { state.viewStart = $('#audio-player').currentTime; if (!state.viewSeconds) state.viewSeconds = 30; loadVisual(); };
  $("#reload-detail")?.addEventListener("click", refreshDetail);
  $("#copy-id")?.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(state.detail.id); showToast("Aufnahme-ID kopiert"); } catch { showToast(state.detail.id); }
  });
  const player = $('#audio-player');
  player.ontimeupdate = () => {
    if (state.rangePlayback && hasMomentRange() && player.currentTime >= state.rangeEnd - 0.02) {
      if (state.loopSelection) {
        player.currentTime = state.rangeStart;
        if (player.paused) player.play().catch(() => {});
      } else {
        state.rangePlayback = false;
        player.pause();
        player.currentTime = state.rangeEnd;
      }
    }
    drawVisuals();
  };
  player.onended = () => {
    if (state.rangePlayback && state.loopSelection && hasMomentRange()) {
      player.currentTime = state.rangeStart;
      player.play().catch(() => {});
    } else state.rangePlayback = false;
  };
  const waveformCanvas = $('#waveform-canvas');
  const waveformTime = event => {
    const bounds = waveformCanvas.getBoundingClientRect();
    const first = Number(state.visual?.start_seconds || 0);
    const last = Number(state.visual?.end_seconds ?? state.detail.duration ?? 0);
    return Math.max(first, Math.min(last, first + (event.clientX - bounds.left) / bounds.width * (last - first)));
  };
  waveformCanvas.addEventListener('pointerdown', event => {
    if (!state.visual || !state.detail?.duration) return;
    state.dragOrigin = {x: event.clientX, time: waveformTime(event)};
    waveformCanvas.setPointerCapture(event.pointerId);
  });
  waveformCanvas.addEventListener('pointermove', event => {
    if (!state.dragOrigin || Math.abs(event.clientX - state.dragOrigin.x) < 5) return;
    state.dragRange = [state.dragOrigin.time, waveformTime(event)];
    drawVisuals();
  });
  waveformCanvas.addEventListener('pointerup', event => {
    if (!state.dragOrigin) return;
    const moved = Math.abs(event.clientX - state.dragOrigin.x) >= 5;
    const first = state.dragOrigin.time;
    const last = waveformTime(event);
    state.dragOrigin = null;
    state.dragRange = null;
    if (moved) {
      const duration = Number(state.detail.duration || 0);
      setMomentRange(Math.min(duration, Math.round(Math.min(first, last) * 100) / 100),
        Math.min(duration, Math.round(Math.max(first, last) * 100) / 100));
    } else {
      state.rangePlayback = false;
      player.currentTime = first;
      drawVisuals();
    }
  });
  waveformCanvas.addEventListener('pointercancel', () => { state.dragOrigin = null; state.dragRange = null; drawVisuals(); });
  const setInputTime = side => {
    const control = $(`#moment-${side}`);
    const value = parseMomentTime(control.value);
    if (value == null) { showToast('Zeit als Sek., Min:Sek. oder Std:Min:Sek. eingeben.'); control.blur(); updateMomentControls(); return; }
    const duration = Number(state.detail.duration || 0);
    const start = side === 'start' ? value : (state.rangeStart ?? Math.max(0, value - 10));
    const end = side === 'end' ? value : (state.rangeEnd ?? Math.min(duration, value + 10));
    control.blur();
    if (!setMomentRange(start, end)) updateMomentControls();
  };
  const previewInputTime = side => {
    const value = parseMomentTime($(`#moment-${side}`).value);
    if (value == null) return;
    const duration = Number(state.detail.duration || 0);
    const start = side === 'start' ? value : (state.rangeStart ?? Math.max(0, value - 10));
    const end = side === 'end' ? value : (state.rangeEnd ?? Math.min(duration, value + 10));
    if (start >= 0 && end > start && end <= duration + 0.001) setMomentRange(start, end);
  };
  $('#moment-start').addEventListener('input', () => previewInputTime('start'));
  $('#moment-end').addEventListener('input', () => previewInputTime('end'));
  $('#moment-start').addEventListener('change', () => setInputTime('start'));
  $('#moment-end').addEventListener('change', () => setInputTime('end'));
  $('#moment-set-start').onclick = () => {
    const start = player.currentTime;
    setMomentRange(start, state.rangeEnd && state.rangeEnd > start ? state.rangeEnd : Math.min(Number(state.detail.duration || 0), start + 10));
  };
  $('#moment-set-end').onclick = () => {
    const end = player.currentTime;
    setMomentRange(state.rangeStart != null && state.rangeStart < end ? state.rangeStart : Math.max(0, end - 10), end);
  };
  $('#moment-play').onclick = playMoment;
  $('#moment-loop').onchange = event => { state.loopSelection = event.target.checked; };
  $('#moment-clip').onclick = () => {
    if (hasMomentRange()) downloadMoment(`/api/recordings/${state.detail.id}/clip?${selectionParams()}`);
  };
  $('#transcript-format').onchange = event => { state.exportFormat = event.target.value; updateMomentControls(); };
  $('#transcript-full-download').onclick = () => {
    const format = $('#transcript-format').value;
    downloadMoment(`/api/recordings/${state.detail.id}/transcript?${new URLSearchParams({format})}`);
  };
  $('#transcript-selection-download').onclick = () => {
    if (!hasMomentRange()) return;
    const params = selectionParams();
    params.set('format', $('#transcript-format').value);
    downloadMoment(`/api/recordings/${state.detail.id}/transcript?${params}`);
  };
  $('#moment-form').onsubmit = async event => {
    event.preventDefault();
    if (!hasMomentRange()) return;
    const id = state.detail.id;
    const editing = state.bookmarkEditingId;
    const button = $('#moment-save');
    button.disabled = true;
    try {
      await api(`/api/recordings/${id}/bookmarks${editing ? `/${editing}` : ''}`, {
        method: editing ? 'PUT' : 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({start: state.rangeStart, end: state.rangeEnd, note: $('#moment-note').value}),
      });
      if (state.selectedId !== id) return;
      state.bookmarkEditingId = null;
      $('#moment-note').value = '';
      showToast(editing ? 'Merkliste-Eintrag geändert' : 'Bereich gemerkt');
      await refreshDetail();
    } catch (error) { showToast(error.message); button.disabled = false; }
  };
  $('#moment-cancel-edit').onclick = () => {
    state.bookmarkEditingId = null;
    $('#moment-note').value = '';
    updateMomentControls();
  };
  document.querySelectorAll('[data-bookmark-play]').forEach(button => button.onclick = () => {
    const bookmark = state.detail.bookmarks.find(item => item.id === button.dataset.bookmarkPlay);
    if (!bookmark || !setMomentRange(bookmark.start, bookmark.end)) return;
    state.viewStart = Math.max(0, bookmark.start - 2);
    if (!state.viewSeconds) state.viewSeconds = 30;
    loadVisual();
    playMoment();
  });
  document.querySelectorAll('[data-bookmark-edit]').forEach(button => button.onclick = () => {
    const bookmark = state.detail.bookmarks.find(item => item.id === button.dataset.bookmarkEdit);
    if (!bookmark || !setMomentRange(bookmark.start, bookmark.end)) return;
    state.bookmarkEditingId = bookmark.id;
    $('#moment-note').value = bookmark.note;
    updateMomentControls();
    $('#moment-note').focus();
  });
  document.querySelectorAll('[data-bookmark-delete]').forEach(button => button.onclick = async () => {
    const id = state.detail.id;
    const bookmarkId = button.dataset.bookmarkDelete;
    if (!window.confirm('Diesen gemerkten Bereich löschen?')) return;
    button.disabled = true;
    try {
      await api(`/api/recordings/${id}/bookmarks/${bookmarkId}`, {method: 'DELETE'});
      if (state.selectedId !== id) return;
      if (state.bookmarkEditingId === bookmarkId) state.bookmarkEditingId = null;
      showToast('Bereich gelöscht');
      await refreshDetail();
    } catch (error) { button.disabled = false; showToast(error.message); }
  });
  document.querySelectorAll('[data-transcript-edit]').forEach(button => button.onclick = event => {
    event.stopPropagation();
    const index = Number(button.dataset.transcriptEdit);
    state.transcriptEditingIndex = index;
    state.transcriptDraft = getTranscript().segments[index]?.text || '';
    renderDetail();
    $('#transcript-edit-text')?.focus();
  });
  if ($('#transcript-edit-form')) {
    $('#transcript-edit-text').oninput = event => { state.transcriptDraft = event.target.value; };
    $('#transcript-edit-cancel').onclick = () => {
      state.transcriptEditingIndex = null;
      state.transcriptDraft = '';
      renderDetail();
    };
    $('#transcript-edit-form').onsubmit = async event => {
      event.preventDefault();
      const id = state.detail.id;
      const button = event.currentTarget.querySelector('[type=submit]');
      button.disabled = true;
      try {
        await api(`/api/recordings/${id}/transcript/edit`, {
          method: 'PUT', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({index: state.transcriptEditingIndex, text: state.transcriptDraft}),
        });
        if (state.selectedId !== id) return;
        state.transcriptEditingIndex = null;
        state.transcriptDraft = '';
        showToast('Transkript korrigiert');
        await refreshDetail();
        await refreshList();
      } catch (error) { button.disabled = false; showToast(error.message); }
    };
  }
  document.querySelectorAll('.speaker-name-form').forEach(form => {
    const label = form.dataset.speakerLabel;
    const input = form.querySelector('input');
    input.oninput = () => { state.speakerDrafts[label] = input.value; };
    form.onsubmit = async event => {
      event.preventDefault();
      const id = state.detail.id;
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        await api(`/api/recordings/${id}/speaker-names`, {
          method: 'PUT', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({label, name: input.value}),
        });
        if (state.selectedId !== id) return;
        delete state.speakerDrafts[label];
        showToast('Sprechername gespeichert');
        await refreshDetail();
      } catch (error) { button.disabled = false; showToast(error.message); }
    };
  });
  document.querySelectorAll(".event-row[data-start], .transcript-segment[data-start], .chat-message[data-start]").forEach((row) => row.addEventListener("click", () => {
    const player = $("#audio-player");
    if (player) {
      state.rangePlayback = false;
      player.currentTime = Number(row.dataset.start);
      state.viewStart = Math.max(0, player.currentTime-2);
      if (!state.viewSeconds) state.viewSeconds = 30;
      loadVisual();
      player.play().catch(() => {});
    }
  }));
  document.querySelectorAll(".rerun-button[data-analyzer-id]").forEach((btn) => btn.addEventListener("click", async (event) => {
    event.stopPropagation();
    const analyzerId = btn.dataset.analyzerId;
    btn.disabled = true;
    btn.textContent = "…";
    try {
      await api(`/api/recordings/${state.detail.id}/rerun?analyzer_id=${analyzerId}`, { method: "POST" });
      showToast(`${analyzerId} neu gestartet`);
      await refreshDetail();
    } catch (error) {
      showToast(error.message);
      btn.disabled = false;
      btn.textContent = "↻";
    }
  }));
  document.querySelectorAll(".result-button[data-analyzer-id]").forEach((btn) => btn.addEventListener("click", () => {
    const analyzerId = btn.dataset.analyzerId;
    const result = analyzerId === 'whisper_cpp' ? getTranscript() : getResult(analyzerId);
    if (result) showModal(analyzerId, result);
  }));
}

async function loadVisual() {
  if (!state.detail || !$('#view-seconds')) return;
  const id = state.selectedId;
  const request = ++state.visualRequest;
  const duration = Number(state.detail.duration || 0);
  state.viewStart = Math.max(0, Math.min(state.viewStart, Math.max(0, duration-state.viewSeconds)));
  if (!state.viewSeconds) state.viewStart = 0;
  $('#view-seconds').value = String(state.viewSeconds);
  const slider = $('#view-position');
  slider.max = Math.max(0, duration-state.viewSeconds);
  slider.value = state.viewStart;
  slider.disabled = !state.viewSeconds || duration <= state.viewSeconds;
  try {
    const visual = state.viewSeconds && duration ? await api(`/api/recordings/${id}/visualization?start=${state.viewStart}&end=${Math.min(duration, state.viewStart+state.viewSeconds)}`) : getResult('waveform');
    if (id !== state.selectedId || request !== state.visualRequest) return;
    state.visual = visual || null;
    const start = visual?.start_seconds || 0;
    const end = visual?.end_seconds ?? duration;
    $('#view-range').textContent = `${formatDuration(start)} – ${formatDuration(end)}`;
    $('#view-label-start').textContent = formatDuration(start);
    $('#view-label-end').textContent = formatDuration(end);
    $('#view-help').textContent = visual?.visualization_version !== 2 ? 'Alte Übersicht: Waveform-Analyzer erneut ausführen. Zeitfenster funktionieren bereits.' :
      (visual?.spectrogram?.sampled ? 'Spektrum: zeitliche Stichproben; für Details auf 5–15 Sekunden zoomen. Waveform enthält alle Peaks.' : 'Zeitfenster verschieben oder auf ein Ereignis klicken.');
    state.specCache = null;
    drawVisuals();
  } catch (error) { if (id === state.selectedId) showToast(error.message); }
}

function setupCanvas(canvas) {
  const bounds = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(bounds.width * ratio));
  canvas.height = Math.max(1, Math.round(bounds.height * ratio));
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { ctx, width: bounds.width, height: bounds.height };
}

function soundHeatmapView() {
  const duration = Number(state.detail?.duration || 0);
  const first = state.viewSeconds ? Math.max(0, Math.min(state.viewStart, Math.max(0, duration - state.viewSeconds))) : 0;
  const last = state.viewSeconds ? Math.min(duration, first + state.viewSeconds) : duration;
  return {first, last: Math.max(first + 0.001, last)};
}

function soundHeatmapPoint(canvas, event) {
  const yamnet = getResult('yamnet') || {};
  const rows = getYamnetSummary(yamnet).filter(row => row.class_index != null)
    .sort((a, b) => b.active_seconds - a.active_seconds || b.hit_count - a.hit_count).slice(0, 30);
  const bounds = canvas.getBoundingClientRect();
  const x = event.clientX - bounds.left;
  const y = event.clientY - bounds.top;
  const left = 158, right = 14, top = 24, bottom = 30;
  const plotWidth = Math.max(1, bounds.width - left - right);
  const rowHeight = 20;
  const rowIndex = Math.floor((y - top) / rowHeight);
  if (x < left || x > bounds.width - right || rowIndex < 0 || rowIndex >= rows.length) return null;
  const view = soundHeatmapView();
  return {time: view.first + (x - left) / plotWidth * (view.last - view.first), row: rows[rowIndex]};
}

function nearestSoundFrame(yamnet, time, classIndex) {
  const frames = yamnet.frame_hits || [];
  let low = 0, high = frames.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (Number(frames[middle][0]) < time) low = middle + 1;
    else high = middle;
  }
  let closest = null;
  for (const index of [low - 1, low]) {
    if (index < 0 || index >= frames.length) continue;
    const distance = Math.abs(Number(frames[index][0]) + Number(yamnet.frame_duration_seconds || 0.96) / 2 - time);
    if (!closest || distance < closest.distance) closest = {frame: frames[index], distance};
  }
  if (!closest || closest.distance > Number(yamnet.frame_hop_seconds || 0.48) * 0.65) return null;
  return closest.frame[1].find(hit => Number(hit[0]) === Number(classIndex));
}

function drawSoundHeatmap() {
  const canvas = $('#sound-heatmap');
  const yamnet = getResult('yamnet') || {};
  if (!canvas || !state.detail) return;
  const rows = getYamnetSummary(yamnet).filter(row => row.class_index != null)
    .sort((a, b) => b.active_seconds - a.active_seconds || b.hit_count - a.hit_count).slice(0, 30);
  const rowHeight = 20;
  canvas.style.height = Math.max(150, 24 + rows.length * rowHeight + 30) + 'px';
  const {ctx, width, height} = setupCanvas(canvas);
  const left = 158, right = 14, top = 24, bottom = 30;
  const plotWidth = Math.max(1, width - left - right);
  const plotHeight = Math.max(1, height - top - bottom);
  const view = soundHeatmapView();
  const span = view.last - view.first;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0d141a';
  ctx.fillRect(0, 0, width, height);
  if (!rows.length) {
    ctx.fillStyle = '#8fa0a9';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('Keine Top-5-Treffer über dem Schwellenwert', left, top + 12);
  }
  ctx.font = '10px system-ui, sans-serif';
  rows.forEach((row, index) => {
    const y = top + index * rowHeight;
    ctx.fillStyle = row.label === state.selectedSoundLabel ? 'rgba(184,248,106,0.11)' :
      (index % 2 ? 'rgba(255,255,255,0.018)' : 'rgba(255,255,255,0.035)');
    ctx.fillRect(left, y, plotWidth, rowHeight);
    ctx.fillStyle = row.label === state.selectedSoundLabel ? '#b8f86a' : '#aab8bf';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    let label = row.label;
    while (label.length > 3 && ctx.measureText(label).width > left - 18) label = label.slice(0, -4) + '…';
    ctx.fillText(label, left - 10, y + rowHeight / 2);
    ctx.strokeStyle = 'rgba(213,227,234,0.045)';
    ctx.beginPath(); ctx.moveTo(left, y + rowHeight + 0.5); ctx.lineTo(width - right, y + rowHeight + 0.5); ctx.stroke();
  });
  const buckets = rows.map(() => new Float32Array(Math.max(1, Math.ceil(plotWidth))));
  const rowByClass = new Map(rows.map((row, index) => [Number(row.class_index), index]));
  const hop = Number(yamnet.frame_hop_seconds || 0.48);
  for (const frame of yamnet.frame_hits || []) {
    const frameStart = Number(frame[0]);
    const frameEnd = frameStart + hop;
    if (frameEnd <= view.first || frameStart >= view.last) continue;
    const xStart = Math.max(0, Math.floor((frameStart - view.first) / span * plotWidth));
    const xEnd = Math.min(buckets[0]?.length || 1,
      Math.max(xStart + 1, Math.ceil((frameEnd - view.first) / span * plotWidth)));
    for (const hit of frame[1]) {
      const rowIndex = rowByClass.get(Number(hit[0]));
      if (rowIndex == null) continue;
      for (let x = xStart; x < xEnd; x++) {
        buckets[rowIndex][x] = Math.max(buckets[rowIndex][x], Number(hit[1]));
      }
    }
  }
  rows.forEach((row, rowIndex) => {
    const hue = Math.round(rowIndex * 360 / Math.max(rows.length, 1));
    const y = top + rowIndex * rowHeight + 3;
    for (let x = 0; x < buckets[rowIndex].length; x++) {
      const probability = buckets[rowIndex][x];
      if (!probability) continue;
      const alpha = Math.min(0.92, 0.12 + probability * 0.86);
      ctx.fillStyle = 'hsla(' + hue + ', 78%, 58%, ' + alpha + ')';
      ctx.fillRect(left + x, y, 1.35, rowHeight - 6);
    }
  });
  const tickCount = 6;
  ctx.font = '9px system-ui, sans-serif';
  ctx.fillStyle = '#71838d';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let index = 0; index < tickCount; index++) {
    const ratio = index / (tickCount - 1);
    const x = left + ratio * plotWidth;
    const time = view.first + ratio * span;
    ctx.strokeStyle = 'rgba(213,227,234,0.11)';
    ctx.beginPath(); ctx.moveTo(x + 0.5, top); ctx.lineTo(x + 0.5, top + plotHeight); ctx.stroke();
    ctx.fillText(formatDuration(time), x, top + rows.length * rowHeight + 7);
  }
  const player = $('#audio-player');
  if (player && player.currentTime >= view.first && player.currentTime <= view.last) {
    const x = left + (player.currentTime - view.first) / span * plotWidth;
    ctx.strokeStyle = '#f2bd70';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + rows.length * rowHeight); ctx.stroke();
  }
  canvas.dataset.viewFirst = String(view.first);
  canvas.dataset.viewLast = String(view.last);
}

function drawVisuals() {
  const waveformCanvas = $("#waveform-canvas");
  const spectrogramCanvas = $("#spectrogram-canvas");
  if (!waveformCanvas || !spectrogramCanvas || !state.detail) return;
  drawSoundHeatmap();
  const waveform = state.visual || {};
  const vad = getResult("vad_silero") || getResult("vad_energy") || {};
  const { ctx, width, height } = setupCanvas(waveformCanvas);
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = "rgba(213,227,234,0.07)";
  ctx.lineWidth = 1;
  for (let y = 0.5; y < height; y += height / 4) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke(); }
  const viewStart = Number(waveform.start_seconds || 0);
  const duration = Math.max(0.001, Number(waveform.end_seconds ?? state.detail.duration ?? 1) - viewStart);
  (vad.events || []).forEach((event) => {
    if (event.end <= viewStart || event.start >= viewStart+duration) return;
    const x = ((Math.max(viewStart, event.start)-viewStart) / duration) * width;
    const w = ((Math.min(viewStart+duration, event.end) - Math.max(viewStart,event.start)) / duration) * width;
    ctx.fillStyle = "rgba(184,248,106,0.12)";
    ctx.fillRect(x, 0, Math.max(w, 2), height);
  });
  const selected = state.dragRange || (hasMomentRange() ? [state.rangeStart, state.rangeEnd] : null);
  if (selected) {
    const first = Math.max(viewStart, Math.min(...selected));
    const last = Math.min(viewStart + duration, Math.max(...selected));
    if (last > first) {
      const left = (first - viewStart) / duration * width;
      const right = (last - viewStart) / duration * width;
      ctx.fillStyle = 'rgba(133, 200, 255, 0.18)';
      ctx.fillRect(left, 0, right - left, height);
      ctx.strokeStyle = '#85c8ff';
      ctx.lineWidth = 2;
      for (const x of [left, right]) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke(); }
    }
  }
  const bins = waveform.waveform || [];
  if (bins.length) {
    const center = height / 2;
    ctx.strokeStyle = "#b8f86a";
    ctx.globalAlpha = 0.82;
    ctx.lineWidth = Math.max(1, width / bins.length * 0.55);
    bins.forEach((bin, index) => {
      const x = (index + 0.5) / bins.length * width;
      const min = center - Number(bin.max || 0) * center * 0.93;
      const max = center - Number(bin.min || 0) * center * 0.93;
      ctx.beginPath(); ctx.moveTo(x, min); ctx.lineTo(x, max); ctx.stroke();
    });
    ctx.globalAlpha = 1;
  }
  const player = $("#audio-player");
  if (player && Number.isFinite(player.currentTime)) {
    const x = ((player.currentTime-viewStart) / duration) * width;
    ctx.strokeStyle = "#f2bd70"; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
  }

  const spec = waveform.spectrogram;
  const specBounds = spectrogramCanvas.getBoundingClientRect();
  const cacheKey = `${specBounds.width}:${specBounds.height}:${window.devicePixelRatio}`;
  if (state.specCache?.canvas === spectrogramCanvas && state.specCache?.spec === spec && state.specCache?.key === cacheKey) return;
  state.specCache = {canvas: spectrogramCanvas, spec, key: cacheKey};
  const { ctx: specCtx, width: specWidth, height: specHeight } = setupCanvas(spectrogramCanvas);
  specCtx.clearRect(0, 0, specWidth, specHeight);
  if (!spec?.values?.length) { specCtx.fillStyle = "rgba(143,160,169,0.3)"; specCtx.font = "11px sans-serif"; specCtx.fillText("Spektrogramm wird mit NumPy erzeugt", 3, 18); return; }
  const rows = spec.values;
  const cellW = specWidth / rows.length;
  const cellH = specHeight / rows[0].length;
  // Render without gaps by using floor and adding 1px overlap
  rows.forEach((column, xIndex) => column.forEach((value, yIndex) => {
    const x = Math.floor(xIndex * cellW);
    const y = Math.floor(specHeight - (yIndex + 1) * cellH);
    const w = Math.ceil((xIndex + 1) * cellW) - x + 1;
    const h = Math.ceil(specHeight - yIndex * cellH) - y + 1;
    const hue = 190 - Number(value) * 155;
    specCtx.fillStyle = `hsla(${hue}, 75%, ${20 + Number(value) * 58}%, ${0.18 + Number(value) * 0.82})`;
    specCtx.fillRect(x, y, w, h);
  }));
}

function schedulePolling() {
  window.clearTimeout(state.pollTimer);
  const pending = state.detail?.jobs?.some((job) => ["queued", "running"].includes(job.status)) || ["queued", "normalizing", "processing"].includes(state.detail?.status);
  if (pending) state.pollTimer = window.setTimeout(refreshDetail, 1200);
}

async function uploadFiles(files) {
  if (state.importing) return showToast('Ein Import läuft bereits.');
  state.importing = true;
  let done = 0, failed = 0;
  for (const file of Array.from(files)) {
    $('#import-progress').textContent = `Import ${done+1}/${files.length}: ${file.name}`;
    const form = new FormData();
    form.append('file', file, file.name);
    try {
      await api('/api/import', {method: 'POST', body: form, headers: {'X-File-Modified': String(file.lastModified)}});
    } catch (error) { failed++; showToast(`${file.name}: ${error.message}`); }
    done++;
    if (done % 20 === 0) await refreshList();
  }
  state.importing = false;
  $('#file-input').value = '';
  $('#import-progress').textContent = `${done-failed} importiert, ${failed} fehlgeschlagen.`;
  await refreshList();
}

async function loadTags() {
  const tags = await api('/api/tags');
  $('#known-tags').innerHTML = tags.map(t => `<option value="${escapeHtml(t.tag)}"></option>`).join('');
}

function setupUpload() {
  const input = $('#file-input'), dropzone = $('#dropzone');
  input.addEventListener('change', () => uploadFiles(input.files).catch(e => { state.importing = false; showToast(e.message); }));
  ['dragenter','dragover'].forEach(type => dropzone.addEventListener(type, event => { event.preventDefault(); dropzone.classList.add('is-dragging'); }));
  ['dragleave','drop'].forEach(type => dropzone.addEventListener(type, event => { event.preventDefault(); dropzone.classList.remove('is-dragging'); }));
  dropzone.addEventListener('drop', event => uploadFiles(event.dataTransfer.files).catch(e => { state.importing = false; showToast(e.message); }));
}

function setupLibrary() {
  const form = $('#library-filters');
  form.addEventListener('submit', e => e.preventDefault());
  const refresh = () => { state.offset = 0; refreshList().catch(e => showToast(e.message)); };
  form.addEventListener('input', () => { clearTimeout(state.searchTimer); state.searchTimer = setTimeout(refresh, 300); });
  form.addEventListener('reset', () => setTimeout(refresh, 0));
  $('#page-prev').onclick = () => { state.offset = Math.max(0, state.offset-state.limit); refreshList().catch(e => showToast(e.message)); };
  $('#page-next').onclick = () => { state.offset += state.limit; refreshList().catch(e => showToast(e.message)); };
}

window.addEventListener("resize", () => { window.clearTimeout(state.resizeTimer); state.resizeTimer = window.setTimeout(drawVisuals, 100); });
window.addEventListener("DOMContentLoaded", async () => {
  setupUpload();
  setupLibrary();
  loadTags().catch(error => showToast(error.message));
  $("#refresh-button").addEventListener("click", () => refreshList().catch(e => showToast(e.message)));
  try { await refreshList(); } catch (error) { showToast(error.message); renderEmpty(); }
});
