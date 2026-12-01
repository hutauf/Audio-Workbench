# Audio Workbench v0.3

Ein bewusst kleiner, lokaler Prototyp für die geplante Audio-Analyse-Workbench.
Die Aufnahme kommt zunächst immer von außen, etwa vom Diktiergerät, Smartphone,
Google Recorder oder einer Smartwatch. Die App enthält keinen Recorder.

## Installation

### Agenten-Setup (empfohlen)

Die Einrichtung ist absichtlich kein Shell-Skript mehr. Lies
[setup.md](setup.md) und kopiere den kompletten Inhalt in einen Coding-Agenten,
der Zugriff auf den Projektordner hat. Der Agent erkennt Windows, Linux oder
macOS, legt ein `.venv` an, installiert die Python-Abhängigkeiten, lädt die
öffentlichen Modelle und prüft das Ergebnis. Er verwendet dabei den passenden
Python-/Pfadstil des Betriebssystems.

Der Setup-Prompt fragt nach einem passenden lokalen CPU-Profil. Ohne Antwort
bleibt es bei der Baseline ohne Modelldownloads. Nach deiner Wahl richtet er ein:

- Silero VAD, YAMNet und Whisper.cpp in der gewünschten Größe (tiny bis large-v3)
- die passenden optionalen Python-Laufzeiten
- optional BirdNET, sofern gewünscht und auf der Plattform verfügbar
- eine passende `whisper-cli`-Binary für das Betriebssystem

Die Sprecher-Diarisierung bleibt standardmäßig deaktiviert. Sie benötigt zwei
zusätzliche ONNX-Dateien; der direkte Hugging-Face-Download von
`pyannote/segmentation-3.0/pytorch_model.bin` ist dafür weder freigeschaltet
noch das passende Format für den vorhandenen sherpa-onnx-Adapter. Der Agent
kann die öffentliche, konvertierte sherpa-onnx-Variante einrichten, wenn du das
ausdrücklich möchtest.

`setup.sh` wird nicht benötigt und ist bewusst entfernt: Die frühere Datei war
Linux-/Bash-spezifisch, installierte nicht alle ML-Laufzeiten und meldete
teilweise fehlerhafte Modelldownloads als erfolgreich.

### Manuelle Installation

Voraussetzungen:

- Python 3.10 oder neuer
- FFmpeg im `PATH`

Windows (PowerShell):

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip wheel
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe server.py
```

Linux/macOS:

```bash
python3 -m venv .venv
./.venv/bin/python -m pip install --upgrade pip wheel
./.venv/bin/python -m pip install -r requirements.txt
./.venv/bin/python server.py
```

Die manuelle Minimalinstallation startet die Baseline. Für die optionalen
Analyzer müssen zusätzlich die in [setup.md](setup.md) beschriebenen
Laufzeiten, Modelle und Umgebungsvariablen vorhanden sein.

## Start

Die mitgelieferten Starthelfer erkennen vorhandene optionale Modelle und
registrieren keinen Analyzer für Dateien, die fehlen.

Windows (PowerShell):

```powershell
.\start.ps1
```

Linux/macOS:

```bash
./start.sh
```

Ohne Starthelfer kann der Server direkt über den jeweiligen `.venv`-Interpreter
gestartet werden; dann werden optionale Modelle nur über zuvor gesetzte
Umgebungsvariablen oder die lokale Whisper-Konfiguration aktiviert.
Die Modellwahl, Sprache und CPU-Threads werden in `settings.local.json`
gespeichert; Format und Speicherhinweise stehen in [setup.md](setup.md).

Danach im Browser `http://127.0.0.1:8787` öffnen. Der Default ist absichtlich
`127.0.0.1`. Bei `0.0.0.0` sollte der Port nur im vertrauenswürdigen Heimnetz
erreichbar sein. Es gibt im Prototyp noch keine Benutzerverwaltung und keine
Verschlüsselung.

## Was der Prototyp bereits zeigt

1. Import beliebiger FFmpeg-kompatibler Audioformate
2. Unverändertes Original und separate normalisierte Arbeitskopie
3. SQLite-Metadaten und lokale Dateiablage unter `data/recordings/<id>/`
4. Persistente SQLite-Queue mit einem lokalen Worker, Neustart-Wiederaufnahme und optionalen ML-Plugins
5. Audio-Profil mit Dauer, RMS, Peak und Crest Factor
6. Waveform/Spektrogramm über die ganze Aufnahme plus verschiebbare 5–60-Sekunden-Detailfenster
7. Energie-basierte Sprachaktivität als austauschbare VAD-Baseline
8. Mono-Analyse mit Transkript, Sprechern, Sound Events und optional BirdNET; keine räumliche Mehrkanalanalyse
9. gekapselte Adapter für Silero VAD, sherpa-Diarisierung, YAMNet und whisper.cpp
10. Bibliothek mit 50 Aufnahmen pro Seite, Mehrfachimport, Tags, Datums-/Statusfiltern und Sortierung
11. Lokale Volltextsuche in Dateinamen, Transkripten, Tags und Geräuschklassen mit Zeitstempel-Treffern
12. Zeitbereiche mit Notizen merken, wiederholt abspielen und als WAV oder Transkript exportieren
13. Transkriptsegmente korrigieren und erkannte Sprecher pro Aufnahme benennen

## Bereiche merken und exportieren

Öffne eine Aufnahme und ziehe auf der Waveform über den gewünschten Bereich.
Alternativ kannst du Start und Ende an der aktuellen Abspielposition setzen oder
als Sekunden, `Min:Sek` oder `Std:Min:Sek` eingeben. „Bereich abspielen“ stoppt
am Ende der Auswahl; „Wiederholen“ startet ihn dort erneut. Eine Notiz speichert
den Bereich dauerhaft in der Merkliste. Gespeicherte Bereiche lassen sich
abspielen, bearbeiten und löschen.

Der WAV-Download enthält nur die ausgewählten Frames der normalisierten
16-kHz-Mono-Arbeitskopie. Transkripte lassen sich vollständig oder für den
ausgewählten Bereich als TXT, SRT oder VTT herunterladen. SRT/VTT-Zeiten eines
Auszugs beginnen bei 0:00 und passen damit zum exportierten Clip. Für
Transkript-Downloads muss zuvor ein Whisper-Ergebnis mit zeitbezogenen Segmenten
vorliegen. Die Auswahl übernimmt ganze Transkriptsegmente, die den Bereich
überlappen; ein einzelnes Segment wird nicht wortgenau zugeschnitten.

## Transkripte korrigieren und Sprecher benennen

Im Transkript kann jedes Segment über „Korrigieren“ bearbeitet werden. Leerer
Text entfernt ein falsch erkanntes Segment aus dem Export. Sobald du ein
Segment änderst, speichert die App eine eigene, bearbeitbare Fassung des
gesamten Transkripts. Die ursprüngliche Whisper-Ausgabe bleibt unverändert.
Die korrigierte Fassung erscheint in der Ansicht, der Konversation, der Suche
und in TXT-, SRT- und VTT-Downloads. Ein erneuter Whisper-Lauf ersetzt nur das
generierte Ergebnis; die Korrekturen bleiben aktiv. Wenn sich die neue Ausgabe
unterscheidet, zeigt die Transkriptansicht einen Hinweis zum Prüfen.

Wenn die Sprecheranalyse verfügbar ist, kannst du unter „Sprecher benennen“
jedem erkannten Label einen Namen geben. Diese Namen erscheinen in der
Konversation, der Sprecheransicht und vor den zugeordneten Zeilen im Export.
Eine leere Eingabe entfernt den Namen. Die Namen bleiben nach einem erneuten
Analyzer-Lauf gespeichert; prüfe danach die Zuordnung, falls das Modell die
Sprecherlabels anders vergeben hat. Korrekturen und Namen liegen in eigenen
SQLite-Tabellen und ändern keine Analyzer-Ergebnisse.

## Große Sammlungen und lange Aufnahmen

Beispiel: links „Katze“ eingeben, Quelle „Geräusche / Tierstimmen“ wählen und
einen Treffer anklicken. Die Suche berücksichtigt auch YAMNet-Labels Cat,
Meow und Purr. Voraussetzung sind vorhandene Analyseergebnisse; die Suche
selbst benötigt kein Modell. Transkriptwörter und Dateinamen funktionieren
ebenso. Tags werden rechts an der geöffneten Aufnahme vergeben.

Statt 10.000 Aufnahmen auf einmal zu laden, liefert der Server nur die aktuelle
Seite. Lange Audios lassen sich über Übersicht, Zeitfenster und Abspielposition
navigieren. Die ML-Eingabe wird für Whisper, YAMNet, Silero und BirdNET in
5-Minuten-Abschnitte aufgeteilt. Alle aktuellen Arbeitskopien sind Mono/16 kHz;
Originale bleiben erhalten. Mehrkanalige Eingaben werden heruntergemischt.

Die Suche ist **noch keine semantische Embedding-Suche**. Ebenfalls offen:
Streaming-Uploads über 512 MiB, segmentweise Ergebnis-APIs für extrem lange
Transkripte und separate höher abgetastete Mono-Kopien für Vogelstimmen.
Die ausführliche Begründung, Modellgrenzen und nächsten Schritte stehen in
[DESIGN.md](DESIGN.md).

Tests ohne Setup-Ausführung oder Modelldownload:

```text
python -m unittest discover -s tests -v
```

Im eingerichteten Projekt dafür den jeweiligen `.venv`-Interpreter verwenden.

## Architekturentscheidung

Die Audioaufnahme ist das Primärobjekt. Ein Analyzer bekommt den Pfad zur
normalisierten Arbeitskopie und schreibt ein JSON-Ergebnis. Die UI kennt die
konkreten Berechnungen nur über `analyzer_id`, Status und Payload.

Die drei Baseline-Analyzer sitzen zunächst in `server.py` in `ANALYZERS`:

```python
"vad_energy": {
    "name": "Sprachaktivität",
    "run": vad_energy,
}
```

Ein späterer Analyzer kann dieselbe Schnittstelle verwenden:

```python
def run_new_analyzer(normalized_path: Path) -> dict:
    return {
        "type": "timeline",
        "events": [
            {"start": 12.4, "end": 15.8, "label": "bird", "confidence": 0.91}
        ],
    }
```

Die optionalen ML-Adapter liegen in `analyzers/` und werden erst durch einen
lokalen Modellpfad aktiviert. Ohne diesen Pfad startet die Workbench weiter
ohne ML-Abhängigkeiten. Die vollständige Konfiguration beschreibt
[setup.md](setup.md); insbesondere müssen fehlende Modelle nicht per
Umgebungsvariable vorgetäuscht werden.

Der entscheidende Vertrag bleibt gleich: normalisierte WAV hinein, JSON mit
Zeitsegmenten, Labels und Metadaten heraus. Ein Modul kann damit später ohne
Umbau der UI in einen eigenen Worker oder Container verschoben werden.


## Gemini Transcribe auf dem Raspberry Pi

`AUDIO_WORKBENCH_TRANSCRIPTION_PROVIDER=gemini` ersetzt die lokale Whisper-Ausführung
durch die dedizierte `gemini-3.5-transcribe` API (gleicher Modellname wie Stimmraum).
`AUDIO_WORKBENCH_GEMINI_API_KEY_FILE` verweist auf eine geschützte Datei außerhalb
des Repositories mit dem reinen API-Key; alternativ wird `GEMINI_API_KEY` gelesen.
Die systemd-Konfiguration enthält nur den Dateipfad, keinen Schlüssel.

Audio wird weiterhin sequentiell in Blöcken von 300 Sekunden mit Kontext verarbeitet.
Der Adapter lädt Audio zu Google hoch und verwendet die Interactions API.
Nach jeder Anfrage fordert er die Löschung des Uploads an. Fehlt bei mindestens
einem Block die Löschbestätigung, zeigt die Aufnahmeansicht einen Hinweis.
Der Adapter gruppiert die Wörter anhand ihrer Zeitstempel zu kurzen
Sprechabschnitten und behält die Sprecherlabels.
Bei API-, Quoten- oder Zeitstempelfehlern scheitert der Job sichtbar; es gibt weder
einen lokalen Modell-Fallback noch automatische Wiederholungsversuche.

Die historische Analyzer-ID `whisper_cpp` bleibt für Suche, Korrekturen und
Transkript-Downloads erhalten. Anzeigename und Ergebnis-Metadaten nennen Gemini.

Native Sprecherlabels werden beim Lesen des wirksamen Transkripts als
Sprecher-Zeitbereiche bereitgestellt. Damit funktionieren die vorhandene
Chatansicht, Sprecherbenennung und benannte TXT-/SRT-/VTT-Exporte auch ohne
separaten lokalen Diarisierungsjob. Vorhandene Aufnahmen profitieren direkt;
es werden weder Ergebnisse umgeschrieben noch zusätzliche API-Aufrufe ausgelöst.
Transkriptkorrekturen behalten ihre eigene Sprecherzuordnung auch dann, wenn
eine neuere Analyse vorliegt. Überlappende Stimmen werden ihrem ursprünglichen
Transkriptsegment zugeordnet, statt über zeitliche Überlappung neu geschätzt.

Gemini vergibt Sprecherlabels pro API-Aufruf. Bei blockweiser Analyse sind sie
deshalb als `block_N/label` getrennt und werden als „Block N · Sprecher M“
angezeigt. Eine Wiedererkennung über Block- oder Aufnahmegrenzen wird daraus
nicht abgeleitet; Namen können pro Block vergeben werden.
