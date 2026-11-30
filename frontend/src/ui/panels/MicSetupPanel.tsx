import { useEffect, useId, useReducer, useRef, useState, type ReactNode } from 'react'
import {
  DEFAULT_DETECTOR_SETTINGS,
  type DetectorSettings,
  type DetectorSpeed,
  type NoteDetector,
} from '../../audio/detector'
import type { DetectionProgress, NoteOnEvent } from '../../audio/events'
import {
  chordNotes,
  estimateOffset,
  percentile,
  recommendGate,
  type GateAdvice,
  type NoteTime,
  type TimingResult,
} from '../../audio/calibration'
import {
  loadInputProfile,
  removeInputProfile,
  saveInputProfile,
  type InputProfile,
} from '../../audio/input-profile'
import {
  IDLE_SETUP,
  setupReducer,
  type SetupState,
  type StepName,
} from '../../audio/mic-setup-state'
import type { PanelProps } from './types'
import './MicSetupPanel.css'

const QUIET_S = 3
const SOFT_S = 8
const LOUD_S = 5
const BASS_NOTE = 36 // C2
const BASS_WAIT_S = 8
const CHORD = [60, 64, 67] // C4, E4, G4
const CHORD_WINDOW_S = 1
const CHORD_WAIT_S = 10
const TIMING_NOTE = 60 // C4
const CLICKS = 8
const CLICK_LEAD_S = 2
const TIMING_TAIL_S = 1.5
const TIMING_WAIT_S = 10
const CLIP_PEAK = 0.99
const SILENCE_MS = 2000
const SAVE_DELAY_MS = 500
const METER_MS = 100
const EPS = 1e-6

const LOST_ON_CLOSE = 'These settings will be lost when the app closes.'
const NO_SOUND = 'No sound is arriving from the microphone.'

const STEP_TITLE: Record<StepName, string> = {
  quiet: 'Quiet',
  soft: 'Soft notes',
  loud: 'Loud notes',
  bass: 'Bass',
  chord: 'Chord',
  timing: 'Timing',
}

const STEP_INSTRUCTION: Record<StepName, string> = {
  quiet: 'Stay quiet for 3 seconds.',
  soft: 'Play 5 soft notes from different parts of the piano, for 8 seconds.',
  loud: 'Play 3 loud notes, for 5 seconds.',
  bass: 'Play C2, the low C.',
  chord: 'Play C4, E4 and G4 together.',
  timing: 'Play C4 on each click. Use the sound of the clicks, not the numbers on screen.',
}

const NOTE_NAME: Record<number, string> = { 60: 'C4', 64: 'E4', 67: 'G4' }

/** What each finished check found. Results drive the review; the audio stays in refs. */
interface Results {
  noise: number | null
  gate: GateAdvice | null
  peak: number | null
  bass: boolean | null
  heard: number[] | null
  /** Whether the notes heard were all within one chord window. */
  together: boolean
  /** 'skipped' when the player skipped timing. */
  timing: TimingResult | 'skipped' | null
}

const EMPTY_RESULTS: Results = {
  noise: null,
  gate: null,
  peak: null,
  bass: null,
  heard: null,
  together: false,
  timing: null,
}

/** The step currently listening. Its samples and times are only read by the step. */
interface StepRun {
  readonly name: StepName
  /** Audio time when the step began. Earlier levels and events are ignored. */
  readonly startAudio: number
  readonly rms: number[]
  peak: number
  readonly notes: NoteTime[]
  /** Audio times of the eight timing clicks; empty for other steps. */
  clicks: number[]
}

/**
 * What setup must put back if it is cancelled. Taken when setup opens, and again when
 * setup's own start loads the input's profile, since that is the value to return to.
 */
interface Snapshot {
  readonly settings: DetectorSettings
  readonly offsetMs: number | null
}

interface Handlers {
  onStarted(detector: NoteDetector, label: string): void
  onLevel(rms: number, peak: number, time: number): void
  onEvent(event: NoteOnEvent): void
  onProgress(progress: DetectionProgress): void
  onInterrupted(reason: string): void
  cancelIfActive(): void
  takeOverIfActive(): void
  unmount(): void
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

function micMessage(err: unknown): string {
  const name = err instanceof Error ? err.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone unavailable: microphone permission was denied.'
  }
  return `Microphone unavailable: ${err instanceof Error ? err.message : String(err)}`
}

function gateLine(advice: GateAdvice): string {
  switch (advice.reason) {
    case 'ok':
      return 'The room is quiet enough.'
    case 'too-noisy':
      return 'The room is too noisy for a reliable silence gate. The gate you had before will stay.'
    case 'too-quiet':
      return 'Your soft notes were too quiet to set a gate. The gate you had before will stay.'
    case 'not-enough-audio':
      return 'Not enough audio was heard to set a gate. The gate you had before will stay.'
  }
}

function timingLine(timing: TimingResult | 'skipped' | null): string {
  if (timing === null) return 'Timing was not tested.'
  if (timing === 'skipped') return 'Timing was skipped. The timing saved for this microphone will be kept.'
  switch (timing.reason) {
    case 'ok': {
      const ms = timing.offsetMs ?? 0
      if (ms === 0) return 'Notes were detected on time.'
      const side = ms > 0 ? 'late' : 'early'
      return `Notes were detected ${Math.abs(ms)} ms ${side}. The app will allow for this.`
    }
    case 'inconsistent':
      return 'Timing was too uneven to use. Your notes will still be scored, but early and late results will stay off.'
    case 'out-of-range':
      return 'Timing was outside the expected range, so it will not be used. Early and late results will stay off.'
    case 'not-enough-notes':
      return 'Not enough notes were heard to measure timing. Early and late results will stay off.'
  }
}

/** The one line that tells the player what a finished step found. */
function resultLine(step: StepName, results: Results): string {
  switch (step) {
    case 'quiet':
      return results.noise === null ? '' : `Background noise measured at ${results.noise.toFixed(4)}.`
    case 'soft':
      return results.gate ? gateLine(results.gate) : ''
    case 'loud':
      return results.peak === null
        ? ''
        : results.peak >= CLIP_PEAK
          ? 'The microphone is clipping. Move it further from the piano, or play more quietly. The app cannot change the microphone level.'
          : 'Loud notes were recorded without clipping.'
    case 'bass':
      return results.bass === null
        ? ''
        : results.bass
          ? 'C2 was heard.'
          : 'C2 was not heard. Repeat the step, or continue.'
    case 'chord':
      if (results.heard === null) return ''
      if (results.heard.length === CHORD.length) {
        return results.together
          ? 'C4, E4 and G4 were heard together.'
          : 'C4, E4 and G4 were heard, but not together. Repeat the step, or continue.'
      }
      return `Heard: ${results.heard.map((m) => NOTE_NAME[m] ?? '').join(', ') || 'none'}. Repeat the step, or continue.`
    case 'timing':
      return results.timing === null ? '' : timingLine(results.timing)
  }
}

function pct(level: number): number {
  return Math.min(100, Math.round(level * 100))
}

function SettingSlider(props: {
  id: string
  label: string
  help?: string
  min: number
  max: number
  step: number
  value: number
  digits: number
  onChange: (value: number) => void
}) {
  const { id, label, help, min, max, step, value, digits, onChange } = props
  const helpId = `${id}-help`
  return (
    <div className="mic__field">
      <label htmlFor={id}>{label}</label>
      <div className="mic__range">
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-describedby={help ? helpId : undefined}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        {/* A plain span: <output> is a live region, and would announce every change. */}
        <span className="mic__value">{value.toFixed(digits)}</span>
      </div>
      {help && (
        <p id={helpId} className="mic__muted">
          {help}
        </p>
      )}
    </div>
  )
}

export function MicSetupPanel({ engine, clock, getDetector, running, song, songId }: PanelProps) {
  const titleId = useId()
  const [setup, dispatch] = useReducer(setupReducer, IDLE_SETUP)
  const [results, setResults] = useState<Results>(EMPTY_RESULTS)
  const [level, setLevel] = useState(0)
  const [flash, setFlash] = useState(0)
  const [view, setView] = useState<DetectorSettings>({ ...DEFAULT_DETECTOR_SETTINGS })
  const [offsetView, setOffsetView] = useState<number | null>(null)
  const [inputName, setInputName] = useState('')
  const [warning, setWarning] = useState('')
  const [forgetAsk, setForgetAsk] = useState(false)
  const headingRef = useRef<HTMLHeadingElement | null>(null)

  const detectorRef = useRef<NoteDetector | null>(null)
  const inputKeyRef = useRef<string | null>(null)
  /** off: setup holds no microphone. starting/on: setup started it, and Play has not taken it. */
  const micRef = useRef<'off' | 'starting' | 'on'>('off')
  /** Bumped by every action that ends or replaces the current one. A late promise checks it. */
  const genRef = useRef(0)
  const runRef = useRef<StepRun | null>(null)
  const quietRef = useRef<number[]>([])
  const resultsRef = useRef<Results>(EMPTY_RESULTS)
  const snapshotRef = useRef<Snapshot | null>(null)
  const interruptRef = useRef<string | null>(null)
  /** The input announcement subscription. Held from the first detector that loads. */
  const offStartedRef = useRef<(() => void) | null>(null)
  /** Detection changes made before any input was known, to save for the first input. */
  const pendingRef = useRef<Partial<DetectorSettings>>({})
  const meterAtRef = useRef(0)
  const stateRef = useRef<SetupState>(setup)
  const silenceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashRef = useRef<ReturnType<typeof setTimeout>[]>([])
  const handlersRef = useRef<Handlers | null>(null)
  /** Profiles that could not be saved. They are used until the page closes. */
  const sessionRef = useRef(new Map<string, InputProfile>())
  /** The callbacks setup listens to, once it has started the microphone. */
  const listenOffsRef = useRef<Array<() => void> | null>(null)

  const active = setup.step !== 'idle'
  stateRef.current = setup

  function record(patch: Partial<Results>): void {
    resultsRef.current = { ...resultsRef.current, ...patch }
    setResults(resultsRef.current)
  }

  function clearResults(): void {
    quietRef.current = []
    resultsRef.current = EMPTY_RESULTS
    setResults(EMPTY_RESULTS)
  }

  function syncView(): void {
    const detector = detectorRef.current
    if (detector) setView(detector.getSettings())
    setOffsetView(engine.getInputOffset())
  }

  function stopRun(): void {
    runRef.current = null
    if (silenceRef.current !== null) clearTimeout(silenceRef.current)
    silenceRef.current = null
    for (const t of flashRef.current) clearTimeout(t)
    flashRef.current = []
    setFlash(0)
  }

  /** Ends the step that owns `run`. Returns false if that step is no longer current. */
  function endStep(run: StepRun): boolean {
    if (runRef.current !== run) return false
    stopRun()
    return true
  }

  function armSilence(gen: number): void {
    if (silenceRef.current !== null) clearTimeout(silenceRef.current)
    silenceRef.current = setTimeout(() => {
      if (genRef.current !== gen || !runRef.current) return
      silenceRef.current = null
      stopOwnMic()
      genRef.current++
      stopRun()
      dispatch({ type: 'fail', message: NO_SOUND })
    }, SILENCE_MS)
  }

  /** Turns off the microphone that setup started. Play's microphone is never touched. */
  function stopOwnMic(): void {
    if (micRef.current === 'off') return
    micRef.current = 'off'
    detectorRef.current?.stop()
    // A stopped detector sends no more callbacks, so a key that was lit stays lit unless cleared here.
    engine.setDetected(new Set())
  }

  function restoreDetection(): void {
    const snapshot = snapshotRef.current
    const detector = detectorRef.current
    if (!snapshot || !detector) return
    detector.setSettings(snapshot.settings)
    engine.setInputOffset(snapshot.offsetMs)
    setView(detector.getSettings())
    setOffsetView(snapshot.offsetMs)
  }

  function takeOver(): void {
    // Play owns the microphone and the settings it loaded. Setup only forgets its state.
    genRef.current++
    stopRun()
    micRef.current = 'off'
    snapshotRef.current = null
    dispatch({ type: 'close' })
  }

  function cancelSetup(): void {
    genRef.current++
    stopRun()
    stopOwnMic()
    restoreDetection()
    snapshotRef.current = null
    dispatch({ type: 'close' })
  }

  /** Saves a profile. If storage refuses it, the profile is kept for this session and the player is told. */
  function store(key: string, settings: DetectorSettings, offsetMs: number | null): boolean {
    const profile: InputProfile = { settings: { ...settings }, offsetMs, savedAt: new Date().toISOString() }
    const saved = saveInputProfile(key, profile)
    if (saved) sessionRef.current.delete(key)
    else sessionRef.current.set(key, profile)
    setWarning(saved ? '' : LOST_ON_CLOSE)
    return saved
  }

  function saveSetup(): void {
    const detector = detectorRef.current
    const key = inputKeyRef.current
    const timing = resultsRef.current.timing
    const offsetMs =
      timing === null || timing === 'skipped' ? (snapshotRef.current?.offsetMs ?? null) : timing.offsetMs
    const settings = detector?.getSettings() ?? DEFAULT_DETECTOR_SETTINGS
    genRef.current++
    stopRun()
    stopOwnMic()
    engine.setInputOffset(offsetMs)
    setOffsetView(offsetMs)
    snapshotRef.current = null
    if (key === null) setWarning(LOST_ON_CLOSE)
    else store(key, settings, offsetMs)
    dispatch({ type: 'close' })
  }

  /** Uses a loaded detector. Subscribes to its input announcement once, whichever load succeeds. */
  function attach(detector: NoteDetector): void {
    detectorRef.current = detector
    if (offStartedRef.current !== null) return
    offStartedRef.current = detector.onStarted((label) => handlersRef.current?.onStarted(detector, label))
  }

  /**
   * Subscribes to the level, note and progress callbacks the first time setup starts the
   * microphone. Until then the panel listens to nothing but the input announcement.
   */
  function listen(detector: NoteDetector): void {
    if (listenOffsRef.current !== null) return
    const h = () => handlersRef.current
    listenOffsRef.current = [
      detector.onLevel((rms, peak, time) => h()?.onLevel(rms, peak, time)),
      detector.onEvent((event) => h()?.onEvent(event)),
      detector.onProgress((progress) => h()?.onProgress(progress)),
      detector.onInterrupted((reason) => h()?.onInterrupted(reason)),
    ]
  }

  /** Takes a snapshot once, before setup changes anything. */
  function snapshot(detector: NoteDetector): void {
    snapshotRef.current ??= { settings: detector.getSettings(), offsetMs: engine.getInputOffset() }
  }

  function scheduleClicks(now: number): number[] {
    const times: number[] = []
    for (let k = 0; k < CLICKS; k++) {
      const at = now + CLICK_LEAD_S + k
      times.push(at)
      clock.click(at, k === 0 || k === 4)
      flashRef.current.push(setTimeout(() => setFlash(k + 1), Math.max(0, (at - now) * 1000)))
    }
    return times
  }

  function beginStep(name: StepName, gen: number): void {
    if (genRef.current !== gen) return
    const now = clock.now()
    const run: StepRun = { name, startAudio: now, rms: [], peak: 0, notes: [], clicks: [] }
    if (name === 'timing') run.clicks = scheduleClicks(now)
    runRef.current = run
    armSilence(gen)
    dispatch({ type: 'micOn' })
  }

  async function startMic(target: StepName, gen: number): Promise<void> {
    try {
      const detector = await getDetector()
      if (genRef.current !== gen) return
      attach(detector)
      listen(detector)
      snapshot(detector)
      micRef.current = 'starting'
      interruptRef.current = null
      await detector.start(clock.context())
      // A cancel that came during the start has already stopped the microphone.
      if (genRef.current !== gen) return
      micRef.current = 'on'
      beginStep(target, gen)
    } catch (err) {
      if (genRef.current !== gen) return
      if (isAbort(err) && interruptRef.current === null) {
        // Play took over the start, so setup gives the microphone up.
        takeOver()
        return
      }
      micRef.current = 'off'
      dispatch({ type: 'fail', message: interruptRef.current ?? micMessage(err) })
    }
  }

  function startStep(): void {
    if (setup.step === 'idle' || setup.step === 'starting' || setup.step === 'review' || setup.step === 'error') return
    if (setup.phase !== 'ready') return
    const target = setup.step
    // resume() comes before any await, so the tap still counts in Safari.
    clock.resume().catch(() => {})
    const gen = ++genRef.current
    dispatch({ type: 'startStep' })
    if (micRef.current === 'on') beginStep(target, gen)
    else void startMic(target, gen)
  }

  function resetStep(step: StepName): void {
    switch (step) {
      case 'quiet':
        quietRef.current = []
        record({ noise: null })
        break
      case 'soft': {
        const detector = detectorRef.current
        const previous = snapshotRef.current
        if (resultsRef.current.gate?.ok && detector && previous) {
          detector.setSettings({ gate: previous.settings.gate })
          setView(detector.getSettings())
        }
        record({ gate: null })
        break
      }
      case 'loud':
        record({ peak: null })
        break
      case 'bass':
        record({ bass: null })
        break
      case 'chord':
        record({ heard: null, together: false })
        break
      case 'timing':
        record({ timing: null })
        break
    }
  }

  function repeatStep(): void {
    if (setup.step === 'idle' || setup.step === 'starting' || setup.step === 'review' || setup.step === 'error') return
    stopRun()
    resetStep(setup.step)
    dispatch({ type: 'repeat' })
  }

  function skipStep(): void {
    if (setup.step === 'timing') record({ timing: 'skipped' })
    stopRun()
    dispatch({ type: 'skip' })
  }

  function openSetup(): void {
    if (running) return
    const gen = ++genRef.current
    stopRun()
    clearResults()
    dispatch({ type: 'open' })
    void (async () => {
      try {
        const detector = await getDetector()
        if (genRef.current !== gen) return
        attach(detector)
        snapshot(detector)
        syncView()
      } catch (err) {
        if (genRef.current !== gen || isAbort(err)) return
        dispatch({ type: 'fail', message: 'Note detection could not load. Reload the page to try again.' })
      }
    })()
  }

  function tryAgain(): void {
    genRef.current++
    stopRun()
    restoreDetection()
    clearResults()
    dispatch({ type: 'open' })
  }

  // The step's own checks. Each one ends only the run that started it.

  function finishQuiet(run: StepRun): void {
    if (!endStep(run)) return
    quietRef.current = run.rms
    record({ noise: percentile(run.rms, 0.95) })
    dispatch({ type: 'stepEnded' })
  }

  function finishSoft(run: StepRun): void {
    if (!endStep(run)) return
    const advice = recommendGate(quietRef.current, run.rms)
    // Applied for the rest of setup. A failed check keeps the old gate.
    if (advice.ok) {
      detectorRef.current?.setSettings({ gate: advice.gate })
      syncView()
    }
    record({ gate: advice })
    dispatch({ type: 'stepEnded' })
  }

  function finishLoud(run: StepRun): void {
    if (!endStep(run)) return
    record({ peak: run.peak })
    dispatch({ type: 'stepEnded' })
  }

  function finishBass(run: StepRun, found: boolean): void {
    if (!endStep(run)) return
    record({ bass: found })
    dispatch({ type: 'stepEnded' })
  }

  function finishChord(run: StepRun): void {
    if (!endStep(run)) return
    const chord = chordNotes(run.notes, CHORD, CHORD_WINDOW_S)
    record({ heard: chord.heard, together: chord.complete })
    dispatch({ type: 'stepEnded' })
  }

  function finishTiming(run: StepRun, timedOut: boolean): void {
    if (!endStep(run)) return
    const last = run.clicks[CLICKS - 1] ?? run.startAudio
    const events = run.notes
      .filter((n) => n.midi === TIMING_NOTE && n.time <= last + TIMING_TAIL_S + EPS)
      .map((n) => n.time)
    record({
      timing: timedOut
        ? { offsetMs: null, matches: 0, spreadMs: null, reason: 'not-enough-notes' }
        : estimateOffset(run.clicks, events),
    })
    dispatch({ type: 'stepEnded' })
  }

  handlersRef.current = {
    onStarted(detector, label) {
      // A change still waiting for its save belongs to the input that was active, so save it first.
      flushSave()
      const key = `${label} @ ${detector.getDiagnostics().ctxSampleRate} Hz`
      inputKeyRef.current = key
      setInputName(key)
      const saved = sessionRef.current.get(key) ?? loadInputProfile(key)
      // Changes made before any input was known apply over this input's saved settings.
      const pending = pendingRef.current
      pendingRef.current = {}
      // An input with no profile uses the defaults and no timing.
      detector.setSettings({ ...(saved?.settings ?? DEFAULT_DETECTOR_SETTINGS), ...pending })
      engine.setInputOffset(saved?.offsetMs ?? null)
      if (Object.keys(pending).length > 0) store(key, detector.getSettings(), engine.getInputOffset())
      // Setup's own start: the profile just loaded is what Cancel and Skip return to.
      if (micRef.current === 'starting') {
        snapshotRef.current = { settings: detector.getSettings(), offsetMs: engine.getInputOffset() }
      } else if (stateRef.current.step !== 'idle') {
        // Setup is open and this is not its own start, so Play is starting.
        takeOver()
      }
      syncView()
    },
    onLevel(rms, peak, time) {
      const run = runRef.current
      if (!run) return
      armSilence(genRef.current)
      if (time < run.startAudio - EPS) return
      run.rms.push(rms)
      run.peak = Math.max(run.peak, peak)
      const now = Date.now()
      if (now - meterAtRef.current >= METER_MS) {
        meterAtRef.current = now
        setLevel(rms)
      }
      const elapsed = time - run.startAudio
      switch (run.name) {
        case 'quiet':
          if (elapsed >= QUIET_S - EPS) finishQuiet(run)
          break
        case 'soft':
          if (elapsed >= SOFT_S - EPS) finishSoft(run)
          break
        case 'loud':
          if (elapsed >= LOUD_S - EPS) finishLoud(run)
          break
        case 'bass':
          if (elapsed >= BASS_WAIT_S - EPS) finishBass(run, false)
          break
        case 'chord':
          if (elapsed >= CHORD_WAIT_S - EPS) finishChord(run)
          break
        case 'timing':
          if (time >= (run.clicks[CLICKS - 1] ?? 0) + TIMING_WAIT_S) finishTiming(run, true)
          break
      }
    },
    onEvent(event) {
      const run = runRef.current
      if (!run || event.provisional || event.source !== 'mic') return
      if (event.time < run.startAudio - EPS) return
      run.notes.push({ midi: event.midi, time: event.time })
      if (run.name === 'bass' && event.midi === BASS_NOTE) finishBass(run, true)
      else if (run.name === 'chord' && chordNotes(run.notes, CHORD, CHORD_WINDOW_S).complete) {
        finishChord(run)
      }
    },
    onProgress(progress) {
      const run = runRef.current
      if (!run || run.name !== 'timing') return
      // Detection can be late, so timing waits until it has covered the 1.5 s window.
      const end = (run.clicks[CLICKS - 1] ?? 0) + TIMING_TAIL_S
      if (progress.finalizedUntil >= end - EPS) finishTiming(run, false)
    },
    onInterrupted(reason) {
      if (micRef.current === 'starting') interruptRef.current = reason
      if (micRef.current !== 'on') return
      micRef.current = 'off'
      genRef.current++
      stopRun()
      restoreDetection()
      snapshotRef.current = null
      dispatch({ type: 'fail', message: reason })
    },
    cancelIfActive() {
      if (stateRef.current.step !== 'idle') cancelSetup()
    },
    takeOverIfActive() {
      if (stateRef.current.step !== 'idle') takeOver()
    },
    unmount() {
      flushSave()
      genRef.current++
      stopRun()
      stopOwnMic()
      for (const off of listenOffsRef.current ?? []) off()
      listenOffsRef.current = null
    },
  }

  useEffect(() => {
    let alive = true
    void getDetector().then(
      (detector) => {
        // Unmounted while the detector was loading: subscribe to nothing.
        if (!alive) return
        // Only the input announcement is needed before setup: it applies the saved profile.
        // A new detector has the default settings, so the view already shows them.
        attach(detector)
      },
      // The error is shown only when the player opens setup.
      () => {}
    )
    const hide = () => {
      if (document.visibilityState === 'hidden') handlersRef.current?.cancelIfActive()
    }
    document.addEventListener('visibilitychange', hide)
    return () => {
      alive = false
      offStartedRef.current?.()
      offStartedRef.current = null
      document.removeEventListener('visibilitychange', hide)
      handlersRef.current?.unmount()
    }
  }, [getDetector])

  // Play is running, so setup closes without stopping the microphone Play uses.
  useEffect(() => {
    if (running) handlersRef.current?.takeOverIfActive()
  }, [running])

  // A song change or a Listen start ends setup, as Cancel does. Built-in songs share a null
  // songId, so the song itself is watched too.
  useEffect(() => {
    handlersRef.current?.cancelIfActive()
  }, [song, songId])
  useEffect(
    () =>
      engine.subscribe((status) => {
        if (status.demoPlaying) handlersRef.current?.cancelIfActive()
      }),
    [engine]
  )

  // Move focus to each new step, so a screen reader reads its heading.
  useEffect(() => {
    if (setup.step !== 'idle') headingRef.current?.focus()
  }, [setup.step])

  /** Saves a change that is still waiting for its delay, now. */
  function flushSave(): void {
    if (saveRef.current === null) return
    clearTimeout(saveRef.current)
    saveRef.current = null
    persist()
  }

  function persist(): void {
    const key = inputKeyRef.current
    const detector = detectorRef.current
    if (!key || !detector) return
    store(key, detector.getSettings(), engine.getInputOffset())
  }

  function changeSetting(patch: Partial<DetectorSettings>): void {
    const detector = detectorRef.current
    if (!detector) return
    detector.setSettings(patch)
    setView(detector.getSettings())
    if (active) return
    if (!inputKeyRef.current) {
      pendingRef.current = { ...pendingRef.current, ...patch }
      return
    }
    if (saveRef.current !== null) clearTimeout(saveRef.current)
    saveRef.current = setTimeout(() => {
      saveRef.current = null
      persist()
    }, SAVE_DELAY_MS)
  }

  function forget(): void {
    const key = inputKeyRef.current
    if (!key) return
    setForgetAsk(false)
    // A save still waiting must not recreate the profile being forgotten.
    if (saveRef.current !== null) {
      clearTimeout(saveRef.current)
      saveRef.current = null
    }
    if (!removeInputProfile(key)) {
      setWarning('The saved settings could not be removed.')
      return
    }
    sessionRef.current.delete(key)
    setWarning('')
    detectorRef.current?.setSettings({ ...DEFAULT_DETECTOR_SETTINGS })
    engine.setInputOffset(null)
    syncView()
  }

  let step: ReactNode = null
  if (setup.step === 'starting') {
    step = (
      <>
        <h3 ref={headingRef} tabIndex={-1} className="mic__heading">
          Starting the microphone
        </h3>
        <p role="status" className="mic__status">
          Allow the microphone if your browser asks.
        </p>
      </>
    )
  } else if (setup.step === 'error') {
    step = (
      <>
        <h3 ref={headingRef} tabIndex={-1} className="mic__heading">
          Microphone setup stopped
        </h3>
        <p role="alert" className="mic__alert">
          {setup.message}
        </p>
      </>
    )
  } else if (setup.step === 'review') {
    step = (
      <>
        <h3 ref={headingRef} tabIndex={-1} className="mic__heading">
          Review
        </h3>
        <p role="status" className="mic__status">
          {results.gate ? gateLine(results.gate) : 'The silence gate was not tested.'}
        </p>
        <p role="status" className="mic__status">
          {timingLine(results.timing)}
        </p>
      </>
    )
  } else if ('phase' in setup) {
    const name = setup.step
    const listening = setup.phase === 'listening'
    const line = resultLine(name, results)
    const status =
      setup.phase === 'ready'
        ? `${STEP_TITLE[name]} is ready. Press Start step when you are set.`
        : setup.phase === 'listening'
          ? `${STEP_TITLE[name]} is listening.`
          : line
    step = (
      <>
        <h3 ref={headingRef} tabIndex={-1} className="mic__heading">
          {STEP_TITLE[name]}
        </h3>
        <p className="mic__instruction">{STEP_INSTRUCTION[name]}</p>
        {listening && (
          <div className="mic__meter">
            <div className="mic__bar" aria-hidden="true">
              <span style={{ width: `${pct(level)}%` }} />
            </div>
            <p className="mic__muted">Input level: {pct(level)}%</p>
          </div>
        )}
        {name === 'timing' && (
          <p className="mic__flash" aria-hidden="true">
            {flash > 0 ? flash : ''}
          </p>
        )}
        <p role="status" className="mic__status">
          {status}
        </p>
      </>
    )
  }

  const stepButtons = (() => {
    if (!active) return null
    if (setup.step === 'starting') return null
    if (setup.step === 'error') {
      return (
        <button type="button" className="mic__button" onClick={tryAgain}>
          Try again
        </button>
      )
    }
    if (setup.step === 'review') {
      return (
        <>
          <button type="button" className="mic__button mic__button--primary" onClick={saveSetup}>
            Save setup
          </button>
          <button type="button" className="mic__button" onClick={tryAgain}>
            Try again
          </button>
        </>
      )
    }
    if ('phase' in setup) {
      const name = setup.step
      const skip = setup.phase !== 'ended' && setup.step !== 'quiet' && setup.step !== 'soft'
      return (
        <>
          {setup.phase === 'ready' && (
            <button type="button" className="mic__button mic__button--primary" onClick={startStep}>
              Start step
            </button>
          )}
          {setup.phase === 'ended' && (
            <button
              type="button"
              className="mic__button mic__button--primary"
              onClick={() => dispatch({ type: 'next' })}
            >
              Continue
            </button>
          )}
          {/* Timing's clicks cannot be cancelled, so a repeat would overlap them. */}
          {setup.phase !== 'ready' && !(name === 'timing' && setup.phase === 'listening') && (
            <button type="button" className="mic__button" onClick={repeatStep}>
              Repeat step
            </button>
          )}
          {skip && (
            <button type="button" className="mic__button" onClick={skipStep}>
              Skip
            </button>
          )}
        </>
      )
    }
    return null
  })()

  return (
    <section className="mic" aria-labelledby={titleId}>
      <h2 id={titleId} className="mic__title">
        Microphone
      </h2>
      <p className="mic__muted">
        {inputName ? `Settings for ${inputName}.` : 'Settings are saved for each microphone once it is in use.'}{' '}
        Timing: {offsetView === null ? 'not set' : `${offsetView} ms`}.
      </p>

      {!active && (
        <>
          <button type="button" className="mic__button" onClick={openSetup} disabled={running}>
            Set up microphone
          </button>
          {running && <p className="mic__muted">Stop playing before setting up the microphone.</p>}
        </>
      )}

      {active && (
        <section className="mic__steps" aria-label="Microphone setup steps">
          {step}
          <div className="mic__actions">
            {stepButtons}
            <button type="button" className="mic__button" onClick={cancelSetup}>
              Cancel setup
            </button>
          </div>
        </section>
      )}

      {warning && (
        <p role="status" className="mic__warn">
          {warning}
        </p>
      )}

      <details className="mic__details">
        <summary>Advanced detection settings</summary>
        <SettingSlider
          id="mic-onset"
          label="Note sensitivity"
          help="Lower finds more notes, but may add false ones."
          min={0.2}
          max={0.8}
          step={0.05}
          value={view.onsetThreshold}
          digits={2}
          onChange={(v) => changeSetting({ onsetThreshold: v })}
        />
        <SettingSlider
          id="mic-frame"
          label="Key-light sensitivity"
          help="Lower finds more notes, but may add false ones."
          min={0.1}
          max={0.8}
          step={0.05}
          value={view.frameThreshold}
          digits={2}
          onChange={(v) => changeSetting({ frameThreshold: v })}
        />
        <SettingSlider
          id="mic-gate"
          label="Silence gate"
          min={0.0005}
          max={0.02}
          step={0.0005}
          value={view.gate}
          digits={4}
          onChange={(v) => changeSetting({ gate: v })}
        />
        <div className="mic__field">
          <label htmlFor="mic-speed">Detection speed</label>
          <select
            id="mic-speed"
            value={view.speed}
            aria-describedby="mic-speed-help"
            onChange={(e) => changeSetting({ speed: e.target.value as DetectorSpeed })}
          >
            <option value="fast">Fast</option>
            <option value="balanced">Balanced</option>
            <option value="accurate">Accurate</option>
          </select>
          <p id="mic-speed-help" className="mic__muted">
            Accurate waits slightly longer before checking new notes.
          </p>
        </div>
        <div className="mic__actions">
          <button
            type="button"
            className="mic__button"
            onClick={() => changeSetting({ ...DEFAULT_DETECTOR_SETTINGS })}
          >
            Restore defaults
          </button>
          {forgetAsk ? (
            <>
              <p className="mic__muted">Forget the saved settings and timing for this microphone?</p>
              <button type="button" className="mic__button mic__button--danger" onClick={forget}>
                Yes, forget it
              </button>
              <button type="button" className="mic__button" onClick={() => setForgetAsk(false)}>
                Keep it
              </button>
            </>
          ) : (
            <button
              type="button"
              className="mic__button"
              onClick={() => setForgetAsk(true)}
              disabled={!inputName || active}
            >
              Forget this microphone
            </button>
          )}
        </div>
      </details>
    </section>
  )
}
