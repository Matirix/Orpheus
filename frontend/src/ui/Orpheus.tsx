import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AUDIO_RE, transcribeAudio } from '../api/audio'
import { importYouTube, type ImportedSong } from '../api/youtube'
import { GameEngine, type EngineStatus } from '../game/engine'
import { ToneAudioClock, type PianoVoice } from '../playback/clock'
import { loadVoice } from '../playback/sampler'
import { EMPTY_DIAGNOSTICS, type NoteDetector } from '../audio/detector'
import { BUILTIN_SONGS } from '../songs/builtin'
import { library, type LibraryEntry } from '../songs/library'
import { parseMidi } from '../songs/midi'
import { decodeMusicXML, parseMusicXML } from '../songs/musicxml'
import type { Song } from '../songs/types'
import type { Mode } from '../game/modes'
import { practiceOptions, type OtherNotes } from '../game/practice'
import { MIN_FALLING_HEIGHT } from '../render/layout'
import { ScoreView } from '../render/score-view'
import { ScreenWakeLock, type WakeLockState } from './wake-lock/wake-lock'
import { ResultsPanel } from './panels/ResultsPanel'
import { MicSetupPanel } from './panels/MicSetupPanel'
import { RhythmPanel } from './panels/RhythmPanel'
import { PracticeControls } from './controls/PracticeControls'
import { LoopControls } from './controls/LoopControls'
import { TempoControls } from './controls/TempoControls'
import type { MetronomeMode } from '../game/metronome'
import { DEFAULT_RAMP, isValidLoop, rangeFromMeasures } from '../game/loop'
import { readSetup, saveSetup, type PracticeSetup } from './practice-setup'
import './Orpheus.css'

const BUILTIN_PREFIX = 'builtin:'
const REQUESTING_MIC = 'Requesting microphone access...'

/** A song the app has loaded: its library id and its parsed data. */
interface LoadedSong {
  id: string
  song: Song
}

/** Gives the engine the song's saved loop and speed, and returns what it accepted. */
function restoreSetup(engine: GameEngine, id: string, song: Song): PracticeSetup {
  const setup = readSetup(id, song.measures.length)
  const range = setup.loop ? rangeFromMeasures(song, setup.first, setup.last) : null
  const loop = range !== null && isValidLoop(song, range)
  if (loop) engine.setLoop(range, setup.ramp ? DEFAULT_RAMP : null)
  engine.setSpeed(setup.speed)
  return { ...setup, loop, speed: engine.getSpeed() }
}

/** The clock and the engine must be the same instance pair. The first built-in song is set up here. */
function createEnginePair(): {
  clock: ToneAudioClock
  engine: GameEngine
  initial: LoadedSong | null
  setup: PracticeSetup | null
} {
  const clock = new ToneAudioClock()
  const engine = new GameEngine({ clock })
  engine.setFullKeyboard(readFullKeyboard())
  const title = Object.keys(BUILTIN_SONGS)[0]
  const song = title === undefined ? undefined : BUILTIN_SONGS[title]
  if (!title || !song) return { clock, engine, initial: null, setup: null }
  engine.setSong(song)
  const id = BUILTIN_PREFIX + title
  return { clock, engine, initial: { id, song }, setup: restoreSetup(engine, id, song) }
}

function isBuiltin(id: string): boolean {
  return id.startsWith(BUILTIN_PREFIX)
}

/** True for a MusicXML file by name, or by its opening text in UTF-8 or UTF-16 (from the BOM). */
function looksLikeScore(name: string, buffer: ArrayBuffer): boolean {
  if (/\.xml$|\.musicxml$/i.test(name)) return true
  const head = buffer.slice(0, 4096)
  const bytes = new Uint8Array(head)
  const label =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8'
  return new TextDecoder(label).decode(head).includes('<score-partwise')
}

function disposeVoice(voice: PianoVoice): void {
  try {
    voice.dispose?.()
  } catch (err) {
    console.warn('Could not free an unused piano sound', err)
  }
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

const ZOOM_KEY = 'orpheus.scoreZoom.v1'
const DEFAULT_ZOOM = 45
const ZOOM_STEP = 5
const MIN_ZOOM = 30
const MAX_ZOOM = 80
const SCORE_FAILED = 'The full score could not be shown, so the simple staff is being used.'

/** The saved zoom if it is a usable value; otherwise the default. Storage can be blocked, so it is read defensively. */
function readZoom(): number {
  try {
    const value = Number(window.localStorage.getItem(ZOOM_KEY))
    return Number.isFinite(value) && value >= MIN_ZOOM && value <= MAX_ZOOM ? value : DEFAULT_ZOOM
  } catch {
    return DEFAULT_ZOOM
  }
}

function saveZoom(zoom: number): void {
  try {
    window.localStorage.setItem(ZOOM_KEY, String(zoom))
  } catch {
    // The zoom still applies for this visit.
  }
}

/** Which of the two instrument views is shown. The keyboard is always shown. */
type ViewChoice = 'both' | 'score' | 'falling'
const VIEW_KEY = 'orpheus.view.v1'
const FULL_KEYBOARD_KEY = 'orpheus.fullKeyboard.v1'
const VIEWS: readonly ViewChoice[] = ['both', 'score', 'falling']

function readView(): ViewChoice {
  try {
    const value = window.localStorage.getItem(VIEW_KEY)
    return VIEWS.find((v) => v === value) ?? 'both'
  } catch {
    return 'both'
  }
}

function saveView(view: ViewChoice): void {
  try {
    window.localStorage.setItem(VIEW_KEY, view)
  } catch {
    // The view still changes for this visit.
  }
}

function readFullKeyboard(): boolean {
  try {
    return window.localStorage.getItem(FULL_KEYBOARD_KEY) === 'true'
  } catch {
    return false
  }
}

function saveFullKeyboard(on: boolean): void {
  try {
    window.localStorage.setItem(FULL_KEYBOARD_KEY, String(on))
  } catch {
    // The choice still applies for this visit.
  }
}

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
  const [mode, setMode] = useState<Mode>('timed')
  // Held as one state object, not a useMemo + ref: React re-runs the factory
  // under StrictMode, and a ref written during render keeps the *discarded*
  // clock while the engine keeps its own — so priming the ref primed the wrong
  // clock and Listen never played.
  const [{ clock, engine, initial, setup }] = useState(createEnginePair)

  const [status, setStatus] = useState<EngineStatus>({
    demoPlaying: false,
    paused: false,
    playRunning: false,
    scoreText: '',
    diagnostics: EMPTY_DIAGNOSTICS,
    lap: 0,
    speed: engine.getSpeed(),
  })
  const [busy, setBusy] = useState('')
  // Kept apart from `busy`: a conversion or an upload transcription runs for
  // minutes, and Play/Listen stay usable throughout.
  const [ytUrl, setYtUrl] = useState('')
  const [converting, setConverting] = useState('')

  // The song menu lists library ids. Built-in songs are always there; saved ones come from the server.
  const [entries, setEntries] = useState<LibraryEntry[]>(() => library.builtins())
  const [listError, setListError] = useState('')
  const [selectedId, setSelectedId] = useState(initial?.id ?? '')
  const [loaded, setLoaded] = useState<LoadedSong | null>(initial)
  const [songLoading, setSongLoading] = useState(false)
  const [songError, setSongError] = useState('')
  const [pendingImport, setPendingImport] = useState<ImportedSong | null>(null)
  const [metronome, setMetronomeState] = useState<MetronomeMode>('visual')
  // Which piano sound is in use: the samples, the synth fallback, or none yet.
  const [voiceKind, setVoiceKind] = useState<'none' | 'piano' | 'synth'>('none')
  const [soundLoading, setSoundLoading] = useState(false)
  // Practise choices reset with every new song.
  const [practiceKey, setPracticeKey] = useState('all')
  const [otherNotes, setOtherNotesState] = useState<OtherNotes>('show')
  const [playNotice, setPlayNotice] = useState('')
  // The loop: measure indexes, and whether it and its speed-up are on.
  const [loopFirst, setLoopFirst] = useState(setup?.first ?? 0)
  const [loopLast, setLoopLast] = useState(setup?.last ?? 0)
  const [loopOn, setLoopOn] = useState(setup?.loop ?? false)
  const [rampOn, setRampOn] = useState(setup?.ramp ?? false)
  const [loopError, setLoopError] = useState('')
  // The score is loading, shown, or replaced by the simple staff (no notation, or a score that failed).
  const [scorePhase, setScorePhase] = useState<'loading' | 'notation' | 'simple'>('simple')
  const [scoreFailed, setScoreFailed] = useState(false)
  const [zoom, setZoom] = useState(readZoom)
  const [view, setViewState] = useState<ViewChoice>(readView)
  const [fullKeyboard, setFullKeyboardState] = useState(readFullKeyboard)
  // null means "follow the default": open while no saved songs exist. Once the user opens or closes it, that choice holds.
  const [libraryOpen, setLibraryOpen] = useState<boolean | null>(null)
  // Whether the screen should stay awake; only Play asks for it.
  const [wakeState, setWakeState] = useState<WakeLockState>('off')
  // A Play request that is still starting. Pressing Stop then cancels it.
  const playPendingRef = useRef(false)
  // Bumped on every selection. A load or import that finishes after a newer selection is ignored.
  const selectionRef = useRef(0)
  // Bumped on every reload. Of overlapping reloads only the newest may replace the song.
  const reloadRef = useRef(0)
  const selectedIdRef = useRef(selectedId)
  // Kind of the voice now in use, so a failed retry can keep it.
  const soundKindRef = useRef<'none' | 'piano' | 'synth'>('none')
  // The one sound request in flight. Listen and Retry share it.
  const voiceRef = useRef<Promise<void> | null>(null)
  const aliveRef = useRef(false)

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
  const instrumentRef = useRef<HTMLDivElement | null>(null)
  const mastheadRef = useRef<HTMLElement | null>(null)
  const controlsRef = useRef<HTMLDivElement | null>(null)
  const noticesRef = useRef<HTMLDivElement | null>(null)
  const scoreAreaRef = useRef<HTMLDivElement | null>(null)
  const scoreHostRef = useRef<HTMLDivElement | null>(null)
  const scoreViewRef = useRef<ScoreView | null>(null)
  const libraryRef = useRef<HTMLDetailsElement | null>(null)
  const settingsRef = useRef<HTMLDetailsElement | null>(null)
  // One lock for the page. It is created in state so StrictMode's second render does not start a second one.
  const [wakeLock] = useState(() => new ScreenWakeLock(undefined, undefined, setWakeState))

  const heading = entries.find((e) => e.id === selectedId)?.name ?? ''
  const practiceOpts = useMemo(() => (loaded ? practiceOptions(loaded.song) : []), [loaded])
  // Each warning is shown once, however many parts or repeats raised it.
  const scoreWarnings = useMemo(() => [...new Set(loaded?.song.warnings ?? [])], [loaded])

  /** Lists the songs on the server. Only the list is fetched: a song is downloaded when it is selected. */
  const refreshList = useCallback(async (): Promise<LibraryEntry[] | null> => {
    try {
      const list = await library.list()
      setEntries(list)
      setListError('')
      return list
    } catch {
      setListError('Your saved songs could not be listed.')
      return null
    }
  }, [])

  // Migration failing must not stop the list: each step runs on its own.
  useEffect(() => {
    void (async () => {
      try {
        await library.migrate()
      } catch (err) {
        console.warn('Could not move songs off local storage', err)
      }
      await refreshList()
    })()
  }, [refreshList])

  useEffect(() => engine.subscribe(setStatus), [engine])

  useEffect(() => {
    if (!loaded) return
    saveSetup(loaded.id, { first: loopFirst, last: loopLast, loop: loopOn, ramp: rampOn, speed: status.speed })
  }, [loaded, loopFirst, loopLast, loopOn, rampOn, status.speed])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  /** Turns the microphone off. End the run first, so turning it off cannot mark notes missed. */
  const releaseMic = useCallback(() => {
    micRunRef.current++
    playPendingRef.current = false
    setBusy((b) => (b === REQUESTING_MIC ? '' : b))
    detectorRef.current?.then((d) => d.stop(), noop)
    engine.setInputActive(false)
    engine.setDetected(new Set())
    // Play is the only thing that keeps the screen awake, so every end of it releases the lock.
    void wakeLock.disable()
  }, [engine, wakeLock])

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

  const lampRef = useCallback((el: HTMLElement | null) => engine.setBeatLamp(el), [engine])

  const changeMetronome = useCallback(
    (next: MetronomeMode) => {
      setMetronomeState(next)
      engine.setMetronome(next)
    },
    [engine]
  )

  const selectPractice = useCallback(
    (key: string) => {
      const option = practiceOpts.find((o) => o.key === key)
      if (!option) return
      setPracticeKey(key)
      engine.setPractice(option.selection)
      // With all notes there is no Other notes menu, so its choice goes back to showing.
      if (key === 'all') {
        setOtherNotesState('show')
        engine.setOtherNotes('show')
      }
    },
    [engine, practiceOpts]
  )

  const changeOtherNotes = useCallback(
    (next: OtherNotes) => {
      setOtherNotesState(next)
      engine.setOtherNotes(next)
    },
    [engine]
  )

  /** Changing to Wait mode turns accompaniment off, since it needs the steady clock of Timed mode. */
  const changeMode = useCallback(
    (next: Mode) => {
      setMode(next)
      if (next === 'wait' && otherNotes === 'play') changeOtherNotes('show')
    },
    [changeOtherNotes, otherNotes]
  )

  /** Gives the engine the chosen bars, or none. Speed-up only with the loop. */
  const applyLoop = useCallback(
    (first: number, last: number, on: boolean, ramp: boolean) => {
      if (!on) {
        engine.setLoop(null)
        return
      }
      const range = loaded ? rangeFromMeasures(loaded.song, first, last) : null
      if (!range) return
      try {
        engine.setLoop(range, ramp ? DEFAULT_RAMP : null)
        setLoopError('')
      } catch (err) {
        setLoopError(err instanceof Error ? err.message : String(err))
      }
    },
    [engine, loaded]
  )

  /** Hands a loaded song to the engine: once per selection, never from an effect. */
  const applySong = useCallback(
    (id: string, song: Song) => {
      engine.setSong(song)
      // The engine forgets its practice choices and loop with the old score, so the controls go back too.
      setPracticeKey('all')
      setOtherNotesState('show')
      const saved = restoreSetup(engine, id, song)
      setLoopFirst(saved.first)
      setLoopLast(saved.last)
      setLoopOn(saved.loop)
      setRampOn(saved.ramp)
      setLoopError('')
      // The engine does not announce the speed it resets for a new song.
      setStatus((s) => ({ ...s, speed: saved.speed }))
      setLoaded({ id, song })
      setSongLoading(false)
    },
    [engine]
  )

  /**
   * Selects a library id. Playback and the microphone stop at once, and the
   * song is loaded in the background. An older selection's result is dropped.
   */
  const selectSong = useCallback(
    (id: string) => {
      const seq = ++selectionRef.current
      selectedIdRef.current = id
      engine.stopPlay()
      engine.stopDemo()
      releaseMic()
      setSelectedId(id)
      setLoaded(null)
      setSongError('')
      setSongLoading(true)
      setPracticeKey('all')
      setOtherNotesState('show')
      setPlayNotice('')
      library.load(id).then(
        (song) => {
          if (seq !== selectionRef.current) return
          applySong(id, song)
        },
        (err: unknown) => {
          if (seq !== selectionRef.current) return
          setSongLoading(false)
          setSongError(err instanceof Error ? err.message : String(err))
        }
      )
    },
    [applySong, engine, releaseMic]
  )

  /**
   * Reloads the selected server song after its score changed. Rejects on
   * failure, and keeps the working song.
   */
  const reloadSong = useCallback(async () => {
    const id = selectedIdRef.current
    if (!id || isBuiltin(id)) return
    const seq = selectionRef.current
    const reload = ++reloadRef.current
    // Only the newest reload of the selected song may replace it.
    const current = () => seq === selectionRef.current && reload === reloadRef.current
    library.invalidate(id)
    const list = await library.list()
    setEntries(list)
    if (!current()) return
    const song = await library.load(id)
    if (!current()) return
    engine.stopPlay()
    engine.stopDemo()
    releaseMic()
    // A changed score can move the bars, so the saved loop no longer means the same notes.
    saveSetup(id)
    applySong(id, song)
  }, [applySong, engine, releaseMic])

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

  useEffect(() => () => wakeLock.dispose(), [wakeLock])

  // Starting a run or Listen closes Settings, which would cover the instrument, and the library unless in use.
  useEffect(() => {
    if (!(status.playRunning || status.demoPlaying)) return
    if (settingsRef.current) settingsRef.current.open = false
    if (libraryRef.current?.contains(document.activeElement)) return
    setLibraryOpen(false)
  }, [status.playRunning, status.demoPlaying])

  // A hidden page cannot keep the microphone open.
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) return
      // A paused run stays where it is: its clock is already stopped.
      if (engine.getStatus().playRunning && !engine.getStatus().paused) {
        engine.abortRun('Paused because the app was in the background. Press Play to start again.')
      }
      releaseMic()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [engine, releaseMic])


  /** Shows the score, the falling notes, or both. The areas are hidden, not unmounted, so nothing is lost. */
  const changeView = useCallback((next: ViewChoice) => {
    setViewState(next)
    saveView(next)
  }, [])

  const changeFullKeyboard = useCallback(
    (on: boolean) => {
      setFullKeyboardState(on)
      saveFullKeyboard(on)
      engine.setFullKeyboard(on)
    },
    [engine]
  )

  // One score view for as long as the page is shown. Unmounting detaches it from the engine first.
  useEffect(() => {
    const host = scoreHostRef.current
    if (!host) return
    const view = new ScoreView()
    view.mount(host)
    scoreViewRef.current = view
    view.setZoom(readZoom()).catch(noop)
    return () => {
      engine.setScoreView(null)
      view.unmount()
      if (scoreViewRef.current === view) scoreViewRef.current = null
    }
  }, [engine])

  // Loads the selected song's score. Only the newest load may attach its score to the engine.
  useEffect(() => {
    const view = scoreViewRef.current
    if (!view) return
    // The previous song's score must not stay attached while this one loads.
    engine.setScoreView(null)
    if (!loaded?.song.notation) {
      view.clear()
      setScorePhase('simple')
      setScoreFailed(false)
      return
    }
    let current = true
    setScorePhase('loading')
    setScoreFailed(false)
    view.load(loaded.song).then(
      () => {
        if (!current) return
        engine.setScoreView(view)
        setScorePhase('notation')
      },
      (err: unknown) => {
        if (!current) return
        console.error('The score could not be shown', err)
        view.clear()
        engine.setScoreView(null)
        setScorePhase('simple')
        setScoreFailed(true)
      }
    )
    return () => {
      current = false
    }
  }, [engine, loaded])

  /** Saves the zoom and redraws the score when one is shown. A failed redraw falls back to the simple staff. */
  const changeZoom = useCallback(
    (next: number) => {
      setZoom(next)
      saveZoom(next)
      const view = scoreViewRef.current
      if (!view) return
      view.setZoom(next).catch((err: unknown) => {
        console.error('The score could not be zoomed', err)
        view.clear()
        engine.setScoreView(null)
        setScorePhase('simple')
        setScoreFailed(true)
      })
    },
    [engine]
  )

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
    const scoreArea = scoreAreaRef.current
    const library = libraryRef.current
    const instrument = instrumentRef.current
    if (
      !keyboardEl ||
      !falling ||
      !staff ||
      !stage ||
      !masthead ||
      !controls ||
      !notices ||
      !scoreArea ||
      !library ||
      !instrument
    )
      return

    let last = { width: 0, height: 0, ratio: 0 }

    const relayout = () => {
      const pad = getComputedStyle(instrument)
      const sides =
        (Number.parseFloat(pad.paddingLeft) || 0) + (Number.parseFloat(pad.paddingRight) || 0)
      // The instrument's width comes from the page, never from the keys inside it, which scroll.
      const width = Math.floor((instrument.clientWidth || window.innerWidth) - sides)
      const rect = stage.getBoundingClientRect()
      // Document-relative so a scrolled page does not distort the answer.
      const top = rect.top + window.scrollY
      const height = Math.max(
        MIN_FALLING_HEIGHT,
        Math.round(window.innerHeight - top - keyboardHeight())
      )
      // Zooming the browser or moving to another screen changes the pixel ratio, which the canvases use.
      const ratio = window.devicePixelRatio
      if (width === last.width && height === last.height && ratio === last.ratio) return
      last = { width, height, ratio }
      engine.mount(keyboardEl, falling, staff, width, height)
    }

    relayout()
    // A ResizeObserver only reports size, never movement — so every element
    // above the stage whose box can grow (the score wrapping, the control
    // strip wrapping to a second row, the meter appearing, the detail panel
    // opening, the staff's first draw) is watched too, or the keyboard would
    // drift below the fold unnoticed.
    const observer = new ResizeObserver(relayout)
    for (const el of [stage, staff, masthead, controls, notices, scoreArea, library, instrument]) {
      observer.observe(el)
    }
    window.addEventListener('resize', relayout)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', relayout)
      engine.unmount()
    }
  }, [engine])

  /**
   * Loads the piano, or the synth when the samples fail. Only one request runs
   * at a time: a call during a load gets that load. A working synth is kept
   * when a retry falls back again, and the new fallback is disposed.
   */
  const loadSound = useCallback((): Promise<void> => {
    if (voiceRef.current) return voiceRef.current
    setSoundLoading(true)
    const pending: Promise<void> = loadVoice()
      .then(({ voice, sampled, error }) => {
        // Unmounted while loading: nothing will ever use this voice.
        if (!aliveRef.current) {
          disposeVoice(voice)
          return
        }
        const keepCurrent = !sampled && clock.hasVoice()
        if (keepCurrent) {
          disposeVoice(voice)
        } else {
          clock.setVoice(voice)
          soundKindRef.current = sampled ? 'piano' : 'synth'
        }
        if (!sampled) console.warn('Playback is using the synth fallback:', error)
        setVoiceKind(soundKindRef.current)
        setSoundLoading(false)
      })
      .catch((err: unknown) => {
        if (aliveRef.current) {
          setVoiceKind(soundKindRef.current)
          setSoundLoading(false)
        }
        throw err
      })
      .finally(() => {
        if (voiceRef.current === pending) voiceRef.current = null
      })
    voiceRef.current = pending
    return pending
  }, [clock])

  const retrySound = useCallback(async () => {
    try {
      // clock.start() resumes the AudioContext before its first await, so the tap still counts.
      await clock.start()
      await loadSound()
    } catch (err) {
      setStatus((s) => ({
        ...s,
        scoreText: 'Audio failed: ' + (err instanceof Error ? err.message : String(err)),
      }))
    }
  }, [clock, loadSound])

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
      if (voiceRef.current || !clock.hasVoice()) {
        setStatus((s) => ({ ...s, scoreText: 'Loading piano sounds...' }))
        await loadSound()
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
  }, [clock, engine, loadSound, releaseMic, status.demoPlaying])

  /**
   * Starts the microphone and then the run, from the tap. Other notes sound only
   * when `timed` and chosen. A Stop during this start cancels it.
   */
  const startPlayRun = useCallback(
    async (timed: boolean) => {
      // Other notes sound only in Timed mode, and only when they were chosen.
      const accompany = otherNotes === 'play' && timed
      setPlayNotice('')
      // Asked for at once, without waiting: a lock that fails only gives a notice.
      void wakeLock.enable()
      // Starting Play also cancels any Listen that is still loading.
      const run = ++micRunRef.current
      playPendingRef.current = true
      setBusy(REQUESTING_MIC)
      try {
        // Resume before any await, so the tap still counts in Safari. clock.start() does the same.
        const audio = accompany ? clock.start() : clock.resume()
        audio.catch(noop)
        // A failed sound is not a failed Play: the notes that are not played simply stay silent.
        // The voice is loaded once: a later Play reuses it, and a load already running is shared.
        const sound = accompany
          ? audio
              .then(() => (clock.hasVoice() && !voiceRef.current ? undefined : loadSound()))
              .then(
                () => true,
                (err: unknown) => {
                  console.warn('Other notes will not sound', err)
                  return false
                }
              )
          : Promise.resolve(true)
        const detector = await getDetector()
        if (run !== micRunRef.current) throw cancelledStart()
        // start() is what prompts for the microphone. It resumes its context first.
        const started = detector.start(clock.context())
        await Promise.all([started, accompany ? sound : audio])
        const soundReady = await sound
        if (run !== micRunRef.current) throw cancelledStart()
        playPendingRef.current = false
        engine.setInputActive(true)
        engine.startPlay()
        // startPlay() starts no run when nothing in the range can be scored; the microphone must not stay open.
        if (!engine.getStatus().playRunning) {
          releaseMic()
          return
        }
        if (accompany && !soundReady) {
          setPlayNotice('Playing without the other notes because their sound could not be loaded.')
        }
      } catch (err) {
        // A start that an older Play or Stop has overtaken must not touch the newer one.
        if (run === micRunRef.current) {
          // A failed or cancelled start must not leave the microphone or the wake lock on.
          releaseMic()
          if (isCancelled(err)) return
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
        if (run === micRunRef.current) {
          playPendingRef.current = false
          setBusy('')
        }
      }
    },
    [clock, engine, getDetector, loadSound, otherNotes, releaseMic, wakeLock]
  )

  const handlePlay = useCallback(async () => {
    // The run may have started since the page was last drawn, so the engine is asked too.
    if (status.playRunning || engine.getStatus().playRunning) {
      engine.stopPlay()
      releaseMic()
      return
    }
    // Stop while the microphone or the accompaniment is still starting: nothing starts.
    if (playPendingRef.current) {
      playPendingRef.current = false
      micRunRef.current++
      releaseMic()
      setBusy('')
      return
    }
    // A song with no notes never opens the microphone; the engine says why.
    if (!loaded?.song.parts.some((p) => p.notes.length > 0)) {
      engine.startPlay()
      return
    }
    await startPlayRun(mode === 'timed')
  }, [engine, loaded, mode, releaseMic, startPlayRun, status.playRunning])


  const playDisabled = (busy !== '' && busy !== REQUESTING_MIC) || loaded === null

  // Space plays, pauses and resumes, unless a control has the focus and Space already means something there.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && settingsRef.current) settingsRef.current.open = false
      if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
      const target = e.target as Element
      if (target.closest('input, select, textarea, button, summary, a, [contenteditable]')) return
      e.preventDefault() // or the page scrolls
      const now = engine.getStatus()
      if (now.paused) engine.resume()
      else if (now.playRunning || now.demoPlaying) engine.pause()
      else if (!playDisabled) void handlePlay()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [engine, handlePlay, playDisabled])

  /**
   * The weak-bar button: loops the range in Timed mode and starts Play from the tap.
   * Ignored while a song loads, or for an empty range.
   */
  const practiseRange = useCallback(
    (startBeat: number, endBeat: number) => {
      const song = loaded?.song
      if (!song || songLoading || !isValidLoop(song, { startBeat, endBeat })) return
      const measures = song.measures
      // Bars whose edges match the range; otherwise the bar holding the start and the last bar that overlaps.
      let first = measures.findIndex((m) => Math.abs(m.startBeat - startBeat) <= 1e-6)
      if (first < 0) first = measures.findIndex((m) => m.startBeat <= startBeat && startBeat < m.startBeat + m.beats)
      let last = measures.findIndex((m) => Math.abs(m.startBeat + m.beats - endBeat) <= 1e-6)
      if (last < 0) {
        measures.forEach((m, i) => {
          if (m.startBeat < endBeat && m.startBeat + m.beats > startBeat) last = i
        })
      }
      if (first < 0 || last < first) return
      // End any run and Listen first, so starting Play below cannot end the new run.
      engine.stopPlay()
      engine.stopDemo()
      releaseMic()
      try {
        engine.setLoop({ startBeat, endBeat }, null)
      } catch {
        return
      }
      engine.setMode('timed')
      setMode('timed')
      setLoopFirst(first)
      setLoopLast(last)
      setLoopOn(true)
      setRampOn(false)
      setLoopError('')
      void startPlayRun(true)
    },
    [engine, loaded, releaseMic, songLoading, startPlayRun]
  )

  /**
   * Adds a saved entry to the menu, refreshes the list, and selects it. An upload
   * only selects its song when the user has not chosen another since `seq`.
   */
  const showSaved = useCallback(
    async (saved: LibraryEntry, seq: number) => {
      setEntries((prev) => (prev.some((e) => e.id === saved.id) ? prev : [...prev, saved]))
      const list = await refreshList()
      const name = list?.find((e) => e.id === saved.id)?.name ?? saved.name
      if (seq !== selectionRef.current) {
        setStatus((s) => ({ ...s, scoreText: `Added "${name}"` }))
        return
      }
      selectSong(saved.id)
      setStatus((s) => ({ ...s, scoreText: `Loaded "${name}"` }))
    },
    [refreshList, selectSong]
  )

  /**
   * Selects an import once the server has it in the list. A selection the user
   * made while the import ran is kept: the import is only added.
   */
  const finishImport = useCallback(
    async (imported: ImportedSong, seqAtStart: number) => {
      const list = await refreshList()
      const entry = list?.find((e) => e.id === imported.id)
      if (!entry) {
        // Shown in the notices, with Try again.
        setPendingImport(imported)
        return
      }
      setPendingImport(null)
      if (seqAtStart !== selectionRef.current) {
        setStatus((s) => ({ ...s, scoreText: `Added "${entry.name}"` }))
        return
      }
      selectSong(entry.id)
      setStatus((s) => ({ ...s, scoreText: `Loaded "${entry.name}"` }))
    },
    [refreshList, selectSong]
  )

  const handleFile = useCallback(
    async (file: File) => {
      if (AUDIO_RE.test(file.name)) {
        // Server-side transcription, minutes at a time: it rides `converting`
        // rather than `busy`, so Play and Listen stay clickable throughout.
        const seq = selectionRef.current
        setConverting('Uploading...')
        try {
          const imported = await transcribeAudio(file, setConverting)
          await finishImport(imported, seq)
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
      const seq = selectionRef.current
      setBusy('Converting...')
      try {
        if (/\.mxl$/i.test(file.name)) {
          throw new Error(
            'Compressed .mxl files are not supported. Export an uncompressed .musicxml file instead.'
          )
        }
        if (file.type.startsWith('image/') || /\.(pdf|png|jpe?g|heic|webp|gif|tiff?)$/i.test(file.name)) {
          throw new Error(
            'PDFs and images are not supported. Convert them to MusicXML first, for example with Audiveris.'
          )
        }
        const buffer = await file.arrayBuffer()
        const name = file.name.replace(/\.[^.]+$/, '')
        if (looksLikeScore(file.name, buffer)) {
          // Checked before saving, so a bad score is never stored. The original file is what gets saved.
          parseMusicXML(decodeMusicXML(buffer))
          await showSaved(await library.saveScore(name, file), seq)
        } else {
          await showSaved(await library.saveSong(name, await parseMidi(buffer)), seq)
        }
      } catch (err) {
        setStatus((s) => ({
          ...s,
          scoreText: 'Conversion failed: ' + (err instanceof Error ? err.message : String(err)),
        }))
      } finally {
        setBusy('')
      }
    },
    [finishImport, showSaved]
  )

  /**
   * YouTube URL -> backend job -> the song library. The server keeps the
   * finished song under the job's id, so the library loads it from there.
   *
   * Progress messages come straight from the server (downloading,
   * transcribing, ...), so the status line never invents a stage the backend
   * is not actually in.
   */
  const handleConvert = useCallback(async () => {
    const url = ytUrl.trim()
    if (!url || converting) return
    const seq = selectionRef.current
    setConverting('Contacting the backend...')
    try {
      const imported = await importYouTube(url, setConverting)
      setYtUrl('')
      await finishImport(imported, seq)
    } catch (err) {
      setStatus((s) => ({
        ...s,
        scoreText:
          'YouTube import failed: ' + (err instanceof Error ? err.message : String(err)),
      }))
    } finally {
      setConverting('')
    }
  }, [converting, finishImport, ytUrl])

  const songId = isBuiltin(selectedId) ? null : selectedId
  const diag = status.diagnostics
  const scoreText = status.scoreText
  const micLive = status.playRunning
  const levelPct = Math.min(100, Math.round(diag.inputLevel * 100))
  const latency = (ms: number | null) => (ms === null ? 'unknown' : `${ms.toFixed(1)} ms`)

  const libraryIsOpen = libraryOpen ?? !entries.some((e) => e.kind !== 'builtin')
  const wakeNotice =
    status.playRunning && (wakeState === 'unsupported' || wakeState === 'failed')

  return (
    <div className="orpheus">
      <header className="masthead" ref={mastheadRef}>
        <h1 className="piece">{heading}</h1>
        <p className={ALERT_RE.test(scoreText) ? 'score score--alert' : 'score'}>
          {scoreText || ' '}
        </p>
        <label className="field song-field">
          Song
          <select value={selectedId} onChange={(e) => selectSong(e.target.value)}>
            {entries.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.draft ? `${entry.name} (draft)` : entry.name}
              </option>
            ))}
          </select>
        </label>
      </header>

      {/* The practice bar stays at the top while the page scrolls. */}
      <div
        className="controls"
        ref={controlsRef}
        // A mouse or touch press gives the focus back, so Space still plays. Keyboard presses (detail 0) keep it.
        onClick={(e) => {
          const pressed = (e.target as Element).closest<HTMLElement>('button, summary')
          if (e.detail > 0) pressed?.blur()
        }}
      >
        <div className="actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void handlePlay()}
            disabled={playDisabled}
            aria-keyshortcuts="Space"
          >
            {status.playRunning || busy === REQUESTING_MIC ? 'Stop' : 'Play'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void handleListen()}
            disabled={busy !== '' || loaded === null}
          >
            {status.demoPlaying ? 'Stop' : 'Listen'}
          </button>
          {(status.playRunning || status.demoPlaying) && (
            <button type="button" className="btn" onClick={() => (status.paused ? engine.resume() : engine.pause())}>
              {status.paused ? 'Resume' : 'Pause'}
            </button>
          )}
        </div>
        <label className="field">
          Mode
          <select value={mode} onChange={(e) => changeMode(e.target.value as Mode)}>
            <option value="timed">Timed</option>
            <option value="wait">Wait for you</option>
          </select>
        </label>
        <span className="beat-lamp" ref={lampRef} hidden={metronome === 'off'} aria-hidden="true" />
        <div className="loop-group">
          <LoopControls
            measures={loaded?.song.measures ?? []}
            first={loopFirst}
            last={loopLast}
            enabled={loopOn}
            rampEnabled={rampOn}
            disabled={status.playRunning || status.demoPlaying || songLoading || busy !== ''}
            error={loopError}
            onChange={(first, last) => {
              setLoopFirst(first)
              setLoopLast(last)
              applyLoop(first, last, loopOn, rampOn)
            }}
            onEnabled={(on) => {
              setLoopOn(on)
              applyLoop(loopFirst, loopLast, on, rampOn)
            }}
            onRamp={(ramp) => {
              setRampOn(ramp)
              applyLoop(loopFirst, loopLast, loopOn, ramp)
            }}
          />
        </div>
        {/* Set-and-forget choices. Closed, not unmounted. */}
        <details className="settings" ref={settingsRef}>
          <summary className="btn">
            {status.speed === 100 ? 'Settings' : `Settings (speed ${status.speed}%)`}
          </summary>
          <div className="settings-body">
            <fieldset className="group">
              <legend>Tempo</legend>
              <TempoControls
                speed={status.speed}
                bpm={loaded?.song.bpm ?? 0}
                bpmTrusted={loaded?.song.bpmTrusted ?? false}
                metronome={metronome}
                mode={mode}
                disabled={loaded === null}
                onSpeed={(percent) => engine.setSpeed(percent)}
                onMetronome={changeMetronome}
              />
            </fieldset>
            <fieldset className="group">
              <legend>Parts</legend>
              <PracticeControls
                options={practiceOpts}
                selectedKey={practiceKey}
                otherNotes={otherNotes}
                mode={mode}
                disabled={status.playRunning || status.demoPlaying}
                onSelect={selectPractice}
                onOtherNotes={changeOtherNotes}
              />
            </fieldset>
            <fieldset className="group">
              <legend>Display</legend>
              <label className="field">
                View
                <select value={view} onChange={(e) => changeView(e.target.value as ViewChoice)}>
                  <option value="both">Score and falling notes</option>
                  <option value="score">Score</option>
                  <option value="falling">Falling notes</option>
                </select>
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={fullKeyboard}
                  onChange={(e) => changeFullKeyboard(e.target.checked)}
                />
                Show all 88 keys
              </label>
            </fieldset>
          </div>
        </details>
      </div>

      {/* Imports only. Closed by default once the library has saved songs, and closed by a run. */}
      <details className="library" ref={libraryRef} open={libraryIsOpen}>
        {/* The state, not the browser's toggle, decides: the first drawing is not a user's choice. */}
        <summary
          onClick={(e) => {
            e.preventDefault()
            setLibraryOpen(!libraryIsOpen)
          }}
        >
          Library
        </summary>
        <div className="library-body">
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
        </div>
      </details>

      {/* Progress and problems stay visible here, even when the Library is closed. */}
      <div className="notices" ref={noticesRef}>
        {listError && (
          <p className="score score--alert">
            {listError}{' '}
            <button type="button" className="btn" onClick={() => void refreshList()}>
              Try again
            </button>
          </p>
        )}
        {songError && (
          <p className="score score--alert">
            {songError}{' '}
            <button type="button" className="btn" onClick={() => selectSong(selectedId)}>
              Try again
            </button>
          </p>
        )}
        {pendingImport && (
          <p className="score score--alert">
            The import finished, but the song is not in the library yet.{' '}
            <button
              type="button"
              className="btn"
              onClick={() => void finishImport(pendingImport, selectionRef.current)}
            >
              Try again
            </button>
          </p>
        )}
        {playNotice && <p className="score">{playNotice}</p>}
        {wakeNotice && (
          <p className="score">
            The screen may turn off while you play. You can change Auto-Lock in iPad Settings.
          </p>
        )}
        <div className="busy">
          {busy || converting || (songLoading ? 'Loading song...' : '') || ' '}
        </div>
        {micLive && (
          <div className="meter" aria-hidden="true">
            <div className="meter-fill" style={{ width: `${levelPct}%` }} />
          </div>
        )}
      </div>

      <div className="instrument" ref={instrumentRef}>
        <div className="score-area" ref={scoreAreaRef} hidden={view === 'falling'}>
          {scorePhase !== 'simple' && (
            <div className="score-tools">
              <button
                type="button"
                className="btn"
                onClick={() => changeZoom(Math.max(MIN_ZOOM, zoom - ZOOM_STEP))}
                disabled={zoom <= MIN_ZOOM}
              >
                Zoom out
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => changeZoom(Math.min(MAX_ZOOM, zoom + ZOOM_STEP))}
                disabled={zoom >= MAX_ZOOM}
              >
                Zoom in
              </button>
            </div>
          )}
          {scoreFailed && <p className="score score--alert">{SCORE_FAILED}</p>}
          {scorePhase === 'loading' && <p className="score-loading">Loading score...</p>}
          {(loaded?.song.draft || scoreWarnings.length > 0) && (
            <div className="score-notes">
              {loaded?.song.draft && (
                <p className="score-note">Draft score: check the rhythm before practising.</p>
              )}
              {scoreWarnings.map((text) => (
                <p key={text} className="score-note">
                  {text}
                </p>
              ))}
            </div>
          )}
          <div className="score-host" ref={scoreHostRef} hidden={scorePhase !== 'notation'} />
          <canvas ref={staffRef} className="staff-canvas" hidden={scorePhase !== 'simple'} />
        </div>
        <div className="felt" />
        <div className="stage" ref={stageRef}>
          <canvas ref={fallingRef} className="falling-canvas" hidden={view === 'score'} />
          <div ref={keyboardElRef} className="keyboard" />
        </div>
      </div>

      <section className="tools" aria-label="Tools">
        <ResultsPanel
          engine={engine}
          clock={clock}
          getDetector={getDetector}
          song={loaded?.song ?? null}
          songId={songId}
          running={status.playRunning}
          reloadSong={reloadSong}
          practiseRange={practiseRange}
        />
        <MicSetupPanel
          engine={engine}
          clock={clock}
          getDetector={getDetector}
          song={loaded?.song ?? null}
          songId={songId}
          // A Play that is waiting for the microphone counts as running, so setup cannot cancel it.
          running={status.playRunning || busy === REQUESTING_MIC}
          reloadSong={reloadSong}
          practiseRange={practiseRange}
        />
        <RhythmPanel
          engine={engine}
          clock={clock}
          getDetector={getDetector}
          song={loaded?.song ?? null}
          songId={songId}
          running={status.playRunning}
          reloadSong={reloadSong}
          practiseRange={practiseRange}
        />
        <div className="sound">
          {voiceKind === 'piano' && <span>Piano sound</span>}
          {voiceKind === 'synth' && (
            <>
              <span>Simple sound. The piano sounds could not be loaded.</span>
              <button
                type="button"
                className="btn"
                onClick={() => void retrySound()}
                disabled={soundLoading || status.demoPlaying || status.playRunning}
              >
                Retry piano sounds
              </button>
            </>
          )}
        </div>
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
              tensors: {diag.tensorCount} snapshot age: {diag.snapshotAgeMs.toFixed(0)} ms skipped:{' '}
              {diag.skippedSeconds.toFixed(2)} s
            </div>
            <div>
              Audio system latency: base {latency(diag.baseLatencyMs)}, output{' '}
              {latency(diag.outputLatencyMs)}
            </div>
            <div>input: {diag.inputLabel || 'none'}</div>
            <div>capture settings: {diag.inputSettings || 'none'}</div>
          </div>
        </details>
      </section>
    </div>
  )
}
