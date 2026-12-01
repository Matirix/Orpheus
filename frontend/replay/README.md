# Replay tests

`npm run test:replay` plays labelled piano audio through the app's real capture
buffer, model, onset tracker and judge in Chrome, then checks the detected notes
against the labels. It tests detection only. It does not use the live microphone,
the audio worklet or your iPad.

- Built-in scenarios use the local Salamander piano samples. Limits are in
  `scenarios.ts`.
- `REPLAY_SOFTWARE=1 npm run test:replay` uses software WebGL. The output shows the
  renderer, because results can differ between renderers.
- `npm run test:replay -- --json` prints JSON only.
- The run takes several minutes. It stops with a non-zero exit code if the page
  fails, a result is missing, or it takes longer than 10 minutes (20 in software
  mode).

Desktop replay does not replace the iPad checks in `docs/MANUAL_QA.md`.

## Private recordings

Put your own recordings in `frontend/replay/recordings/`. This folder is
git-ignored. Do not commit, upload or share these files.

Each recording needs two files with the same name:

```text
frontend/replay/recordings/kitchen-chords.wav
frontend/replay/recordings/kitchen-chords.json
```

- The audio must be a WAV file: 16-bit or 24-bit PCM, or 32-bit float, mono or
  stereo, at 44.1 or 48 kHz, no longer than 10 minutes and no larger than 256 MiB.
- Voice Memos recordings must be exported as WAV first. Other formats, such as M4A,
  are rejected.
- Label each note start in the JSON file. Times are seconds from the start of the
  file. Pitches are MIDI numbers from 21 to 108:

  ```json
  {
    "notes": [
      { "midi": 60, "time": 1.25 },
      { "midi": 64, "time": 1.25 },
      { "midi": 67, "time": 1.25 }
    ]
  }
  ```

  A chord is several labels with the same time. Repeated notes are separate labels.

If a file in a pair is missing, the command prints its name and fails. Symbolic
links in this folder are ignored. Private results show their numbers but have no
pass limit yet, and the output says `not judged`. If the folder is empty or missing,
the command prints `No private recordings were tested.` That message does not mean
real-piano performance passed.

## Files

- `types.ts`, `metrics.ts`, `false-notes.ts`, `wav.ts`: the pure tools, with unit tests
  in `frontend/tests/replay/`.
- `scenarios.ts`: scenario definitions and the sample renderer.
- `main.ts` and `index.html`: the page that runs in Chrome. It is served by Vite at
  `/replay/index.html` and is not part of the production build.
- `scripts/replay.smoke.mjs`: starts Vite on port 5187, runs Chrome, and prints the
  results table.

This replay uses the production silence-gate check, but not `BasicPitchDetector`'s live
loop or the capture worklet. Unit tests cover the live loop.

## How false notes are counted

Each run prints two false-note numbers:

- **False**: every detection that matched no label. This is the raw count.
- **Counted**: the number checked against `maxFalse`. A detection is counted when the
  real `TimedJudge` calls it `extra`, or when it is unmatched and a label has the same
  pitch within 150 ms. The judge's `extra` verdict uses its 0.7 confidence limit. The
  same-pitch rule ignores confidence.

This counting rule (decision D1, option A) is provisional until the user confirms it (C-09 in
`specs/00-clarifications.md`, planning notes not in this repository). The raw false count is always printed.

The software result (`REPLAY_SOFTWARE=1`) is the acceptance evidence on the machine it was run
on (C-10). A hardware WebGL run is a user check. On hardware the Legato known issue may pass or
change its count; either fails the strict known-issue check, so update `KNOWN_ISSUES` then.

Why: Basic Pitch often adds harmonic "ghosts" to a real note, such as a C5 for a played
C4, with confidence up to about 0.77. The app marks an unmatched note `unsure` when its
confidence is below 0.7, or when it is a 12, 19 or 24 semitone ghost, and `unsure` never
counts as a mistake. Those ghosts are not counted. Counting only `extra` would also miss
a real double detection of the same note when the judge marks it `unsure`, so the
same-pitch rule counts it.

Octave and twelfth pairs check that real intervals are still found. A filter that
drops real octaves would fail these scenarios.

## Limits and what they mean

Every scenario has a recall limit, a counted-false limit and a median error limit. The
Octave and Twelfth scenarios use new limits, not spec numbers: recall 0.95, counted false 4,
median 35 ms.

## Known issues

One run is recorded as a known issue: Legato scale, 48 kHz, 1000 ms period, offset 0, with
4 counted false notes against a limit of 3. The run is reported as a known issue only while
it fails with exactly that reason. If it passes, or fails differently, `npm run test:replay`
fails, so the entry in `scripts/replay.smoke.mjs` and the line in `NOTES.md` can be removed
when the detector is fixed.
