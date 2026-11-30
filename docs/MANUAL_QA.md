# Manual QA Checklist

This is the checklist the user completes on the iPad. Claude and the automated tests do not tick any box. Leave a box unchecked when a check fails, is skipped or is not run.

How to record a timing or accuracy test: copy its template, then fill in the target line (already printed from the spec), the date, the iPad and iPadOS version, the app commit (`git rev-parse --short HEAD` in the checkout you tested), the piano and iPad position, and the result. Count missed, extra, uncertain, duplicate and skipped notes where the test asks for them. Keep single notes, repeated notes, chords and bass in separate records.

Microphone and audio output cannot be fully automated. Every item below needs a person at the piano and the iPad.

## Setup

- [ ] All dependencies installed (frontend and backend), see `README.md` Development
- [ ] ffmpeg installed and in PATH
- [ ] Deno installed
- [ ] App builds successfully (`just build`)

## Microphone and detection

### Single-pass detection (item 01)

<!-- item:01 -->

- [ ] On the iPad, open **Input detail** and play continuously. Record `infer` before and after this change. A large drop is expected, but the desktop 2x result is not guaranteed.

```text
Target: a large drop in infer compared with the value before the change (no number set in the spec)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
infer before:            ms
infer after:             ms
```

- [ ] Play for **30 minutes**. The `tensors` value in Input detail should stay flat, and Safari should not reload.

```text
Target: tensors flat for 30 minutes; Safari does not reload
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
```

- [ ] Compare missed and false key lights for single notes, chords, quiet bass and room noise, using the records in **Mic accuracy records** below. The direct run uses a different audio context from the old one. **If accuracy is clearly worse, stop before merging 02A and report it.** The fallback is to rebuild the old second window: the last 11,520 samples followed by 32,324 zeros, using frames 15-43. Opus must approve that change first.
- [ ] Finish a song, press Stop, switch apps and lock the iPad. The microphone indicator should turn off each time. Record each try.

### Onset events (item 02)

<!-- item:02 -->

Run these after both halves of spec 02 (S1 and S2) are merged.

- [ ] Play Ode to Joy's repeated Es with normal, short gaps. Each strike should score once, with no need to wait for silence.

```text
Target: one score per strike; no wait for silence
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Duplicate (one strike, two notes):
Missed:
```

- [ ] Play five C major scales in quavers at 120 BPM and five in semiquavers at 100 BPM. Record notes played, scored, missed, extra and skipped. Skipped audio should show in Input detail and be unknown, not missed.

```text
Target: no target set in the spec; record every count
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Notes played:
Scored:
Missed:
Extra:
Skipped:
Uncertain:
Duplicate:
```

- [ ] Repeat single notes and chords with and without the pedal. Check whether one strike sends more than one note. Record the results in **Repeated notes** and **Chords** below.
- [ ] Start Listen. The falling notes should line up with the sound, not run ahead.

```text
Target: falling notes line up with the sound (no number set in the spec)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
```

- [ ] Unplug or switch the audio input, lock the iPad and switch apps. Each should stop the run without adding misses.
- [ ] **If repeated notes or scales have not clearly improved, stop before Phase 2.**

### Capture resampler (item 13)

<!-- item:13 -->

- [ ] In **Input detail**, check the iPad sample rate. If it is 48,000 Hz, compare false low-note lights before and after with high notes and room noise. If it is 44,100 Hz, this change should make less difference.

```text
Target: no number set in the spec; record the sample rate and the before/after false low-note counts
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Sample rate (Input detail):   Hz
False low-note lights before:
False low-note lights after:
```

- [ ] In the same quiet room, play a chromatic scale and a few quiet bass notes. Check that no range became noticeably worse. Record the results in **Bass** below.

### Mic accuracy records

These records are used by items 01, 02, 11 and 13. Keep each category separate. The target for accuracy is not set in the specs: agree the recall and false-note limits with Opus first (spec 17).

#### Single notes

```text
Target: not set in the specs; agree the limits with Opus
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Missed:
Extra:
Uncertain:
Duplicate:
Skipped:
```

#### Repeated notes

```text
Target: not set in the specs; agree the limits with Opus
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Missed:
Extra:
Uncertain:
Duplicate:
Skipped:
```

#### Chords

```text
Target: not set in the specs; agree the limits with Opus
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Missed:
Extra:
Uncertain:
Duplicate:
Skipped:
```

#### Bass

```text
Target: not set in the specs; agree the limits with Opus
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Missed:
Extra:
Uncertain:
Duplicate:
Skipped:
```

#### Room noise

```text
Target: not set in the specs; agree the limits with Opus
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
False notes (Extra):
Uncertain:
```

## Provisional feedback (expected notes)

### Expected notes (item 05)

<!-- item:05 -->

Use the real piano and iPad at the usual practice position. First check that detection works normally with **Input detail** open.

- [ ] In Timed mode, play 10 repeats each of C3, C4, C5 and C6 at soft and normal volume. Use 240 fps video that includes the key, its sound and the screen. Compare the attack with the first provisional change.

```text
Target: 150 ms for at least 90% of notes
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Notes measured (of 80):
Notes within 150 ms:
```

- [ ] Choose songs with C4 expected. At each expected C4, play B3, C#4, C3, C5 and G4 instead, 10 times each. Count provisional C4s. The final score must never treat these as C4 because of provisional feedback.

```text
Target: fewer than 5% provisional C4s across all 50 notes; final score never treats them as C4
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Notes played (of 50):
Provisional C4 count:
Final-score C4 count (Extra):
```

- [ ] Repeat with the sustain pedal, C major chords, repeated notes, talking, page turns and key noise. Use one copy of this record for each condition.

```text
Target: same as the two tests above
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Condition (pedal / chords / repeated notes / talking / page turns / key noise):
Result:
Provisional C4 count:
Extra:
Missed:
```

- [ ] In Wait mode, check that a provisional note never moves the song forward until Basic Pitch confirms it.
- [ ] Play for 10 minutes. There should be no clicks, dropped audio, rising `skipped` value or unusual iPad heat.

```text
Target: no clicks, no dropped audio, skipped does not rise, no unusual heat
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
skipped at start:
skipped at end:
```

- **If false feedback is distracting or audio becomes less reliable, leave out this branch.** The rest of the plan does not depend on it.

## Mic setup

### Setup run and timing (item 11)

<!-- item:11 -->

- [ ] Run setup with the iPad in its normal position. Run it three times. If the timing corrections differ by more than 60 ms, do not save them.

```text
Target: timing corrections within 60 ms of each other; if not, do not save them
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Run 1: quiet RMS / gate / loud peak / timing spread / timing correction:
Run 2: quiet RMS / gate / loud peak / timing spread / timing correction:
Run 3: quiet RMS / gate / loud peak / timing spread / timing correction:
```

- [ ] After saving, play softly, loudly and in the bass, then with usual room noise. Check for missed and false notes, using **Mic accuracy records** above. If results are worse, use **Forget this microphone**.
- [ ] Play a piece with a click. After correction, notes played on the beat should be centred near 0 ms. If they feel correct but the app consistently says otherwise, repeat the timing step.

```text
Target: notes played on the beat are centred near 0 ms
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Measured centre (ms):
```

- [ ] Restart the app and play again. Check that the saved setup is used. If you have another mic, check that it does not use the first mic's setup.
- [ ] Start Play during setup, switch apps during setup, and deny microphone access. Play should keep working when it takes over, and the mic indicator should turn off in the other cases.

## Game modes

### Wait and timed modes (item 06)

<!-- item:06 -->

- [ ] In Wait mode, play Ode to Joy slowly, then faster than its set tempo. There should be no fixed pause between notes.
- [ ] Play the opening repeated Es. Each needs its own strike.

```text
Target: each strike needs its own strike; one strike does not complete two notes
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Duplicate:
Missed:
```

- [ ] Play the chord song with all notes together, as a slow roll, and leaving out one note. Add the missing note within 3 seconds.

```text
Target: missing note added within 3 seconds
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Time to add the missing note (s):
```

- [ ] If one strike sometimes completes two repeated notes, record the time between its two detections. Only change `REPEAT_GUARD_S` if it is within the allowed range.

```text
Target: allowed range for REPEAT_GUARD_S is 0.06 to 0.1 s (frontend/src/game/wait-judge.ts; the value there is 0.08)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Gap between the two detections (s):
```

### Part practice (item 07)

<!-- item:07 -->

The current app labels the accompaniment option **Show silently**, not **Show**.

- [ ] In a two-hand score, practise each hand. Check its notes and total.
- [ ] Try **Show silently**, **Hide** and **Play along** with headphones. Accompaniment should match the falling notes and stop immediately when you press Stop.

```text
Target: up to 0.25 s of notes may already be scheduled after Stop
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Measured time after Stop (s):
```

- [ ] Without headphones, note how many accompaniment notes the mic hears. Extra notes are expected, so this is not the recommended setup.

```text
Target: no target; record the count (headphones are the recommended setup)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Extra (accompaniment notes heard):
```

### Section loops (item 08)

<!-- item:08 -->

- [ ] Loop two bars at a comfortable speed for 10 laps. Check that the timing does not drift, and that late notes do not score in the next lap.

```text
Target: no timing drift over 10 laps; late notes do not score in the next lap
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Late notes that scored in the next lap (should be 0):
```

- [ ] Start and end the range with the same note. Play correctly, then leave out the first note of one lap. Only that note should be missed.

```text
Target: only the left-out note is missed
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Missed:
```

- [ ] Turn on **Speed up 5% after 3 clean passes**. After three **confirmed** clean laps, speed should increase at the start of a later lap, not during one. Unknown audio should neither help nor reset progress.

```text
Target: speed rises only at the start of a lap, after 3 confirmed clean laps
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
```

- [ ] Try a one-bar loop, a pickup bar and Wait mode.
- [ ] Set a loop and press Listen. It should start at the loop's start, not at the beginning of the song. Check what happens at the loop's end.

### Practice tempo, metronome and count-in (item 09)

<!-- item:09 -->

- [ ] Use headphones. Compare the click, beat light, falling notes and Listen at 25%, 50%, 75% and 100%. They should stay together.

```text
Target: click, beat light, falling notes and Listen stay together at 25, 50, 75 and 100%
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
```

- [ ] Change speed during Play and Listen, including near a beat and a loop's end. The song should not jump. A held Listen note may stop, but no note should play twice.

```text
Target: no jump; no note plays twice
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Duplicate:
```

- [ ] Check the count-in for 3/4, 6/8 and a pickup song. The current rule is one bar when it is 6 s or less, otherwise two beats or one beat (`MAX_COUNT_IN_S` in `frontend/src/game/metronome.ts`).

```text
Target: count-in matches the meter of each song
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
3/4 / 6/8 / pickup song:
```

- [ ] Without headphones, play a section with clicks on and off. Compare extra notes. If clicks add notes, use the beat light without clicks.

```text
Target: no target; record the extra count with clicks off and on
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Extra (clicks off):
Extra (clicks on):
```

### Practice feedback (item 10)

<!-- item:10 -->

- [ ] Play one section correctly, then repeat it with a missed note, a wrong neighbouring note, an early note and a late note. Check each result after calibration in the Results panel (Correct, Early, Late, Missed, Extra).

```text
Target: each result matches its case after calibration
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Missed case:
Wrong neighbour case:
Early case:
Late case:
```

- [ ] Play single low notes with the sustain pedal. Harmonics may be uncertain, but should not often be called extra. Record the count for 20 notes.

```text
Target: should not often be called extra (no number set in the spec)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Notes played: 20
Extra:
Uncertain:
```

- [ ] Tap a weak-bar button (**Practise bar N** in the Results panel) on the iPad. The mic should start without another tap, and the correct bar should loop.
- [ ] Check the score line after a run. It should show the running score (`Hit x / y`) and then `Done!` with the total.

## Scores and notation

### Rhythm analysis (item 03)

<!-- item:03 -->

- [ ] After Part A of spec 03 is merged, install the ML tools in the main checkout with `uv sync --extra ml`, then transcribe a short **solo piano** recording with a steady beat. The first run downloads a beat model of about 78 MB. Check that the job finishes and the GPU still works.

```text
Target: job finishes; GPU still works after the run (model download about 78 MB)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
```

- [ ] Use 10-20 short pieces with known scores: 3/4, 4/4, 6/8, pickups, dotted rhythms, triplets, ties, rests, rubato, pedalling and crossed hands. For each piece, record the half/double-tempo errors, wrong bar lines, and note values or hands that need fixing per bar. Do not use pieces from a model's training data to claim accuracy. Copy this record for each piece.

```text
Target: not set in the spec; record every count for each piece
Piece (1 of 10-20) and its features:
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Half/double-tempo errors:
Wrong bar lines:
Bars with note values or hands to fix (bar numbers):
```

- [ ] Check a score in MuseScore. It should open without errors or incomplete bars.
- [ ] After Part C of spec 03 is merged, fix half or double tempo, a bar line, a 6/8 time signature, a triplet rhythm and a note's hand. Reload the app and check that each fix remains.
- [ ] Choose **Analyse again** for one of the four songs with a saved link. Check that its transcription and fixes remain. Links may no longer work. The two songs without links need their original audio and a new upload.

### MusicXML notation (item 04)

<!-- item:04 -->

- [ ] Upload a MusicXML score again after Phase 2. Compare it with MuseScore or another notation app. Check dots, rests, beams, ties, accidentals, voices, pickups, repeats and signatures.
- [ ] On the iPad, load your longest score. Record its loading time, then play for five minutes. Scrolling should be smooth, and Safari should not reload. If loading takes over 5 seconds or Safari reloads, report the score's bar count.

```text
Target: loading under 5 seconds; Safari does not reload during five minutes of play
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Loading time (s):
Bar count of the score:
```

- [ ] Scroll ahead with a finger during playback. The score should stay there for three seconds, then return to the current position.

```text
Target: the score stays for 3 seconds after a finger scroll, then returns to the current position
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Measured hold (s):
```

- [ ] Try zoom in landscape and portrait.
- [ ] Open an older saved MusicXML song. It should still work with the simple staff, but needs a new upload to show full notation.

## Songs and library

### Library (item 14)

<!-- item:14 -->

- [ ] Open the app with your current library. Each saved song still appears and opens, and Listen still works.

### Lazy library (item 15)

<!-- item:15 -->

- [ ] Open your full library on the iPad. The list should appear without waiting for every song to load.
- [ ] Select songs quickly. The heading, notes and score should always match.
- [ ] Import a recording, then select another song while it runs. The app should stay on that song when the import finishes.

### Built-in songs and saved uploads

- [ ] Built-in songs load and play correctly (Ode to Joy, Twinkle Twinkle, Chords: C – F – G – C).
- [ ] Uploading a MIDI and a MusicXML file works; the **Practise** selector (all notes, a hand, or a part) changes the notes.
- [ ] Uploaded songs survive a reload (they are stored under `work/` on the server).

## Imports and server limits (item 19)

<!-- item:19 -->

- [ ] Start the server with `just host`. On the iPad, open a song, upload a short recording and import a YouTube link.
- [ ] Start the normal development app and upload MIDI. Development access should still work.
- [ ] With three conversions active, start another. The app should show the busy message. Try again after one finishes.

```text
Target: a fourth conversion is refused with the busy message while three are active (MAX_ACTIVE_JOBS is 3 in backend/app/config.py)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
```

- [ ] Upload a `.wav` or `.mp3` file. The server's progress messages should appear, and the transcribed song should land in the Library and be selected. This needs `uv sync --extra ml` on the server.
- [ ] An audio file over 15 minutes is refused, with the limit shown in the status line.
- [ ] Uploading PDFs, images or a compressed `.mxl` shows an error message. The current app shows a generic conversion error for these; see the Legacy parity section.
- [ ] YouTube conversion works and shows progress, and the song appears in the Library.

## Playback and Listen

### Listen and piano sounds (item 16)

<!-- item:16 -->

- [ ] Block the iPad's internet access while keeping it on the same Wi-Fi as the Orpheus server. Listen should use **Piano sound**.
- [ ] For the synth test, stop the server after opening the app but before pressing Listen. Check the synth message. Restart the server, press **Retry piano sounds**, and check that the piano loads.
- [ ] Listen plays with piano sound and visuals in time; Stop works.

## iPad layout, screen and performance (item 12)

<!-- item:12 -->

- [ ] On your iPad, check both orientations, Safari's narrow and wide address bars, and Split View if you use it. The app should not scroll sideways, and controls should be easy to tap. jsdom tests cannot confirm this.
- [ ] During Play, do not touch the screen for longer than your Auto-Lock time. Then switch apps and return. After Play stops, check that the screen can lock normally.

```text
Target: the screen stays awake during Play (Wake Lock) and can lock normally after Play stops
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Auto-Lock setting used (min):
```

- [ ] Compare canvas sharpness and key width before and after. Check a song that uses low bass and high treble notes.
- [ ] Press an on-screen key, then slide off it. Also press chords with several fingers. No key should stay lit.

```text
Target: no key stays lit after release or slide-off
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Keys stuck lit:
```

- [ ] Rotate the iPad during Play. The position, loop and speed should stay the same.
- [ ] Play a long score for 10 minutes. Check smoothness, heat and battery use.

```text
Target: no target set in the spec; record smoothness, heat and battery use
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
```

## Replay recordings (item 17)

<!-- item:17 -->

- [ ] Make 5-10 short iPad recordings at your normal piano: single notes, repeated notes, scales, chords, quiet bass, pedal and room noise. Record near the app's usual mic position, but note that Voice Memos can process audio differently from Safari. These tests cannot replace live checks.

```text
Target: no target; record how many recordings were made
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Recordings made:
```

- [ ] Export each recording as a supported WAV file and label its note starts. Put **both** files (`name.wav` and `name.json`) in `frontend/replay/recordings/` in the checkout where you run the test, then run `npm run test:replay` in `frontend`. Recordings are private and are not committed.
- [ ] Agree with Opus on recall and false-note limits for single notes, repeated notes, chords and bass. Later, this can become a local check.

```text
Target: limits to be agreed with Opus (not set in the spec)
Date:
iPad and iPadOS:
App commit:
Piano and iPad position:
Result:
Single notes recall limit / false-note limit:
Repeated notes recall limit / false-note limit:
Chords recall limit / false-note limit:
Bass recall limit / false-note limit:
```

- [ ] On the actual iPad, repeat the manual checks for items 01, 02, 04, 05, 11 and 12 in this file. Desktop replay cannot check mic delay, Safari, heat, Wake Lock or scrolling.

## iPad setup and documentation (item 18)

<!-- item:18 -->

- [ ] Follow the README on your iPad, including certificate installation. Mark any step that does not match your iPadOS version. Write the iPadOS version in the template of the affected test, not here.
- [ ] Complete this file and record your results. If an item fails, leave its box unchecked.
- [ ] Review each legacy difference in the Legacy parity section below. Keep `legacy/` until you have checked or accepted every item.
- [ ] If you no longer use the iPad with Orpheus, remove its local CA profile (README, Stopping use of the iPad setup).

### iPad over HTTPS (cross-device)

- [ ] `just host` serves the built app on the LAN; the iPad opens `https://<lan-ip>:8443/ca.pem` from it, taps through Safari's trust warning, installs the profile (Settings > Profile Downloaded) and enables it under Settings > General > About > Certificate Trust Settings.
- [ ] The app then loads at `https://<lan-ip>:8443` with no certificate warning, Play hears notes from the piano and advances the game, and Listen plays with piano sound.

## Legacy parity

This section compares the current app with `legacy/README.md` and `legacy/piano-learn.html`. Each entry gives the legacy source, the current location (found by grep in the repository), and a manual check box. **Missing** means the current app does not have the feature: leave its box unchecked. A changed behaviour counts only when the entry explains the change.

### Using the app and listening

- [ ] **P01 Start mic and Play** - changed
  - Legacy: `legacy/piano-learn.html` line 32 (`1. Start mic`) and line 433 (Play enabled at load); `legacy/README.md` Using the app, steps 1-4.
  - Current: no Start mic button. Play asks for the microphone (`frontend/src/ui/Orpheus.tsx`, Play handler around lines 822-831, `REQUESTING_MIC`; Play button lines 1108-1110). Microphone setup is in `frontend/src/ui/panels/MicSetupPanel.tsx`.
  - Change: Play starts the microphone itself. Play is enabled once a song is loaded.
- [ ] **P02 Note and chord detection in the browser (Basic Pitch)**
  - Legacy: `legacy/README.md` Features > Listening and detection, first bullet; `legacy/piano-learn.html` lines 64, 359-405.
  - Current: `frontend/src/audio/basic-pitch-detector.ts` (`BasicPitchDetector`); model URL in `frontend/src/audio/pitch-model.ts`.
  - Change: the model is served by the app (`/model/model.json`), not from a CDN.
- [ ] **P03 Full 88-key on-screen keyboard (A0 to C8)** - changed
  - Legacy: `legacy/README.md` Features > Listening and detection, second bullet; `legacy/piano-learn.html` lines 72 and 241-256.
  - Current: `frontend/src/render/layout.ts` (`LOW = 21`, `HIGH = 108`, `FULL_RANGE`); `frontend/src/ui/Orpheus.tsx` checkbox **Show all 88 keys** (around lines 1370-1376).
  - Change: by default the keyboard shows the key range that fits the song (`layout.ts`). The full 88 keys are shown when **Show all 88 keys** is ticked, and that choice is saved in local storage.
- [ ] **P04 Click on-screen keys to test without a microphone**
  - Legacy: `legacy/README.md` Using the app, last paragraph; `legacy/piano-learn.html` lines 253-254 and 341.
  - Current: `frontend/src/render/keyboard.ts` (pointer handling, `pointerIdOf`).
- [ ] **P05 Frame threshold slider** - changed
  - Legacy: `legacy/README.md` Features > Listening and detection, third bullet; `legacy/piano-learn.html` line 48 (0.1 to 0.8).
  - Current: `frontend/src/ui/panels/MicSetupPanel.tsx`, **Key-light sensitivity** (0.1 to 0.8), inside **Advanced detection settings**.
  - Change: moved into the mic setup panel and renamed.
- [ ] **P06 Silence gate slider** - changed
  - Legacy: `legacy/piano-learn.html` line 49 (0 to 0.05).
  - Current: `frontend/src/ui/panels/MicSetupPanel.tsx`, **Silence gate** (0.0005 to 0.02), inside **Advanced detection settings**.
  - Change: the range differs from the legacy slider, and the gate is set through mic setup.
- [ ] **P07 Speed/accuracy setting (Fast, Balanced, Accurate)** - changed
  - Legacy: `legacy/piano-learn.html` lines 50-54; `legacy/README.md` Features > Listening and detection, third bullet.
  - Current: `frontend/src/ui/panels/MicSetupPanel.tsx`, **Detection speed** (Fast, Balanced, Accurate) around lines 1018-1027.
  - Change: moved into **Advanced detection settings**. The same three options are kept.
- [ ] **P08 Live diagnostics line** - changed
  - Legacy: `legacy/README.md` Features > Listening and detection, fourth bullet; `legacy/piano-learn.html` lines 57 and 392.
  - Current: `frontend/src/ui/Orpheus.tsx`, **Input detail** (around lines 1378-1395).
  - Change: it is a collapsible section with more fields (tensors, skipped, latency).

### Practice

- [ ] **P09 Falling notes aligned with the keyboard**
  - Legacy: `legacy/README.md` Features > Practice, first bullet; `legacy/piano-learn.html` lines 543-559 (`draw`).
  - Current: `frontend/src/render/falling.ts`; View option **Falling notes** in `frontend/src/ui/Orpheus.tsx`.
- [ ] **P10 Scrolling grand staff (treble and bass) synced to the song** - changed
  - Legacy: `legacy/README.md` Features > Practice, second bullet; `legacy/piano-learn.html` lines 263-300 (`drawStaff`).
  - Current: full notation through `frontend/src/render/score-view.ts` and `frontend/src/render/verovio.ts`; simple staff in `frontend/src/render/staff.ts` (used as the fallback).
  - Change: the full score is drawn by Verovio when it loads. The simple staff is used when it does not (`Orpheus.tsx` message "The full score could not be shown, so the simple staff is being used."). Legacy always drew the simple staff.
- [ ] **P11 Sharps and ledger lines on the staff**
  - Legacy: `legacy/piano-learn.html` lines 302-335 (`drawStaffNote`, sharp and ledger drawing).
  - Current: `frontend/src/render/staff.ts` (ledger lines around lines 158-165; sharp sign around lines 201-205).
- [ ] **P12 Dotted notes on the staff** - **Missing** on the simple staff
  - Legacy: `legacy/piano-learn.html` lines 327-330 (dot drawn for dotted notes).
  - Current: no dot drawing in `frontend/src/render/staff.ts`. Full notation goes through Verovio (`frontend/src/render/verovio.ts`); this entry does not check Verovio's dot output by grep.
- [ ] **P13 Note-name labels on falling notes**
  - Legacy: `legacy/piano-learn.html` lines 555-558.
  - Current: `frontend/src/render/falling.ts` (note name drawn when the key is wide enough, around lines 88-90).
- [ ] **P14 Wait mode** - changed
  - Legacy: `legacy/README.md` Features > Practice, third bullet; `legacy/piano-learn.html` lines 40 and 522-524.
  - Current: `frontend/src/ui/Orpheus.tsx` Mode option **Wait for you** (line 1125); `frontend/src/game/wait-judge.ts`.
  - Change: renamed from "Wait mode".
- [ ] **P15 Timed mode** - changed
  - Legacy: `legacy/README.md` Features > Practice, fourth bullet; `legacy/piano-learn.html` lines 41 and 525-531.
  - Current: `frontend/src/ui/Orpheus.tsx` Mode option **Timed** (line 1124); `frontend/src/game/timed-judge.ts`.
  - Change: renamed from "Timed mode". The Play along option in the practice selector is new.
- [ ] **P16 Tempo control** - changed on purpose
  - Legacy: `legacy/piano-learn.html` lines 43 and 110 (BPM slider from 40 to 200, default 70).
  - Current: `frontend/src/ui/controls/TempoControls.tsx`, **Speed** slider from 25% to 100% in steps of 5, with 50%, 75% and 100% buttons. The BPM is shown when the song's tempo is known.
  - Change: speed is a percentage of the song's own tempo, 25% to 100%, replacing the legacy 40-200 BPM. 100% is the song's tempo. Choosing a song sets the speed back to 100% (`frontend/src/game/engine.ts`, `setSong`, `this.percent = 100`). The legacy song selector changed the BPM when a song was chosen (`legacy/piano-learn.html` line 108, `$("song").onchange`).
- [ ] **P17 Running score ("Hit x / y" and "Done!")** - changed
  - Legacy: `legacy/piano-learn.html` lines 532-537; `legacy/README.md` Features > Practice, fifth bullet.
  - Current: score line from `frontend/src/game/engine.ts` (`Hit ${hits} / ...` around line 906 and `Done! ...` around line 912); results in `frontend/src/ui/panels/ResultsPanel.tsx` (Correct, Early, Late, Missed, Extra, and weak bars).
  - Change: the results panel adds early, late and extra notes and the weak-bar buttons.
- [ ] **P18 Two-beat count-in ("Get ready...")** - changed
  - Legacy: `legacy/piano-learn.html` lines 430, 478 and 561-563.
  - Current: count-in length from `frontend/src/game/metronome.ts` (`countInLength`): one bar when it is 6 s or less, otherwise two beats or one beat. The "Get ready..." text is drawn by `frontend/src/render/falling.ts` (around line 100).
  - Change: the count-in is no longer always two beats. It depends on the meter and the tempo.
- [ ] **P19 Built-in songs (Ode to Joy, Twinkle Twinkle, the C - F - G - C chords)** - changed name
  - Legacy: `legacy/README.md` Features > Practice, sixth bullet; `legacy/piano-learn.html` lines 79-83.
  - Current: `frontend/src/songs/builtin.ts` (`Ode to Joy`, `Twinkle Twinkle`, `Chords: C – F – G – C`).
  - Change: the chord song is named "Chords: C – F – G – C". Its notes are the same.
- [ ] **P20 Choose a single part or track (for example, right hand only)** - changed
  - Legacy: `legacy/README.md` Features > Songs, first bullet; `legacy/piano-learn.html` lines 34 and 93-107.
  - Current: `frontend/src/game/practice.ts` (options "All notes" or "Both hands", "Right hand", "Left hand", and each part) and `frontend/src/ui/controls/PracticeControls.tsx` (the **Practise** selector).
  - Change: the choice is made in the Practise selector during practice, not when a file is uploaded.

### Listen

- [ ] **P21 Listen: play a song aloud with a piano sound while the staff and falling notes animate**
  - Legacy: `legacy/README.md` Features > Songs, last bullet; `legacy/piano-learn.html` lines 435-510 (`startDemo`, `demoTick`) and 480-491 (Stop).
  - Current: `frontend/src/ui/Orpheus.tsx` (`handleListen` around line 760; Listen and Stop button around lines 1116-1119); `frontend/src/playback/sampler.ts` (samples from `/samples/salamander/`).
  - Change: the samples are served by the app, not from a CDN.
- [ ] **P22 Listen falls back to a simple sound, with a way to retry the piano** - changed
  - Legacy: `legacy/piano-learn.html` lines 450-456 (fallback to a basic synth, 20 s load timeout).
  - Current: `frontend/src/playback/sampler.ts` (synth fallback around line 80); `frontend/src/ui/Orpheus.tsx` shows "Simple sound. The piano sounds could not be loaded." (around line 1356) and **Retry piano sounds** (around line 1363).
  - Change: the retry button is new.

### Songs and uploads

- [ ] **P23 Upload a MIDI file (.mid, .midi) or an uncompressed MusicXML file (.musicxml, .xml)** - changed location
  - Legacy: `legacy/README.md` Features > Songs, first bullet; `legacy/piano-learn.html` lines 35-36 (`Upload song`), 215-223.
  - Current: **Load file** in the Library panel (`frontend/src/ui/Orpheus.tsx`, around lines 1192-1202, accepts `.mid, .midi, .xml, .musicxml, .wav, .mp3`); `handleFile` in `Orpheus.tsx` (around line 998); MIDI parsing `frontend/src/songs/midi.ts` (`parseMidi`); MusicXML parsing `frontend/src/songs/musicxml.ts` (`parseMusicXML`, `decodeMusicXML`).
  - Change: the file is saved to the server library, not to the browser (see P24). Upload is in the Library panel.
- [ ] **P24 Uploaded songs saved in the browser's local storage** - changed
  - Legacy: `legacy/README.md` Features > Songs, third bullet; `legacy/piano-learn.html` lines 115-124 (`pl_songs`).
  - Current: `frontend/src/songs/library.ts` saves songs under `work/` on the server (comment at line 5); songs saved in local storage by the old app are moved once (lines 177-207).
  - Change: the library is on the server, so it is the same on every device.
- [ ] **P25 YouTube to MIDI** - changed
  - Legacy: `legacy/README.md` Features > Songs, fourth bullet; `legacy/piano-learn.html` lines 37-38 and 189-213.
  - Current: YouTube field and **Convert** button in the Library panel (`frontend/src/ui/Orpheus.tsx`); `frontend/src/api/youtube.ts`; `backend/app/main.py` (`POST /api/jobs`); `backend/app/jobs.py`; `backend/app/youtube.py`.
  - Change: the song is saved to the server library, progress is shown in the busy line, and at most three conversions run at once (`MAX_ACTIVE_JOBS` in `backend/app/config.py`).
- [ ] **P26 Transkun as an optional transcription model** - **Missing** in the app
  - Legacy: `legacy/README.md` Run it, Optional commands (`uv run --with transkun server.py`); Features > Songs, fourth bullet.
  - Current: the backend accepts `model` = `transkun` (`backend/app/main.py`, `JobCreate`) and runs it (`backend/app/transcribe.py`, around lines 40-53). The frontend never sends a model (`frontend/src/api/youtube.ts`), so there is no choice in the app.
- [ ] **P27 Error guidance for PDFs and images** - **Missing**
  - Legacy: `legacy/README.md` Limitations, first bullet; `legacy/piano-learn.html` line 225 (tells the user to convert with an OMR tool).
  - Current: `frontend/src/ui/Orpheus.tsx` `handleFile` (around lines 998-1040) has no PDF or image check and shows the generic "Conversion failed" text.
- [ ] **P28 Error guidance for compressed .mxl files** - **Missing**
  - Legacy: `legacy/README.md` Limitations, second bullet; `legacy/piano-learn.html` line 224.
  - Current: the README Limits section says `.mxl` is not supported (`README.md`, Limits). The app has no `.mxl` check (no match for `mxl` in `frontend/src` or `backend/app`), so the in-app message is **Missing**.
- [ ] **P29 Videos longer than 15 minutes are rejected**
  - Legacy: `legacy/README.md` Limitations, fourth bullet.
  - Current: `backend/app/config.py` (`MAX_MINUTES = 15`); `backend/app/youtube.py` (around line 35); `backend/app/jobs.py` (`run_upload`, around line 215, for uploaded audio).
- [ ] **P30 Solo-piano limit (vocals and drums give messy MIDI)** - partly **Missing**
  - Legacy: `legacy/README.md` Limitations, third bullet.
  - Current: `README.md` Limits, first bullet, covers the acoustic piano, chords, bass, pedalling and room noise. The vocals and drums sentence is **Missing**.
- [ ] **P31 Detection delay: Wait mode is the better way to learn new pieces** - **Missing** in the docs
  - Legacy: `legacy/README.md` Limitations, third bullet (states that detection has a delay).
  - Current: `README.md` has no statement about detection delay. Wait mode exists (P14).
- [ ] **P32 YouTube terms notice (personal practice only)** - **Missing**
  - Legacy: `legacy/README.md` Limitations, last bullet.
  - Current: no matching notice in `README.md`.
- [ ] **P33 Transcription device line in the terminal** - **Missing**
  - Legacy: `legacy/README.md` GPU, "the terminal prints a `Transcription device:` line".
  - Current: `backend/app/transcribe.py` chooses the device (line 31) but does not print it.

### Devices, setup and running

- [ ] **P34 Works in Chrome on a computer**
  - Legacy: `legacy/README.md` Features > Devices, first bullet; Requirements (Chrome).
  - Current: `README.md` Requirements, last bullet (Chrome, or Safari on iPad, with microphone access allowed).
- [ ] **P35 Works on an iPad over HTTPS** - changed
  - Legacy: `legacy/README.md` Features > Devices, second bullet; Using it on an iPad.
  - Current: `scripts/host.sh` (HTTPS on port 8443 by default); `backend/app/main.py` serves the CA at `/ca.pem`; `README.md` "Serve it on your network (iPad / phone)".
  - Change: the app makes its own local CA under `certs/`, and the iPad installs that CA once. Legacy used mkcert.
- [ ] **P36 Cloudflare tunnel for the iPad** - **Missing**
  - Legacy: `legacy/README.md` Using it on an iPad, first option (`cloudflared tunnel`).
  - Current: no `cloudflared` reference in the repository. The local HTTPS route (P35) replaces it.
- [ ] **P37 Local HTTPS with mkcert (`cert.pem` and `key.pem`)** - changed
  - Legacy: `legacy/README.md` Using it on an iPad, second option.
  - Current: `scripts/host.sh` creates its own CA and certificate under `certs/` (`CERT_DIR`, see `backend/app/config.py`). No `cert.pem` or `key.pem` handling was found by grep.
  - Change: mkcert is not used. The CA is installed on the iPad (see the iPad setup section above).
- [ ] **P38 Run the server (`uv run server.py`, then open port 8000)** - changed
  - Legacy: `legacy/README.md` Run it.
  - Current: `justfile` recipes `host` and `dev`; `scripts/dev.sh`; `README.md` Development (uvicorn on port 8000 and the Vite dev server). There is no `server.py`.
  - Change: different commands. The app is served by the backend and the frontend build.
- [ ] **P39 Requirements (uv, ffmpeg, Deno, wget, an internet connection, Chrome)** - changed
  - Legacy: `legacy/README.md` Requirements.
  - Current: `README.md` Requirements (uv, ffmpeg, Deno, wget, Chrome or Safari on iPad).
  - Change: the internet connection is no longer needed for the Basic Pitch model or the piano samples, which the app serves itself (`frontend/src/audio/pitch-model.ts`, `frontend/src/playback/sampler.ts`). YouTube conversion still needs the internet.
- [ ] **P40 AMD GPU setup (PyTorch ROCm)**
  - Legacy: `legacy/README.md` GPU.
  - Current: `README.md` "Linux/AMD GPU"; `pyproject.toml` ROCm index (`rocm6.4`).
- [ ] **P41 Environment variable `PIANO_CKPT` (manual model checkpoint)**
  - Legacy: `legacy/README.md` Configuration.
  - Current: `backend/app/transcribe.py` (`os.environ.get("PIANO_CKPT")`, line 33).
- [ ] **P42 Environment variable `YT_COOKIES` (cookies file for yt-dlp)**
  - Legacy: `legacy/README.md` Configuration.
  - Current: `backend/app/youtube.py` (line 26).
- [ ] **P43 Environment variable `YT_BROWSER` (browser cookies for yt-dlp)**
  - Legacy: `legacy/README.md` Configuration.
  - Current: `backend/app/youtube.py` (line 29).
- [ ] **P44 Update yt-dlp with one command** - **Missing**
  - Legacy: `legacy/README.md` Run it, Optional commands (`uv run --upgrade-package yt-dlp server.py`).
  - Current: no documented update command in `README.md` or `NOTES.md`.

- [ ] **P45 Detected and clicked keys light up** - changed
  - Legacy: `legacy/README.md` Features > Listening, first feature (detected notes light up); `legacy/piano-learn.html` lines 24-25 (`.white.on` and `.black.on` key colours) and line 341 (`manual`, clicked keys for testing without a mic).
  - Current: lit keys are the `on` class in `frontend/src/render/keyboard.ts` (lines 134-140). A click sends the key to the engine as a note from source `keyboard` (`keyboard.ts` lines 107-121; `frontend/src/game/engine.ts` lines 291-298), so a clicked key is scored as played.
  - Change: clicked keys are scored, not only lit. A click is judged as an `extra` or matched note, as any played note is.
- [ ] **P46 Falling and staff note colours: blue pending, green when hit, red when missed** - changed
  - Legacy: `legacy/piano-learn.html` line 512 (`COLORS` = blue, green and red), line 307 (staff) and line 553 (falling view).
  - Current: falling notes use `FALLING_NOTE_COLORS` in `frontend/src/render/layout.ts` (line 20: gold for pending, cream for hit, grey for missed). The staff uses `NOTE_COLORS` in the same file (line 19: dark, red and grey).
  - Change: the palette is the app's own. The states are the same; the colours are not blue, green and red.
- [ ] **P47 Listen: keys light while each note sounds, and each note changes state once it starts** - changed
  - Legacy: `legacy/piano-learn.html` lines 475 and 504 (`demoTick`: a note turns green once it has sounded).
  - Current: Listen's sounding notes are added to the lit keys in `frontend/src/game/engine.ts` (the demo block, around lines 805-837), and a note's state is set to hit when it starts (around line 825). The hit colour is cream (see P46).
  - Change: the note changes to the hit colour (cream), not green.
- [ ] **P48 Each key's name shown as a tooltip** - kept
  - Legacy: `legacy/piano-learn.html` line 250 (`el.title = noteName(m)`).
  - Current: `frontend/src/render/keyboard.ts` line 64 (`el.title = noteName(m)`).
  - Change: none.
- [ ] **P49 Bar lines on the scrolling staff follow the song's meter** - kept
  - Legacy: `legacy/piano-learn.html` lines 90 (`barBeats`), 273 (`drawStaff`) and 291 (barline at the end of each bar).
  - Current: bar lines come from the song's measures in `frontend/src/render/staff.ts` (line 79, `this.bars = measures.map(...)`). The measures follow the song's meter (`buildMeasures` in `frontend/src/songs/model.ts`).
  - Change: none. The current app uses the song's meter, not a fixed four beats.
- [ ] **P50 Choosing a song sets its tempo** - changed; explained in P16
  - Legacy: `legacy/piano-learn.html` line 108 (`$("song").onchange`), which sets the BPM.
  - Current: `frontend/src/game/engine.ts` `setSong` sets the speed to 100% (see P16). There is no BPM to set.
  - Change: the speed is a percentage, reset to 100% for each song (see P16).

Keep legacy/ until every parity item is checked or the user accepts the difference.
