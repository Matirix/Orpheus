# Orpheus

A browser-based piano practice app. It listens to you play through the microphone, shows what it hears on an on-screen keyboard, and checks you against falling notes and scrolling sheet music. A small local Python server stores your songs and turns recordings and YouTube links into songs.

## What's new in v2

- **Detection:** each strike is scored by when it was played, so repeated notes do not need silence between them. The model runs once per pass, and expected notes can light up before they are confirmed.
- **Microphone setup:** guided steps set the silence gate and timing correction, saved for each microphone.
- **Practice:** choose a hand or part and what happens to the other notes, loop bars, change the speed, and use a metronome. Wait mode moves on when you play the right notes. Space plays, then pauses and resumes from the same spot (Play and Listen both have a Pause button). With Loop on, both repeat the chosen bars until stopped. Each song keeps its loop and speed.
- **Results:** see correct, early, late, missed and extra notes, then practise your weak bars.
- **Scores:** MusicXML songs show full notation with zoom. Recordings become draft scores, and you can correct their rhythm and hands.
- **iPad:** a layout for both orientations, and the screen stays awake during Play where the browser allows it.
- **Songs and sounds:** songs load when you select them, and the app serves its own note model and piano sounds.
- **Server:** limits on request sizes, allowed origins and the number of conversions running at once.

v1 songs still open. See [Limits](#limits) and [Updating old songs](#updating-old-songs) for what they need to use the new features. Back up `work/` before you open your v1 songs in v2.

## Features

**Listening and detection**
- Real-time note and chord detection from the microphone using Spotify's Basic Pitch (runs in the browser)
- Each detected note is stored with the audio time it was played, so timing does not depend on when the detector ran
- Optional provisional feedback: when the audio runs at 48 kHz or lower, notes you are expected to play are lit before they are confirmed. Provisional notes never score. Above 48 kHz the feature is off. If it cannot start at a supported rate, the console logs one warning and normal detection continues.
- Detected notes light up on an on-screen piano that fits the song's range. Tick **Show all 88 keys** for the full keyboard (A0 to C8)
- Adjustable key-light sensitivity, silence gate, and a speed/accuracy setting for detection
- Mic setup panel: guided steps for quiet, soft, loud, bass, chord and timing checks, with settings saved for each microphone
- Live diagnostics line (audio state, input level, inference time) for troubleshooting

**Practice**
- Falling-notes view that lines up with the keyboard
- Scrolling sheet music, synced to the same song: full notation with zoom when the song has a score, or a simple grand staff
- **Wait mode:** the song pauses at each note until you play it
- **Timed mode:** the song keeps moving and you play along
- Play all notes, one hand, or one part. Show the other notes silently, hide them, or have them play along (Timed mode)
- Loops: choose bars to repeat, with an option to speed up 5% after 3 clean passes
- Practice speed from 25% to 100% of the song's tempo
- Metronome: off, beat light, or beat light and click (use headphones for the click)
- Results after each run, including early, late, missed and extra notes, with buttons to practise weak bars. Early and late are shown only in Timed mode, after mic setup has set a timing correction
- Built-in songs: Ode to Joy, Twinkle Twinkle, and a C – F – G – C chord progression

**Songs**
- Upload MIDI files (`.mid`, `.midi`) or uncompressed MusicXML (`.musicxml`, `.xml`)
- **Upload audio:** a `.wav` or `.mp3` goes up to the server and comes back
  transcribed into a MIDI song, the same way a YouTube link does
- Draft scores: a score generated from a recording is marked as a draft, and stays marked after you save corrections.
- Rhythm panel: correct the tempo factor, downbeat, meter, grid and hands of a song, then save or undo
- Uploaded songs are stored under `work/` on the server, so the song list is the same after a restart
- **YouTube to MIDI:** paste a YouTube link and the server downloads the audio, transcribes it to MIDI, and adds it as a song
- **Listen:** plays any song aloud with a piano sound while the staff and falling notes animate

## Limits

- The app uses an acoustic piano and the microphone only. Detection can be wrong, and it is less reliable for chords, bass notes, pedalling and room noise.
- Note detection has a short delay. Wait mode is the better way to learn a new piece.
- Transcription is built for solo piano. Recordings with vocals or drums give messy results.
- Audio and videos longer than 15 minutes are rejected.
- Downloading from YouTube may go against its terms. Use it for personal practice only.
- If YouTube downloads stop working, update yt-dlp: run `uv lock --upgrade-package yt-dlp`, then `uv sync --extra ml`.
- PDFs and images are not supported. Convert them to MusicXML first, for example with Audiveris.
- Draft rhythms need checking before you rely on their timing or notation.
- Da capo (D.C.) and dal segno (D.S.) jumps and coda jumps are not played.
- Compressed `.mxl` MusicXML files are not supported. Export the score as uncompressed `.musicxml` or `.xml`.
- Songs saved by an older version of the app have no full notation. Upload their original MusicXML again to show the full score; until then the simple staff is used.
- Safari on iPad does not support Web MIDI, so the app does not use it. Connect the piano by sound only.

## Requirements

- [uv](https://docs.astral.sh/uv/) (installs Python dependencies automatically)
- `ffmpeg` on your PATH (yt-dlp uses it to extract audio)
- [Deno](https://deno.com) (yt-dlp needs a JavaScript runtime for YouTube)
- `wget` (the transcription library uses it to download its model on first run)
- Chrome, or Safari on iPad, with microphone access allowed
- An internet connection to install the app, import from YouTube, and download the transcription and beat models the first time they are used. The note detection model and the piano sounds are served locally.

The beat model (`beat_this`) downloads its checkpoint the first time a transcription runs. If it cannot be loaded, the transcription uses librosa to find the beats instead.

## Run it

### Development

Start both together — one Ctrl-C stops both:
```bash
./scripts/dev.sh        # same as: just dev / make dev
```

Or run separately:
```bash
# Backend
cd /home/malefor/Projects/piano-detect && uv run uvicorn backend.app.main:app --reload --host 0.0.0.0 --port 8000

# Frontend
cd frontend && npm run dev
```

YouTube-to-MIDI and audio uploads need the transcription model, which is an
optional extra:
```bash
uv sync --extra ml
```
The first conversion also downloads a ~165 MB checkpoint. It is not needed for
Play, Listen, or MIDI and MusicXML uploads.

### Production

Build the frontend and serve from backend:
```bash
just build
cd /home/malefor/Projects/piano-detect && uv run uvicorn backend.app.main:app --host 0.0.0.0 --port 8000
```

### Serve it on your network (iPad / phone)

```bash
just host        # or: make host
```

Builds the frontend and serves it over HTTPS on port 8443, printing the address,
two QR codes (certificate first, then the app) and the steps below. Safari only
exposes the microphone in a secure context, so HTTPS — not the HTTP server above
— is what lets an iPad or phone be granted the microphone for Play.

**One-time setup on the iPad**

1. Scan the first QR, or open `https://<lan-ip>:8443/ca.pem`. Safari warns that
   the certificate is not trusted — expected, the CA is not installed yet: **Show
   Details > visit this website anyway**, then allow the download.
2. **Settings > Profile Downloaded > Install** (passcode if it asks).
3. **Settings > General > About > Certificate Trust Settings > switch on
   "Orpheus local CA"**. Installing and trusting are two separate taps — both are
   required, and this pair is the only thing that happens once.
4. Scan the second QR and allow the microphone.

That is the whole setup. The first run creates a local CA in `certs/` (ignored by
git) and the running server hands it out at `/ca.pem`, so no cable or cloud
account is involved — and because every run issues a fresh leaf certificate
against that same CA, a changed address never needs another install.

No QR handy? `certs/ca.pem` is an ordinary file: email it to yourself and tap the
attachment, or drop it into iCloud/Drive and open it in Files — same profile.

**Using it on an iPad**

- Play needs the HTTPS address and microphone permission. Listen does not use the microphone. Open the app from the second QR code.
- Use the mic setup panel before a session to check the input and the level. The note and key-light sensitivity controls are there too.
- Use headphones when the metronome click or the accompaniment is on. Otherwise the microphone hears the sound and may detect it as notes.
- Wake Lock keeps the screen on while you play, where the browser allows it. If the browser does not support it, or refuses it, the screen can dim or lock during a long piece. Set Auto-Lock to a longer time in Settings, and keep the app open in front.

Options: `PORT=9000` for a different port, `SKIP_BUILD=1` to serve the last
build, `LAN=192.168.1.78` to override the detected address.

## Stopping use of the iPad setup

To stop using Orpheus on an iPad, remove the trust first:

1. **Settings > General > About > Certificate Trust Settings**: switch off **Orpheus local CA**.
2. Remove the profile: open **Settings > General**, then **VPN & Device Management** (or **Profiles**, on some iPadOS versions) and choose **Orpheus local CA**, then **Remove Profile**.

If anyone could have copied `certs/ca-key.pem`, remove the profile **before** you create new certificates. A copy of that key can issue certificates your iPad trusts. Never share `certs/ca-key.pem`. Do not delete `certs/` as routine cleanup.

## Updating old songs

- **Analyse rhythm** (no rhythm saved yet) and **Analyse again** (a rhythm already exists) both download the song's audio again, so they work only for a song saved from a YouTube link. For any other song the app reports that the original link is not available.
- For a song without a link, upload the original file again as a new song.
- Re-analysing replaces the saved beats and the draft score. Apply or undo your corrections first; the app will not analyse again while you have unsaved fixes.

## Linux/AMD GPU

The backend is configured for AMD GPUs on Linux (PyTorch's ROCm build, index `rocm6.4`). For NVIDIA or CPU only, update pyproject.toml to remove ROCm-specific sources.

## Testing

```bash
just test
just lint
```

Frontend checks:

```bash
cd frontend
npm run test          # unit and integration tests
npm run test:replay   # replays labelled piano audio through the real detector (see frontend/replay/README.md)
```

`npm run test:replay` checks detection from recorded audio in Chrome. You can add your own recordings to `frontend/replay/recordings/`; those files are never committed. Desktop tests do not replace the iPad tests: they cannot check the microphone delay, Safari, the screen staying awake (Wake Lock) or scrolling. Use [docs/MANUAL_QA.md](docs/MANUAL_QA.md) for those.

## Licences

- The piano sounds are the Salamander Grand Piano samples by Alexander Holm, licensed under CC BY 3.0. See [the licence](frontend/public/samples/salamander/LICENSE.md).
- The Basic Pitch model files in `frontend/public/model/` are from Spotify's Basic Pitch, Apache License 2.0. The licence is in [frontend/public/model/LICENSE](frontend/public/model/LICENSE), and the [third-party model licence](NOTES.md#third-party-model-licence) section describes it.
