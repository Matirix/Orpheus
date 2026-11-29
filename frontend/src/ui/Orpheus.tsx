import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AUDIO_RE, transcribeAudio } from '../api/audio'
import { convertYouTubeToMidi } from '../api/youtube'
import { GameEngine, type EngineStatus } from '../game/engine'
import { ToneAudioClock } from '../playback/clock'
import { loadVoice } from '../playback/sampler'
import { EMPTY_DIAGNOSTICS, type NoteDetector } from '../audio/detector'
import { BUILTIN_SONGS } from '../songs/builtin'
import { library, songName } from '../songs/library'
import { parseMidi } from '../songs/midi'
import { parseMusicXML } from '../songs/musicxml'
import type { Song } from '../songs/types'
import type { Mode } from '../game/modes'
import { MIN_FALLING_HEIGHT } from '../render/layout'
import { ResultsPanel } from './panels/ResultsPanel'
import { MicSetupPanel } from './panels/MicSetupPanel'
import { RhythmPanel } from './panels/RhythmPanel'
import './Orpheus.css'

/** The clock and the engine must be the same instance pair. */
function createEnginePair(): { clock: ToneAudioClock; engine: GameEngine } {
  const clock = new ToneAudioClock()
  return { clock, engine: new GameEngine({ clock }) }
}

/**
 * Height of the white-key row. `--keyboard-h` in index.css is the source of
 * truth; this fallback is only for environments where the stylesheet does not
 * cascade (jsdom), so the well still gets a sane size.
 */
function keyboardHeight(): number {
  if (typeof document === 'undefined') return 132
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--keyboard-h')
  const px = Number.parseFloat(raw)
  return Number.isFinite(px) && px > 0 ? px : 132
}

const ALERT_RE = /unavailable|failed|denied|Could not start/i
const noop = () => {}
const noopAsync = async () => {}

/** Detaches the engine listeners of each detector, so a disposed one stops feeding the engine. */
const detachers = new WeakMap<NoteDetector, () => void>()

function cancelledStart(): DOMException {
  return new DOMException('Start was cancelled.', 'AbortError')
}

function isCancelled(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

/** Connects a detector to the engine once, and records how to disconnect it. */
function connectDetector(detector: NoteDetector, engine: GameEngine): void {
  const offs = [
    detector.onNotes((notes) => engine.setDetected(notes)),
    detector.onEvent((event) => engine.handleEvent(event)),
    detector.onProgress((progress) => engine.handleProgress(progress)),
    detector.onLevel(() => engine.setDiagnostics(detector.getDiagnostics())),
    detector.onInterrupted((reason) => {
      // The detector has already stopped its capture.
      engine.abortRun(reason)
      engine.setInputActive(false)
      engine.setDetected(new Set())
    }),
    engine.onExpected((midis) => detector.setExpected(midis)),
  ]
  detachers.set(detector, () => offs.forEach((off) => off()))
}

export function Orpheus() {
  const [selected, setSelected] = useState<string>(Object.keys(BUILTIN_SONGS)[0] ?? 'Ode to Joy')
  const [customSongs, setCustomSongs] = useState<Record<string, Song>>({})
  const [bpm, setBpm] = useState(120)
  const [mode, setMode] = useState<Mode>('timed')
  const [status, setStatus] = useState<EngineStatus>({
    demoPlaying: false,
    playRunning: false,
    scoreText: '',
    diagnostics: EMPTY_DIAGNOSTICS,
  })
  const [busy, setBusy] = useState('')
  // Kept apart from `busy`: a conversion or an upload transcription runs for
  // minutes, and Play/Listen stay usable throughout.
  const [ytUrl, setYtUrl] = useState('')
  const [converting, setConverting] = useState('')

  // Held as one state object, not a useMemo + ref: React re-runs the factory
  // under StrictMode, and a ref written during render keeps the *discarded*
  // clock while the engine keeps its own — so priming the ref primed the wrong
  // clock and Listen never played.
  const [{ clock, engine }] = useState(createEnginePair)

  // One detector for the whole view. Preload and Play share this promise, so the
  // model and the engine connections are made once.
  const detectorRef = useRef<Promise<NoteDetector> | null>(null)
  // Bumped whenever a Play or Listen starts or the microphone is released. A
  // start that sees a newer value gives up, so a later action cannot be undone by it.
  const micRunRef = useRef(0)
  const keyboardElRef = useRef<HTMLDivElement | null>(null)
  const fallingRef = useRef<HTMLCanvasElement | null>(null)
  const staffRef = useRef<HTMLCanvasElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const mastheadRef = useRef<HTMLElement | null>(null)
  const controlsRef = useRef<HTMLDivElement | null>(null)
  const noticesRef = useRef<HTMLDivElement | null>(null)

  const songs = useMemo(() => ({ ...BUILTIN_SONGS, ...customSongs }), [customSongs])

  const currentSong = songs[selected]

  /**
   * The library lives on the server, so it is fetched once here and parsed
   * into memory: everything in work/ reaches the menu without depending on
   * anything stored in this browser.
   */
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        await library.migrate()
      } catch (err) {
        console.warn('Could not move songs off local storage', err)
      }
      try {
        const loaded: Record<string, Song> = {}
        for (const name of await library.list()) {
          const song = await library.load(name)
          if (song) loaded[name] = song
        }
        // Songs saved while this was fetching win, so they are spread last.
        if (alive) setCustomSongs((prev) => ({ ...loaded, ...prev }))
      } catch (err) {
        console.warn('Could not load saved songs', err)
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => engine.subscribe(setStatus), [engine])

  /** Turns the microphone off. End the run first, so turning it off cannot mark notes missed. */
  const releaseMic = useCallback(() => {
    micRunRef.current++
    detectorRef.current?.then((d) => d.stop(), noop)
    engine.setInputActive(false)
    engine.setDetected(new Set())
  }, [engine])

  // Any run that ends, by finishing or by Stop, releases the microphone.
  useEffect(() => engine.onRunEnd(() => releaseMic()), [engine, releaseMic])

  /** Returns the one detector, creating it on first use. */
  const getDetector = useCallback((): Promise<NoteDetector> => {
    if (!detectorRef.current) {
      const created: Promise<NoteDetector> = import('../audio/basic-pitch-detector').then(
        ({ BasicPitchDetector }) => {
          const detector = new BasicPitchDetector()
          if (detectorRef.current !== created) {
            // Unmounted, or StrictMode remounted, while the module loaded.
            detector.dispose()
            throw cancelledStart()
          }
          connectDetector(detector, engine)
          return detector
        },
        (err: unknown) => {
          if (detectorRef.current === created) detectorRef.current = null
          throw err
        }
      )
      detectorRef.current = created
    }
    return detectorRef.current
  }, [engine])

  /** Forgets the detector and disposes it when it exists. The model is freed too. */
  const dropDetector = useCallback(() => {
    const pending = detectorRef.current
    detectorRef.current = null
    pending?.then(
      (d) => {
        detachers.get(d)?.()
        detachers.delete(d)
        d.dispose()
      },
      noop
    )
  }, [])

  useEffect(() => {
    engine.setMode(mode)
  }, [engine, mode])

  useEffect(() => {
    if (!currentSong) return
    engine.setSong(currentSong)
    releaseMic()
    setBpm(currentSong.bpm)
  }, [engine, currentSong, releaseMic])

  // Load the Tone module up front so the Listen click can resume the
  // AudioContext synchronously, inside the user gesture.
  useEffect(() => {
    void clock.prime()
  }, [clock])

  // Load the model on mount, so Play does not wait for the download. Unmount
  // releases the microphone and frees the detector.
  useEffect(() => {
    getDetector()
      .then((d) => d.preload())
      .catch((err: unknown) => {
        if (!isCancelled(err)) console.warn('Could not preload note detection', err)
      })
    return () => {
      engine.stopPlay()
      engine.stopDemo()
      releaseMic()
      dropDetector()
    }
  }, [engine, getDetector, releaseMic, dropDetector])

  // A hidden page cannot keep the microphone open.
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) return
      if (engine.getStatus().playRunning) {
        engine.abortRun('Paused because the app was in the background. Press Play to start again.')
      }
      releaseMic()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [engine, releaseMic])

  useEffect(() => {
    engine.setBpm(bpm)
  }, [engine, bpm])

  // Size the instrument from the window, not from its own box: measuring the
  // stage's own width/height feeds the answer back into the question and the
  // well grows on every frame.
  useEffect(() => {
    const keyboardEl = keyboardElRef.current
    const falling = fallingRef.current
    const staff = staffRef.current
    const stage = stageRef.current
    const masthead = mastheadRef.current
    const controls = controlsRef.current
    const notices = noticesRef.current
    if (!keyboardEl || !falling || !staff || !stage || !masthead || !controls || !notices)
      return

    let last = { width: 0, height: 0 }

    const relayout = () => {
      const width = Math.round(document.documentElement.clientWidth) || window.innerWidth
      const rect = stage.getBoundingClientRect()
      // Document-relative so a scrolled page does not distort the answer.
      const top = rect.top + window.scrollY
      const height = Math.max(
        MIN_FALLING_HEIGHT,
        Math.round(window.innerHeight - top - keyboardHeight())
      )
      if (width === last.width && height === last.height) return
      last = { width, height }
      engine.mount(keyboardEl, falling, staff, width, height)
    }

    relayout()
    // A ResizeObserver only reports size, never movement — so every element
    // above the stage whose box can grow (the score wrapping, the control
    // strip wrapping to a second row, the meter appearing, the detail panel
    // opening, the staff's first draw) is watched too, or the keyboard would
    // drift below the fold unnoticed.
    const observer = new ResizeObserver(relayout)
    for (const el of [stage, staff, masthead, controls, notices]) observer.observe(el)
    window.addEventListener('resize', relayout)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', relayout)
      engine.unmount()
    }
  }, [engine])

  const handleListen = useCallback(async () => {
    if (status.demoPlaying) {
      engine.stopDemo('Stopped')
      return
    }
    // Listen takes the audio, so a Play run and the microphone end here.
    engine.stopPlay()
    releaseMic()
    const run = micRunRef.current
    try {
      // clock.start() resumes the AudioContext before its first await, so the
      // tap still counts. Tone must be attached first, or the sounds are lost.
      await clock.start()
    } catch (err) {
      if (run === micRunRef.current) {
        setStatus((s) => ({
          ...s,
          scoreText:
            'Audio failed to start: ' + (err instanceof Error ? err.message : String(err)),
        }))
      }
      return
    }
    try {
      if (run !== micRunRef.current) return
      if (!clock.hasVoice()) {
        setStatus((s) => ({ ...s, scoreText: 'Loading piano sounds...' }))
        const { voice, sampled, error } = await loadVoice()
        clock.setVoice(voice)
        if (!sampled) {
          console.warn('Listen is using the synth fallback:', error)
        }
        if (run !== micRunRef.current) {
          setStatus((s) =>
            s.scoreText === 'Loading piano sounds...' ? { ...s, scoreText: '' } : s
          )
          return
        }
      }
      const refusal = engine.startDemo()
      if (refusal) {
        setStatus((s) => ({
          ...s,
          scoreText: `Could not start playback: ${refusal}`,
        }))
      }
    } catch (err) {
      if (run !== micRunRef.current) {
        setStatus((s) =>
          s.scoreText === 'Loading piano sounds...' ? { ...s, scoreText: '' } : s
        )
        return
      }
      setStatus((s) => ({
        ...s,
        scoreText:
          'Audio failed: ' + (err instanceof Error ? err.message : String(err)),
      }))
    }
  }, [clock, engine, releaseMic, status.demoPlaying])

  const handlePlay = useCallback(async () => {
    if (status.playRunning) {
      engine.stopPlay()
      releaseMic()
      return
    }
    // A song with no notes never opens the microphone; the engine says why.
    if (!currentSong?.parts.some((p) => p.notes.length > 0)) {
      engine.startPlay()
      return
    }
    // Starting Play also cancels any Listen that is still loading.
    const run = ++micRunRef.current
    setBusy('Requesting microphone access...')
    try {
      // Resume before any await, so the tap still counts in Safari.
      const resumed = clock.resume()
      resumed.catch(noop)
      const detector = await getDetector()
      if (run !== micRunRef.current) throw cancelledStart()
      // start() is what prompts for the microphone. It resumes its context first.
      const started = detector.start(clock.context())
      await Promise.all([started, resumed])
      if (run !== micRunRef.current) throw cancelledStart()
      engine.setInputActive(true)
      engine.startPlay()
    } catch (err) {
      if (!isCancelled(err)) {
        // A failed start after the microphone opened must not leave it on.
        releaseMic()
        const name = err instanceof Error ? err.name : ''
        const reason =
          name === 'NotAllowedError' || name === 'SecurityError'
            ? 'microphone permission was denied'
            : err instanceof Error
              ? err.message
              : String(err)
        setStatus((s) => ({ ...s, scoreText: `Microphone unavailable: ${reason}` }))
      }
    } finally {
      setBusy('')
    }
  }, [clock, currentSong, engine, getDetector, releaseMic, status.playRunning])

  /** Puts a parsed song in the menu and on the stage under the name it has there. */
  const loadSong = useCallback(
    (name: string, song: Song) => {
      setCustomSongs((prev) => ({ ...prev, [name]: song }))
      setSelected(name)
      engine.setSong(song)
      setBpm(song.bpm)
    },
    [engine]
  )

  const handleFile = useCallback(
    async (file: File) => {
      if (AUDIO_RE.test(file.name)) {
        // Server-side transcription, minutes at a time: it rides `converting`
        // rather than `busy`, so Play and Listen stay clickable throughout.
        setConverting('Uploading...')
        try {
          const { midi, title } = await transcribeAudio(file, setConverting)
          // Titles repeat and run long; the library is keyed by name.
          const name = songName(title)
          // The MIDI landed in work/ as the job's own output, so it is loaded
          // rather than saved — saving would store a second copy.
          loadSong(name, await parseMidi(midi, 'transcription'))
          setStatus((s) => ({ ...s, scoreText: `Loaded "${name}"` }))
        } catch (err) {
          setStatus((s) => ({
            ...s,
            scoreText:
              'Audio import failed: ' + (err instanceof Error ? err.message : String(err)),
          }))
        } finally {
          setConverting('')
        }
        return
      }
      setBusy('Converting...')
      try {
        const buffer = await file.arrayBuffer()
        const isXml =
          /\.xml$|\.musicxml$/i.test(file.name) ||
          new TextDecoder().decode(buffer.slice(0, 200)).includes('<score-partwise')
        const song = isXml
          ? parseMusicXML(new TextDecoder().decode(buffer))
          : await parseMidi(buffer)
        // The library keeps it for the next start; the menu needs it now, and
        // under whatever name it had free.
        const stored = await library.save(file.name.replace(/\.[^.]+$/, ''), song)
        loadSong(stored, song)
      } catch (err) {
        setStatus((s) => ({
          ...s,
          scoreText: 'Conversion failed: ' + (err instanceof Error ? err.message : String(err)),
        }))
      } finally {
        setBusy('')
      }
    },
    [loadSong]
  )

  /**
   * YouTube URL -> backend job -> MIDI -> the song library.
   *
   * Progress messages come straight from the server (downloading,
   * transcribing, ...), so the status line never invents a stage the backend
   * is not actually in.
   */
  const handleConvert = useCallback(async () => {
    const url = ytUrl.trim()
    if (!url || converting) return
    setConverting('Contacting the backend...')
    try {
      const { midi, title } = await convertYouTubeToMidi(url, setConverting)
      const song = await parseMidi(midi, 'transcription')
      // Titles repeat and run long; the library is keyed by name.
      const name = songName(title)
      // The MIDI already landed in work/ as the job's own output, so it is
      // loaded rather than saved — saving would store a second copy.
      loadSong(name, song)
      setYtUrl('')
      setStatus((s) => ({ ...s, scoreText: `Loaded "${name}"` }))
    } catch (err) {
      setStatus((s) => ({
        ...s,
        scoreText:
          'YouTube import failed: ' + (err instanceof Error ? err.message : String(err)),
      }))
    } finally {
      setConverting('')
    }
  }, [converting, loadSong, ytUrl])

  const diag = status.diagnostics
  const scoreText = status.scoreText
  const micLive = status.playRunning
  const levelPct = Math.min(100, Math.round(diag.inputLevel * 100))
  const latency = (ms: number | null) => (ms === null ? 'unknown' : `${ms.toFixed(1)} ms`)

  return (
    <div className="orpheus">
      <header className="masthead" ref={mastheadRef}>
        <h1 className="piece">{selected}</h1>
        <p className={ALERT_RE.test(scoreText) ? 'score score--alert' : 'score'}>
          {scoreText || ' '}
        </p>
      </header>

      <div className="controls" ref={controlsRef}>
        <label className="field">
          Song
          <select value={selected} onChange={(e) => setSelected(e.target.value)}>
            {Object.keys(songs).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Tempo
          <input
            type="range"
            min={40}
            max={200}
            value={bpm}
            onChange={(e) => setBpm(Number(e.target.value))}
          />
          <span className="field-value">{bpm}</span>
        </label>
        <label className="field">
          Mode
          <select value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
            <option value="timed">Timed</option>
            <option value="wait">Wait for you</option>
          </select>
        </label>
        <label className="field">
          Load file
          <input
            type="file"
            accept=".mid,.midi,.xml,.musicxml,.wav,.mp3"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void handleFile(file)
              e.target.value = ''
            }}
          />
        </label>
        <label className="field">
          YouTube
          <input
            type="url"
            value={ytUrl}
            placeholder="https://youtube.com/watch?v="
            onChange={(e) => setYtUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleConvert()
            }}
            disabled={converting !== ''}
          />
        </label>
        <button
          type="button"
          className="btn"
          onClick={() => void handleConvert()}
          disabled={converting !== '' || ytUrl.trim() === ''}
        >
          {converting ? 'Converting...' : 'Convert'}
        </button>
        <div className="actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void handlePlay()}
            disabled={busy !== ''}
          >
            {status.playRunning ? 'Stop' : 'Play'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void handleListen()}
            disabled={busy !== ''}
          >
            {status.demoPlaying ? 'Stop' : 'Listen'}
          </button>
        </div>
      </div>

      <div className="notices" ref={noticesRef}>
        <div className="busy">{busy || converting || ' '}</div>
        <div className="telemetry">
          {micLive && (
            <div className="meter" aria-hidden="true">
              <div className="meter-fill" style={{ width: `${levelPct}%` }} />
            </div>
          )}
          <details className="details">
            <summary>Input detail</summary>
            <div className="status">
              <div>
                ctx: {diag.ctxState} @ {diag.ctxSampleRate}
              </div>
              <div>
                chunks: {diag.chunkCount} level: {diag.inputLevel.toFixed(3)} peak:{' '}
                {diag.peakProb.toFixed(2)} infer: {diag.inferenceMs.toFixed(0)}ms
              </div>
              <div>
                tensors: {diag.tensorCount} snapshot age: {diag.snapshotAgeMs.toFixed(0)} ms
                skipped: {diag.skippedSeconds.toFixed(2)} s
              </div>
              <div>
                Audio system latency: base {latency(diag.baseLatencyMs)}, output{' '}
                {latency(diag.outputLatencyMs)}
              </div>
              <div>input: {diag.inputLabel || 'none'}</div>
              <div>capture settings: {diag.inputSettings || 'none'}</div>
            </div>
          </details>
        </div>
      </div>

      <ResultsPanel
        engine={engine}
        clock={clock}
        getDetector={getDetector}
        song={currentSong ?? null}
        songId={null}
        running={status.playRunning}
        reloadSong={noopAsync}
        practiseRange={noop}
      />
      <MicSetupPanel
        engine={engine}
        clock={clock}
        getDetector={getDetector}
        song={currentSong ?? null}
        songId={null}
        running={status.playRunning}
        reloadSong={noopAsync}
        practiseRange={noop}
      />
      <RhythmPanel
        engine={engine}
        clock={clock}
        getDetector={getDetector}
        song={currentSong ?? null}
        songId={null}
        running={status.playRunning}
        reloadSong={noopAsync}
        practiseRange={noop}
      />

      <div className="instrument">
        <canvas ref={staffRef} className="staff-canvas" />
        <div className="felt" />
        <div className="stage" ref={stageRef}>
          <canvas ref={fallingRef} className="falling-canvas" />
          <div ref={keyboardElRef} className="keyboard" />
        </div>
      </div>
    </div>
  )
}
