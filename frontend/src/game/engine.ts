import type { DetectionProgress, NoteOnEvent } from '../audio/events'
import { EMPTY_DIAGNOSTICS, type Diagnostics } from '../audio/detector'
import { KeyboardRenderer } from '../render/keyboard'
import { StaffRenderer } from '../render/staff'
import { FallingRenderer } from '../render/falling'
import {
  FALLING_HEIGHT,
  FULL_RANGE,
  noteName,
  songKeyRange,
  type KeyRange,
} from '../render/layout'
import type { AudioClock } from '../playback/clock'
import { midiToFrequency } from '../playback/clock'
import type { ScoreNoteState, ScoreView } from '../render/score-view'
import type { Hand, Song } from '../songs/types'
import { songEndBeat } from '../songs/model'
import { SongClock } from './clock'
import {
  HIT_WINDOW_S,
  type Judge,
  type JudgedNote,
  type NoteState,
  type VerdictEntry,
} from './judge'
import { inLoop, isValidLoop, lapQuality, SpeedRamp, type LoopRamp, type LoopRange } from './loop'
import type { Mode } from './modes'
import { isSelected, type OtherNotes, type PracticeSelection } from './practice'
import { NoteScheduler, type PlayableNote } from './scheduler'
import { countInLength, MetronomeScheduler, type MetronomeMode } from './metronome'
import { TimedJudge } from './timed-judge'
import {
  CHORD_ROLL_S,
  type CompletedGroup,
  GROUP_EPSILON_BEATS,
  REPEAT_GUARD_S,
  WaitJudge,
} from './wait-judge'

export type { OtherNotes, PracticeSelection } from './practice'
export type { LoopRamp, LoopRange } from './loop'

export interface GameNote {
  id: string
  m: number
  s: number // startBeat
  d: number // beats
  state: NoteState
  provisional: boolean
  scored: boolean
  hand: Hand | null
  partIndex: number
  symbolIds: readonly string[]
}

export interface RunLog {
  readonly mode: Mode
  readonly entries: readonly VerdictEntry[] // all laps
  readonly totalNotes: number // scored notes in every lap that ended or was started
  readonly laps: number
  readonly timingReliable: boolean // Timed mode and setInputOffset() was given a number
  readonly completed: boolean // false after Stop or an interruption
}

export interface EngineStatus {
  demoPlaying: boolean
  paused: boolean
  playRunning: boolean
  scoreText: string
  diagnostics: Diagnostics
  /** The newest lap, 0-based. */
  lap: number
  /** Practice speed, as a percentage of the song's tempo. */
  speed: number
}

export interface EngineOptions {
  clock: AudioClock
  requestFrame?: (cb: FrameRequestCallback) => number
  cancelFrame?: (handle: number) => void
}

/**
 * One pass through the song or through the loop. Each lap has its own notes,
 * judge and timeline, so a late event is judged in the lap where it was played.
 */
interface Lap {
  index: number
  mode: Mode
  notes: GameNote[]
  /** Notes this lap does not judge: they sound as accompaniment in Timed mode. */
  others: PlayableNote[]
  judge: Judge
  /** Timed laps: the lap's own timeline. */
  clock: SongClock
  /** The count-in, in beats; fixed for the lap. */
  countInBeats: number
  firstBeat: number
  startBeat: number
  endBeat: number
  /** Events at or after this corrected audio time belong to this lap. */
  openTime: number
  /** How long before openTime a strike still counts (Wait mode's first lap only). */
  earlyS: number
  /** Timed laps: the audio time endBeat is reached. */
  endTime: number | null
  /** Timed laps: the start beat of the last scored note. */
  lastBeat: number
  /** Timed laps: when the previous lap's last scored note is expected, for the count-in window. */
  prevLastTime: number | null
  heard: boolean
  totalNotes: number
  entries: VerdictEntry[]
  /** The lap's notes by id, and their start beats (both in note order). */
  byId: Map<string, GameNote>
  starts: number[]
  /** Notes in state hit, and extra strikes, so the score text needs no scan. */
  hits: number
  extras: number
}

/** The score states of one MusicXML symbol: the practice notes that share it, in start order. */
interface SymbolSlot {
  readonly notes: GameNote[]
  readonly starts: number[]
  shown: ScoreNoteState
}

/** Diagnostics are status text: a few updates a second is plenty. */
const DIAGNOSTIC_EMIT_INTERVAL_MS = 250
/** How long a provisional (unconfirmed) note stays highlighted. */
const PROVISIONAL_SECONDS = 1.5
const PROVISIONAL_WINDOW_S = HIT_WINDOW_S
/** Wait mode accepts strikes this much before its start, after input correction. */
const WAIT_EARLY_S = 0.15
/** Wait mode eases the display toward the next note. Animation only; judging never reads it. */
const DISPLAY_SMOOTHING_S = 0.08
const MAX_DISPLAY_STEP_S = 0.1
/** A count-in shorter than this keeps the neighbouring laps' windows apart. */
const MIN_COUNT_IN_S = 0.6
/** Timed laps still missing after this many are created in one frame: the run stops instead. */
const MAX_LAPS_PER_FRAME = 20
const MIN_PERCENT = 25
const MAX_PERCENT = 100
const BEAT_TOL = 1e-6
/** A tiny step past a beat, so a pulse or note at that beat is not sent twice. */
const PAST_BEAT = 1e-5

export function buildGameNotes(
  song: Song,
  selection: PracticeSelection = { kind: 'all' }
): GameNote[] {
  const notes: GameNote[] = []
  song.parts.forEach((part, partIndex) => {
    for (const n of part.notes) {
      const hand = n.hand
      notes.push({
        id: n.id,
        m: n.midi,
        s: n.startBeat,
        d: n.beats,
        state: 0,
        provisional: false,
        scored: isSelected({ hand, partIndex }, selection),
        hand,
        partIndex,
        symbolIds: n.symbolIds,
      })
    }
  })
  return notes.sort((a, b) => a.s - b.s || a.m - b.m || cmpId(a.id, b.id))
}

/**
 * Owns all per-frame state for the orpheus view: the single
 * requestAnimationFrame loop, note timing and judging, the "Listen" audio
 * scheduler, and the three renderers. React only reads discrete status
 * snapshots sent to `subscribe`.
 */
export class GameEngine {
  private readonly clock: AudioClock
  private readonly requestFrame: (cb: FrameRequestCallback) => number
  private readonly cancelFrame: (handle: number) => void

  private readonly keyboard = new KeyboardRenderer()
  private readonly staff = new StaffRenderer()
  private readonly falling = new FallingRenderer()
  /** Listen's own timeline. Play uses each lap's clock. */
  private readonly songClock = new SongClock()
  /** Plays Listen's notes, and the accompaniment's. */
  private readonly listenScheduler = new NoteScheduler((midi, time, duration) =>
    this.playNote(midi, time, duration)
  )
  private readonly metronome = new MetronomeScheduler((time, accent) =>
    this.click(time, accent)
  )
  private metronomeMode: MetronomeMode = 'visual'
  private lamp: HTMLElement | null = null
  private lampOn = false
  private lampAccent = false

  private readonly statusSubs = new Set<(status: EngineStatus) => void>()
  private readonly expectedSubs = new Set<(midis: readonly number[]) => void>()
  private readonly runEndSubs = new Set<(log: RunLog) => void>()
  private readonly provisionalUntil = new Map<string, number>()

  /** The newest lap's notes, or the last ones used by Listen. */
  private notes: GameNote[] = []
  /** The notes drawn: all of them, or only the scored ones when other notes are hidden. */
  private shown: GameNote[] = []
  private practice: PracticeSelection = { kind: 'all' }
  private otherNotes: OtherNotes = 'show'
  private readonly accompaniment = new NoteScheduler((midi, time, duration) =>
    this.playNote(midi, time, duration)
  )
  private accompanying = false
  private song: Song | null = null
  /** Current tempo, and the song's own tempo it is a percentage of. */
  private bpm = 120
  private originalBpm = 120
  private percent = 100
  private loop: LoopRange | null = null
  private rampSettings: LoopRamp | null = null
  private ramp: SpeedRamp | null = null
  private mode: Mode = 'timed'
  private inputOffsetMs: number | null = null
  private inputActive = false

  private t = 0
  /** Unfinished laps, oldest first. The last one is shown and makes sound. */
  private laps: Lap[] = []
  private lastProgress: number | null = null
  private lastLog: RunLog | null = null
  private expected: readonly number[] = []
  private detected = new Set<number>()

  // The run's log, shared by all of its laps.
  private runMode: Mode = 'timed'
  private runTimingReliable = false
  private runEntries: VerdictEntry[] = []
  private runTotal = 0
  private runLapCount = 0

  private demoPlaying = false
  /** Audio time the run or Listen was paused at, or null. */
  private pausedAt: number | null = null
  /** Strikes played before this were made during a pause. */
  private resumedAt = -Infinity
  private demoNotes: PlayableNote[] = []
  private demoStart = 0
  private demoEnd = 0
  private demoCountIn = 0

  private diagnostics: Diagnostics = EMPTY_DIAGNOSTICS
  private lastScoreText = ''
  private lastDiagnosticEmit = 0
  private lastFrameMs = Number.NaN
  private rafHandle = 0
  private mounted = false
  /** What mount() was given, so the keys can be drawn again for a new range. Null when unmounted. */
  private surfaces: {
    keyboardEl: HTMLElement
    fallingCanvas: HTMLCanvasElement
    staffCanvas: HTMLCanvasElement
    viewportWidth: number
    fallingHeight: number
  } | null = null
  private fullKeyboard = false
  /** The range of the song's own notes, and the range the keys were last drawn with. */
  private songRange: KeyRange = FULL_RANGE
  private mountedRange: KeyRange | null = null

  /** The score, when one is loaded. Without it the canvas staff is drawn. */
  private view: ScoreView | null = null
  /** Symbol id -> its practice notes. Only built while a score view is set. */
  private symbols = new Map<string, SymbolSlot>()
  /** Start beats of `notes`, in order, and how many of them the score has reached. */
  private noteStarts: number[] = []
  private scoreCursor = 0
  /** The beat the score's states were last worked out for. */
  private scoreBeat = -Infinity
  /** The end beat of the last note in `notes`: Listen is done after it. */
  private scoreEnd = 0
  /** Listen: notes that have started and may still be sounding. */
  private demoSounding: GameNote[] = []
  /** The last set of keys sent to the keyboard, and a scratch set to build the next one in. */
  private lit = new Set<number>()
  private readonly litScratch = new Set<number>()

  constructor(options: EngineOptions) {
    this.clock = options.clock
    this.requestFrame =
      options.requestFrame ?? ((cb) => requestAnimationFrame(cb))
    this.cancelFrame =
      options.cancelFrame ?? ((h) => cancelAnimationFrame(h))
    this.keyboard.onPress = (midi) =>
      this.handleEvent({
        midi,
        time: this.clock.now(),
        confidence: 1,
        source: 'keyboard',
        provisional: false,
      })
  }

  /** Subscribes to status snapshots. Returns the function that removes the subscriber. */
  subscribe(cb: (status: EngineStatus) => void): () => void {
    this.statusSubs.add(cb)
    return () => {
      this.statusSubs.delete(cb)
    }
  }

  /** Sends the current list at once, then only when it changes. */
  onExpected(cb: (midis: readonly number[]) => void): () => void {
    this.expectedSubs.add(cb)
    try {
      cb(this.expected)
    } catch (err) {
      console.error(err)
    }
    return () => {
      this.expectedSubs.delete(cb)
    }
  }

  onRunEnd(cb: (log: RunLog) => void): () => void {
    this.runEndSubs.add(cb)
    return () => {
      this.runEndSubs.delete(cb)
    }
  }

  setSong(song: Song): void {
    this.endRun(false)
    this.stopDemo()
    this.song = song
    this.originalBpm = song.bpm
    this.percent = 100
    this.bpm = song.bpm
    this.songRange = songKeyRange(song.parts.flatMap((p) => p.notes.map((n) => ({ m: n.midi }))))
    this.staff.setMeasures(song.measures)
    this.practice = { kind: 'all' }
    this.otherNotes = 'show'
    this.loop = null
    this.rampSettings = null
    this.ramp = null
    this.notes = buildGameNotes(song)
    this.refreshShown()
    this.lastLog = null
    this.resetNotes()
    this.rebuildScore()
    // A new song can change the keys shown, so the keyboard is drawn again only when its range changed.
    if (this.surfaces && !sameKeyRange(this.keyRange(), this.mountedRange)) this.layoutSurfaces()
  }

  /** Attaches the score (or detaches it with null). The app loads the view; the engine only draws states on it. */
  setScoreView(view: ScoreView | null): void {
    this.view = view
    this.rebuildScore()
  }

  /**
   * Rebuilds the symbol index for the current notes and repaints the score from their states.
   * The cursor starts again, so the next sync passes every note up to the current beat.
   */
  private rebuildScore(): void {
    this.symbols = new Map()
    this.noteStarts = this.notes.map((n) => n.s)
    this.scoreCursor = 0
    this.scoreBeat = -Infinity
    this.scoreEnd = this.notes.reduce((end, n) => Math.max(end, n.s + n.d), 0)
    if (!this.view) return
    for (const n of this.notes) {
      for (const id of n.symbolIds) {
        let slot = this.symbols.get(id)
        if (!slot) {
          slot = { notes: [], starts: [], shown: 'pending' }
          this.symbols.set(id, slot)
        }
        slot.notes.push(n)
        slot.starts.push(n.s)
      }
    }
    this.view.resetStates()
    for (const [id, slot] of this.symbols) this.paintSymbol(id, slot)
  }

  setMode(mode: Mode): void {
    this.mode = mode
    // Accompaniment and the beat light need the steady clock of Timed mode.
    if (mode === 'wait') {
      this.stopAccompaniment()
      this.clearLamp()
    }
  }

  /** Which notes are scored. Ends a Play run and Listen; the same selection does nothing. */
  setPractice(selection: PracticeSelection): void {
    if (samePractice(selection, this.practice)) return
    this.stopPlay()
    this.stopDemo()
    this.practice = selection
    // A new selection starts with every note pending, as a new run does.
    this.provisionalUntil.clear()
    for (const n of this.notes) {
      n.scored = isSelected(n, selection)
      n.state = 0
      n.provisional = false
    }
    this.refreshShown()
    this.rebuildScore()
  }

  /** How unscored notes are shown, and whether they sound. Can change during a run. */
  setOtherNotes(mode: OtherNotes): void {
    if (mode === this.otherNotes) return
    this.otherNotes = mode
    this.refreshShown()
    if (mode === 'play') this.startAccompaniment()
    else this.stopAccompaniment()
  }

  /**
   * Sets the bars that repeat. An invalid range throws before anything changes.
   * Setting the loop that is already set does nothing. A run and Listen end first.
   */
  setLoop(range: LoopRange | null, ramp: LoopRamp | null = null): void {
    if (range !== null && (!this.song || !isValidLoop(this.song, range))) {
      throw new RangeError('The loop is not valid.')
    }
    const nextRamp = ramp === null ? null : new SpeedRamp(ramp)
    if (sameRange(range, this.loop) && sameRamp(ramp, this.rampSettings)) return
    this.endRun(false)
    this.stopDemo()
    this.loop = range === null ? null : { startBeat: range.startBeat, endBeat: range.endBeat }
    this.rampSettings = ramp === null ? null : { ...ramp }
    this.ramp = nextRamp
  }

  getLoop(): LoopRange | null {
    return this.loop
  }

  /**
   * Practice speed, as a percentage of the song's tempo: rounded and limited to 25-100.
   * Listen keeps its place. Play changes only the newest lap. A change by hand resets the ramp.
   */
  setSpeed(percent: number): void {
    if (!Number.isFinite(percent)) throw new RangeError('speed must be finite')
    this.changeSpeed(Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, Math.round(percent))), true)
  }

  getSpeed(): number {
    return this.percent
  }

  /** Freezes a run or Listen on this instant. */
  pause(): void {
    if (this.pausedAt !== null || (this.laps.length === 0 && !this.demoPlaying)) return
    this.pausedAt = this.clock.now()
    this.releaseSound()
    this.clearLamp()
    this.emit()
  }

  /** Carries on from the paused instant: every time the run still depends on moves later by the pause. */
  resume(): void {
    if (this.pausedAt === null) return
    const now = this.clock.now()
    const held = now - this.pausedAt
    this.pausedAt = null
    this.resumedAt = now
    for (const lap of this.laps) {
      lap.clock.shift(held)
      lap.openTime += held
      if (lap.endTime !== null) lap.endTime += held
      if (lap.prevLastTime !== null) lap.prevLastTime += held
      if (lap.judge instanceof TimedJudge) lap.judge.retime((beat) => lap.clock.timeOf(beat))
    }
    const lap = this.current()
    if (lap?.mode === 'timed') {
      this.metronome.reset(lap.clock.beatAt(now), true)
      if (this.accompanying) this.resetAccompaniment(lap)
    }
    if (this.demoPlaying) {
      this.songClock.shift(held)
      const beat = this.songClock.beatAt(now)
      this.listenScheduler.reset(this.demoNotes, beat)
      this.metronome.reset(beat, true)
    }
    this.publishExpected()
    this.emit()
  }

  /** Off, a beat light, or a beat light with clicks. Clicks start at the next pulse. */
  setMetronome(mode: MetronomeMode): void {
    if (mode === this.metronomeMode) return
    this.metronomeMode = mode
    if (mode === 'off') this.clearLamp()
    const now = this.clock.now()
    const lap = this.current()
    if (lap && lap.mode === 'timed') this.metronome.reset(lap.clock.beatAt(now) + PAST_BEAT, true)
    if (this.demoPlaying) this.metronome.reset(this.songClock.beatAt(now) + PAST_BEAT, true)
  }

  /** The element that shows the beat. Its state is set in place, only when it changes. */
  setBeatLamp(el: HTMLElement | null): void {
    if (el === this.lamp) return
    this.clearLamp()
    this.lamp = el
    this.lampOn = false
    this.lampAccent = false
    el?.setAttribute('data-on', 'false')
    el?.setAttribute('data-accent', 'false')
  }

  /**
   * Changes the speed. A Timed run changes only its newest lap, after any lap
   * that is due is created. Listen keeps its beat and sends each note once.
   * `byUser` resets the speed ramp; a ramp change does not.
   */
  private changeSpeed(next: number, byUser: boolean): void {
    if (next === this.percent) return
    const now = this.pausedAt ?? this.clock.now()
    // A change at or after a lap end first creates the laps that are due.
    this.createDueLaps(now)
    this.percent = next
    this.bpm = (this.originalBpm * next) / 100
    if (byUser && this.rampSettings) this.ramp = new SpeedRamp(this.rampSettings)
    const lap = this.current()
    if (lap && lap.mode === 'timed') {
      lap.clock.setRate(now, this.bps())
      if (lap.judge instanceof TimedJudge) lap.judge.retime((beat) => lap.clock.timeOf(beat))
      lap.endTime = lap.clock.timeOf(lap.endBeat)
      const open = openTimeOf(lap)
      // A lap that has heard an event keeps its window, so no earlier strike is taken as its own.
      lap.openTime = lap.heard ? Math.max(lap.openTime, open) : open
      this.metronome.reset(lap.clock.beatAt(now), true)
      if (this.accompanying) {
        this.releaseSound()
        this.resetAccompaniment(lap, this.accompaniment.sentKeys())
      }
      this.publishExpected()
    }
    if (this.demoPlaying) this.changeListenSpeed(now)
    this.emit()
  }

  /** Listen: the beat carries on. Notes already sent in the next window are not sent again. */
  private changeListenSpeed(now: number): void {
    const sent = this.listenScheduler.sentKeys()
    this.releaseSound()
    this.songClock.setRate(now, this.bps())
    const beat = this.songClock.beatAt(now)
    this.listenScheduler.reset(this.demoNotes, beat, sent)
    this.metronome.reset(beat, true)
  }

  /** Microphone calibration in ms. null means not calibrated. */
  setInputOffset(ms: number | null): void {
    if (ms !== null && !Number.isFinite(ms)) throw new RangeError('offset must be finite')
    this.inputOffsetMs = ms
  }

  getInputOffset(): number | null {
    return this.inputOffsetMs
  }

  /** Whether the microphone is open. Turn it off only after the run has ended. */
  setInputActive(active: boolean): void {
    this.inputActive = active
  }

  setDiagnostics(d: Diagnostics): void {
    this.diagnostics = d
    // The detector pushes this on every worklet chunk. Emit at most a few
    // times a second: diagnostics are status text (React's job), but the
    // rAF frame rate is not.
    const now = Date.now()
    if (now - this.lastDiagnosticEmit >= DIAGNOSTIC_EMIT_INTERVAL_MS) {
      this.lastDiagnosticEmit = now
      this.emit()
    }
  }

  /** Lights keys only. Scoring uses handleEvent(). */
  setDetected(pitches: Set<number>): void {
    this.detected = pitches
  }

  /** Scores one note-on event. Times are audio seconds; the event may arrive late. */
  handleEvent(event: NoteOnEvent): void {
    // shortcut: a strike still being detected when Pause is pressed is dropped; queue it if that bites.
    if (this.laps.length === 0 || this.pausedAt !== null) return
    // A lap that is due must exist before the event is routed, even if no frame has run since.
    this.createDueLaps(this.clock.now())
    const offset = event.source === 'keyboard' ? 0 : this.offsetSeconds()
    const corrected: NoteOnEvent = { ...event, time: event.time - offset }
    if (corrected.time < this.resumedAt) return
    const lap = this.routeLap(corrected.time)
    if (!lap) return
    if (event.provisional) {
      if (lap === this.current()) this.markProvisional(lap, corrected)
      return
    }
    lap.heard = true
    const beat = this.positionAt(lap, corrected.time)
    this.record(lap, lap.judge.onEvent(corrected, beat))
    if (lap.mode === 'wait') this.syncGroup(lap, beat)
    // The last group is complete, so the display stays on it.
    if (lap.mode === 'wait' && lap.judge.done) this.t = beat
    this.advanceRun()
    this.settle()
  }

  /** Finalizes notes that detection has now passed. Gaps are unknown, not missed. */
  handleProgress(progress: DetectionProgress): void {
    if (this.laps.length === 0 || this.pausedAt !== null) return
    const offset = this.offsetSeconds()
    const until = progress.finalizedUntil - offset
    if (this.lastProgress !== null && until < this.lastProgress) return
    this.lastProgress = until
    // Each lap hears the gap and the progress, so none of them misses a note the gap covers.
    for (const lap of [...this.laps]) {
      if (progress.gap) {
        lap.judge.addGap(progress.gap.from - offset, progress.gap.to - offset)
      }
      this.record(lap, lap.judge.advance(until))
    }
    this.advanceRun()
    this.settle()
  }

  mount(
    keyboardEl: HTMLElement,
    fallingCanvas: HTMLCanvasElement,
    staffCanvas: HTMLCanvasElement,
    viewportWidth: number,
    fallingHeight: number = FALLING_HEIGHT
  ): void {
    this.surfaces = { keyboardEl, fallingCanvas, staffCanvas, viewportWidth, fallingHeight }
    this.layoutSurfaces()
    this.mounted = true
    if (!this.rafHandle) {
      this.rafHandle = this.requestFrame(this.frame)
    }
  }

  unmount(): void {
    this.mounted = false
    this.surfaces = null
    if (this.rafHandle) {
      this.cancelFrame(this.rafHandle)
      this.rafHandle = 0
    }
    this.keyboard.unmount()
    this.falling.unmount()
    this.staff.unmount()
  }

  /** Shows every key of the piano, or only the song's range. Takes effect at once. */
  setFullKeyboard(full: boolean): void {
    if (full === this.fullKeyboard) return
    this.fullKeyboard = full
    this.layoutSurfaces()
  }

  /**
   * Draws the keys for the current range, then sizes the well and the staff to them.
   * Keeps the same run: a mount or a new range never starts or stops playing.
   */
  private layoutSurfaces(): void {
    const s = this.surfaces
    if (!s) return
    const range = this.keyRange()
    this.keyboard.mount(s.keyboardEl, s.viewportWidth, range)
    this.mountedRange = range
    const width = Math.round(this.keyboard.width)
    // Both surfaces are measured from the keyboard, so the manuscript, the well
    // and the keys all share one left/right edge instead of drifting apart.
    this.falling.mount(s.fallingCanvas, width, s.fallingHeight)
    this.falling.setNotes(this.shown)
    this.staff.mount(s.staffCanvas, width)
    this.staff.setNotes(this.shown)
    // unmount() forgets the measures, so they are given again here.
    this.staff.setMeasures(this.song?.measures ?? [])
  }

  /** The keys drawn: the whole piano, or the song's own range. */
  private keyRange(): KeyRange {
    return this.fullKeyboard ? FULL_RANGE : this.songRange
  }

  startPlay(): void {
    const song = this.song
    if (!song || song.parts.every((p) => p.notes.length === 0)) {
      this.setScore('No notes to play.')
      return
    }
    this.stopDemo()
    this.endRun(false)

    this.notes = buildGameNotes(song, this.practice)
    this.refreshShown()
    const now = this.clock.now()
    const range = this.loop
    const startBeat = range?.startBeat ?? 0
    const endBeat = range?.endBeat ?? songEndBeat(song.parts)
    const timed = this.mode !== 'wait'
    const lap = timed
      ? this.createTimedLap(0, now, startBeat, endBeat, null, song)
      : this.createWaitLap(0, now, startBeat, endBeat, song)
    // Only scored notes count. With none in the range there is nothing to start.
    if (!lap) {
      this.setScore('No notes to play.')
      return
    }

    this.runMode = this.mode
    this.runTimingReliable = timed && this.inputOffsetMs !== null
    this.runEntries = []
    this.runTotal = lap.totalNotes
    this.runLapCount = 1
    this.laps = [lap]
    this.setDisplayed(lap)
    // Timed counts in before the song; Wait shows the first note coming in.
    this.t = timed ? lap.clock.beatAt(now) : lap.firstBeat - 1
    this.lastFrameMs = Number.NaN
    this.lastProgress = null
    this.resumedAt = -Infinity
    this.lastScoreText = ''
    this.setScore('Get ready...')
    if (timed) this.metronome.reset(lap.clock.beatAt(now) - PAST_BEAT)
    if (this.otherNotes === 'play') this.startAccompaniment()
    this.publishExpected()
  }

  /** Ends the run. The message stays as it is. */
  stopPlay(): void {
    this.endRun(false)
  }

  /**
   * Starts Listen playback. Returns null on success, or a human-readable reason
   * for refusing — never a bare `false`, which hid which precondition failed.
   */
  startDemo(): string | null {
    if (!this.song) return 'no song is selected'
    // Without a live audio clock the scheduler would compute a negative time and
    // report "Finished" instantly, so refuse instead of silently doing nothing.
    if (!this.clock.isReady()) return 'the audio clock has not started'
    // The render/scheduler loop has to be running for anything to be audible.
    if (!this.rafHandle) return 'the render loop is not running'
    if (this.song.parts.every((p) => p.notes.length === 0))
      return 'the selected song has no notes'
    this.endRun(false)
    this.stopDemo()
    this.notes = buildGameNotes(this.song, this.practice)
    this.refreshShown()
    // Listen plays every note in the loop, or the whole song without one. Each is played once.
    this.demoStart = this.loop?.startBeat ?? 0
    this.demoEnd = this.loop?.endBeat ?? songEndBeat(this.song.parts)
    this.demoCountIn = countInLength(this.song, this.demoStart, this.bps())
    this.demoNotes = this.notes
      .filter((n) => n.s >= this.demoStart - BEAT_TOL && n.s < this.demoEnd - BEAT_TOL)
      .map((n) => ({ m: n.m, s: n.s, d: n.d, key: n.id }))
    const now = this.clock.now()
    this.songClock.reset(now, this.demoStart - this.demoCountIn, this.bps())
    this.listenScheduler.reset(this.demoNotes, this.demoStart)
    this.metronome.reset(this.demoStart - this.demoCountIn - PAST_BEAT)
    this.t = this.demoStart - this.demoCountIn
    this.demoPlaying = true
    this.demoSounding = []
    this.rebuildScore()
    this.lastScoreText = ''
    this.setScore('Playing...')
    return null
  }

  stopDemo(message?: string): void {
    if (!this.demoPlaying) return
    this.demoPlaying = false
    this.pausedAt = null
    this.clearLamp()
    try {
      this.clock.releaseAll()
    } catch {
      // voice may already be stopped
    }
    if (message) this.setScore(message)
    else this.emit()
  }

  /**
   * Ends the run without marking pending notes missed. The message is shown.
   */
  abortRun(message: string): void {
    // The view can show its own text, so send the message even if it is the same as last time.
    this.lastScoreText = ''
    this.setScore(message)
    this.endRun(false)
  }

  /** The current run's log, or the last one after a run ended. */
  getRunLog(): RunLog | null {
    return this.laps.length > 0 ? this.buildLog(false) : this.lastLog
  }

  private resetNotes(): void {
    for (const n of this.notes) {
      n.state = 0
      n.provisional = false
    }
    this.provisionalUntil.clear()
    this.t = 0
    this.lastScoreText = ''
  }

  private frame = (frameMs: number): void => {
    const dt = Number.isNaN(this.lastFrameMs)
      ? 0
      : Math.min(Math.max((frameMs - this.lastFrameMs) / 1000, 0), MAX_DISPLAY_STEP_S)
    this.lastFrameMs = frameMs
    const running = this.pausedAt === null
    if (running && this.demoPlaying) this.tickDemo()
    const lit = this.litKeys()
    if (running && this.laps.length > 0) this.tickRun(dt)
    if (running) this.updateLamp()

    this.syncScore(this.t)
    this.view?.update(this.t)
    if (!this.view) this.staff.draw(this.t)
    this.falling.draw(
      this.t,
      this.keyboard.geom,
      this.laps.length > 0 || this.demoPlaying
    )
    this.keyboard.setActive(lit)

    if (this.mounted) this.rafHandle = this.requestFrame(this.frame)
  }

  /** Advances the "Listen" playback clock and schedules upcoming notes. */
  private tickDemo(): void {
    const now = this.clock.now()
    this.t = this.songClock.beatAt(now)
    this.listenScheduler.tick(now, this.songClock, this.demoEnd)
    this.tickMetronome(this.songClock, this.demoStart, this.demoCountIn, this.demoEnd, now)

    // Notes the cursor passes count as played (see syncScore); only the ones still sounding are kept.
    this.syncScore(this.t)
    this.demoSounding = this.demoSounding.filter((n) => this.t < n.s + n.d)
    if (this.loop === null) {
      if (this.t >= this.scoreEnd) this.stopDemo('Finished')
    } else if (this.t >= this.demoEnd) this.repeatDemo(now)
  }

  /** Listen with a loop on goes round until it is stopped. */
  private repeatDemo(now: number): void {
    this.songClock.reset(this.songClock.timeOf(this.demoEnd), this.demoStart, this.bps())
    this.listenScheduler.reset(this.demoNotes, this.demoStart)
    this.metronome.reset(this.demoStart - PAST_BEAT)
    this.demoCountIn = 0
    this.t = this.songClock.beatAt(now)
    this.demoSounding = []
    for (const n of this.notes) n.state = 0
    this.rebuildScore()
    // Scheduled now, so the first beat of the new pass is not a frame late.
    this.listenScheduler.tick(now, this.songClock, this.demoEnd)
  }

  /**
   * Moves the score's cursor to `beat`. A note the cursor passes is repainted; in Listen it
   * also counts as played. A frame in which no note is passed does no work beyond a search.
   */
  private syncScore(beat: number): void {
    const prev = this.scoreCursor
    const next = countUpTo(this.noteStarts, beat)
    this.scoreBeat = beat
    if (next === prev) return
    this.scoreCursor = next
    const forward = next > prev
    for (let i = Math.min(prev, next); i < Math.max(prev, next); i++) {
      const n = this.notes[i]
      if (!n) continue
      if (forward && this.demoPlaying) {
        if (n.state === 0) n.state = 1
        if (beat < n.s + n.d) this.demoSounding.push(n)
      }
      this.paintNote(n)
    }
  }

  /** The keys to light: those held, plus those the notes (Listen) or the microphone (Play) sound. */
  private litKeys(): Set<number> {
    const next = this.litScratch
    next.clear()
    for (const m of this.keyboard.manual) next.add(m)
    if (this.demoPlaying) for (const n of this.demoSounding) next.add(n.m)
    else for (const m of this.detected) next.add(m)
    // A new set is made only when the keys change, so an idle frame allocates nothing.
    if (!sameSet(next, this.lit)) this.lit = new Set(next)
    return this.lit
  }

  /** Repaints the symbols of one note. A symbol shows the note that is current for it, so most notes change nothing. */
  private paintNote(n: GameNote): void {
    for (const id of n.symbolIds) {
      const slot = this.symbols.get(id)
      if (slot) this.paintSymbol(id, slot)
    }
  }

  private paintSymbol(id: string, slot: SymbolSlot): void {
    const note = slot.notes[Math.max(0, countUpTo(slot.starts, this.scoreBeat) - 1)]
    const next: ScoreNoteState = note ? scoreStateOf(note) : 'pending'
    if (next === slot.shown) return
    slot.shown = next
    this.view?.setNoteState([id], next)
  }

  /** Per-frame work for a run: display position, lap timing, finalizing and the run's end. */
  private tickRun(dt: number): void {
    const first = this.current()
    if (!first) return
    const now = this.clock.now()
    if (first.mode === 'wait') this.stepWaitDisplay(first, dt)
    else this.createDueLaps(now)
    if (!this.current()) return
    // With the microphone off, the clock is the only source of finalized time.
    if (!this.inputActive) {
      this.lastProgress = now
      for (const lap of [...this.laps]) this.record(lap, lap.judge.advance(now))
    }
    this.advanceRun()
    const lap = this.current()
    if (lap && lap.mode === 'timed') {
      if (this.accompanying) this.accompaniment.tick(now, lap.clock, lap.endBeat)
      this.tickMetronome(lap.clock, lap.startBeat, lap.countInBeats, lap.endBeat, now)
    }
    for (const [id, until] of this.provisionalUntil) {
      if (now >= until) this.clearProvisional(id)
    }
    this.settle()
  }

  /** Eases the Wait display toward the next note. */
  private stepWaitDisplay(lap: Lap, dt: number): void {
    const target = waitTarget(lap)
    if (target === null) return
    if (target < this.t) this.t = target
    else this.t += (target - this.t) * (1 - Math.exp(-dt / DISPLAY_SMOOTHING_S))
    if (Math.abs(target - this.t) <= 0.001) this.t = target
  }

  /** Copies judge states to the notes, updates the score and ends the run when it is over. */
  private settle(): void {
    const lap = this.current()
    if (!lap) return
    if (lap.mode !== 'wait') this.t = lap.clock.beatAt(this.clock.now())
    this.publishExpected()
    const tail = lap.extras > 0 ? ` · ${lap.extras} extra` : ''
    const hits = lap.hits
    // The first lap's text waits for its song start; later laps always show their counts.
    const songStart = lap.mode === 'timed' ? lap.startBeat : 0
    if (lap.index > 0 || this.t >= songStart) {
      const pass = this.loop ? `Pass ${lap.index + 1}: ` : ''
      this.setScore(`${pass}Hit ${hits} / ${lap.totalNotes}${tail}`)
    }
    // A loop repeats until it is stopped, so only a run without one ends by itself.
    if (this.loop === null && lap.judge.done && (lap.mode === 'wait' || this.t >= lap.endBeat)) {
      const total = lap.totalNotes
      const pct = total ? Math.round((100 * hits) / total) : 0
      this.setScore(`Done! ${hits} / ${total} notes (${pct}%)${tail}`)
      this.endRun(true)
    }
  }

  /** The song position for an event at `time`. In Wait mode, the start beat of the group being waited for. */
  private positionAt(lap: Lap, time: number): number {
    if (lap.mode !== 'wait') {
      const beat = lap.clock.beatAt(time)
      if (this.loop === null) return beat
      // A strike in a count-in belongs to the loop's first or last bar (clarification C-07).
      return Math.min(Math.max(beat, lap.startBeat), lap.endBeat - 1e-3)
    }
    return waitTarget(lap) ?? this.t
  }

  /** The newest lap: the one shown and the one that makes sound. */
  private current(): Lap | null {
    return this.laps[this.laps.length - 1] ?? null
  }

  /** The newest lap whose window has opened at `time`. Null when none has. */
  private routeLap(time: number): Lap | null {
    for (let i = this.laps.length - 1; i >= 0; i--) {
      const lap = this.laps[i]
      if (!lap) continue
      if (time >= lap.openTime - lap.earlyS) return lap
    }
    return null
  }

  /** A provisional event only highlights the note it may be. It never scores. */
  private markProvisional(lap: Lap, event: NoteOnEvent): void {
    let pick: GameNote | null = null
    if (lap.mode === 'wait') {
      const target = waitTarget(lap)
      if (target === null) return
      pick =
        lap.notes.find(
          (n) =>
            n.state === 0 &&
            n.scored &&
            n.m === event.midi &&
            Math.abs(n.s - target) <= GROUP_EPSILON_BEATS
        ) ?? null
    } else {
      let best = Infinity
      for (const n of lap.notes) {
        if (n.state !== 0 || !n.scored || n.m !== event.midi) continue
        const gap = Math.abs(event.time - lap.clock.timeOf(n.s))
        if (gap <= PROVISIONAL_WINDOW_S + 1e-9 && gap < best) {
          best = gap
          pick = n
        }
      }
    }
    if (!pick) return
    pick.provisional = true
    this.provisionalUntil.set(pick.id, this.clock.now() + PROVISIONAL_SECONDS)
    this.paintNote(pick)
  }

  private clearProvisional(id: string): void {
    this.provisionalUntil.delete(id)
    const n = this.notes.find((note) => note.id === id)
    if (n) {
      n.provisional = false
      this.paintNote(n)
    }
  }

  /** Stores verdicts, and copies the state of each note they name. */
  private record(lap: Lap, entries: VerdictEntry[]): void {
    if (entries.length === 0) return
    lap.entries.push(...entries)
    this.runEntries.push(...entries)
    for (const e of entries) {
      if (e.verdict === 'extra') lap.extras++
      const n = e.noteId === null ? undefined : lap.byId.get(e.noteId)
      if (n) this.syncNote(lap, n)
    }
  }

  /** Copies the judge's state to a note. Only a change does anything. */
  private syncNote(lap: Lap, n: GameNote): void {
    const state = lap.judge.stateOf(n.id)
    if (state === n.state) return
    if (n.state === 1) lap.hits--
    if (state === 1) lap.hits++
    n.state = state
    if (state !== 0 && n.provisional) {
      n.provisional = false
      this.provisionalUntil.delete(n.id)
    }
    this.paintNote(n)
  }

  /**
   * Wait mode: a group that is partly played changes state without a verdict, so the
   * notes starting at the group's beat are checked here. Completed groups already had verdicts.
   */
  private syncGroup(lap: Lap, beat: number): void {
    for (let i = lowerBound(lap.starts, beat - GROUP_EPSILON_BEATS); i < lap.starts.length; i++) {
      if ((lap.starts[i] ?? Infinity) > beat + GROUP_EPSILON_BEATS) break
      const n = lap.notes[i]
      if (n) this.syncNote(lap, n)
    }
  }

  /**
   * Creates the laps that are due, finishes the older laps that are complete,
   * and starts the next Wait lap. Runs after every event and every frame.
   */
  private advanceRun(): void {
    const until = this.lastProgress ?? -Infinity
    // An older lap is finished when its judge has settled, detection has passed its
    // end plus the window, and a newer lap exists. Oldest first.
    while (this.laps.length > 1) {
      const oldest = this.laps[0]
      if (!oldest || !oldest.judge.done || oldest.endTime === null) break
      if (until <= oldest.endTime + HIT_WINDOW_S) break
      this.finishLap(oldest)
    }
    // A Wait lap is finished at once, and the next one starts before the call returns.
    const lap = this.current()
    if (lap && lap.mode === 'wait' && lap.judge.done && this.loop) {
      const previous = lap.judge instanceof WaitJudge ? lap.judge.lastCompleted : null
      if (previous) {
        this.finishLap(lap)
        this.startWaitLap(lap.index + 1, previous)
      }
    }
  }

  /** Creates every timed lap whose end has been reached, from that exact time. */
  private createDueLaps(now: number): void {
    const range = this.loop
    const song = this.song
    if (!range || !song) return
    let lap = this.current()
    if (!lap || lap.mode !== 'timed') return
    let created = 0
    while (lap.endTime !== null && now >= lap.endTime) {
      if (created >= MAX_LAPS_PER_FRAME) {
        this.abortRun('Practice stopped after a long pause. Press Play to start again.')
        return
      }
      const next = this.createTimedLap(lap.index + 1, lap.endTime, range.startBeat, range.endBeat, lap, song)
      if (!next) return
      created++
      this.addLap(next)
      lap = next
    }
  }

  /** The next Wait lap opens REPEAT_GUARD_S after the newest strike of the group just completed. */
  private startWaitLap(index: number, previous: CompletedGroup): void {
    const range = this.loop
    const song = this.song
    if (!range || !song) return
    const openTime = previous.time + REPEAT_GUARD_S
    const lap = this.createWaitLap(index, openTime, range.startBeat, range.endBeat, song, previous)
    if (!lap) return
    this.addLap(lap)
    this.t = lap.firstBeat - 1
  }

  private addLap(lap: Lap): void {
    this.laps.push(lap)
    this.runLapCount++
    this.runTotal += lap.totalNotes
    this.setDisplayed(lap)
    if (lap.mode === 'timed') this.metronome.reset(lap.startBeat - lap.countInBeats)
    // Accompaniment follows the newest lap's notes and clock.
    if (this.accompanying) this.resetAccompaniment(lap)
  }

  /** A finished lap no longer takes events. Its quality sets the speed of the next lap that starts. */
  private finishLap(lap: Lap): void {
    this.laps = this.laps.filter((l) => l !== lap)
    if (!this.ramp) return
    const quality = lapQuality(lap.entries, lap.totalNotes)
    const next = this.ramp.finishLap(quality, this.percent)
    if (next !== null) {
      this.percent = next
      this.bpm = (this.originalBpm * next) / 100
      this.emit()
    }
  }

  /** Shows a lap: its notes are the ones drawn and the ones that can be scored. */
  private setDisplayed(lap: Lap): void {
    for (const n of this.notes) n.provisional = false
    this.provisionalUntil.clear()
    this.notes = lap.notes
    this.refreshShown()
    this.lastScoreText = ''
    this.rebuildScore()
  }

  /** Builds a timed lap. Its count-in starts at `time`, and its clock keeps the song's own beats. */
  private createTimedLap(
    index: number,
    time: number,
    startBeat: number,
    endBeat: number,
    prev: Lap | null,
    song: Song
  ): Lap | null {
    const { notes, others, judged } = this.lapNotes(song, startBeat, endBeat)
    const first = judged[0]
    if (!first) return null
    const clock = new SongClock()
    const countIn = countInLength(song, startBeat, this.bps())
    clock.reset(time, startBeat - countIn, this.bps())
    const judgedNotes: JudgedNote[] = judged.map((n) => ({
      id: n.id,
      midi: n.m,
      startBeat: n.s,
      expectedTime: clock.timeOf(n.s),
    }))
    const lastBeat = judged[judged.length - 1]?.s ?? first.s
    const prevLastTime = prev ? prev.clock.timeOf(prev.lastBeat) : null
    const openTime = openTimeOf({
      clock,
      startBeat,
      countInBeats: countIn,
      firstBeat: first.s,
      prevLastTime,
    })
    return {
      index,
      mode: 'timed',
      notes,
      others,
      judge: new TimedJudge(judgedNotes, index),
      clock,
      countInBeats: countIn,
      firstBeat: first.s,
      startBeat,
      endBeat,
      openTime,
      earlyS: 0,
      endTime: clock.timeOf(endBeat),
      lastBeat,
      prevLastTime,
      heard: false,
      totalNotes: judged.length,
      entries: [],
      byId: new Map(notes.map((n) => [n.id, n])),
      starts: notes.map((n) => n.s),
      hits: 0,
      extras: 0,
    }
  }

  /** Builds a Wait lap. It has no count-in, and its clock is not used. */
  private createWaitLap(
    index: number,
    openTime: number,
    startBeat: number,
    endBeat: number,
    song: Song,
    previous: CompletedGroup | null = null
  ): Lap | null {
    const { notes, others, judged } = this.lapNotes(song, startBeat, endBeat)
    const first = judged[0]
    if (!first) return null
    const judgedNotes: JudgedNote[] = judged.map((n) => ({
      id: n.id,
      midi: n.m,
      startBeat: n.s,
      expectedTime: 0, // ignored in Wait mode
    }))
    return {
      index,
      mode: 'wait',
      notes,
      others,
      judge: new WaitJudge(judgedNotes, index, CHORD_ROLL_S, previous),
      clock: new SongClock(),
      countInBeats: 0,
      firstBeat: first.s,
      startBeat,
      endBeat,
      openTime,
      // The first Wait lap takes a strike just before it starts; later ones wait for their window,
      // so a double detection of the completing strike cannot count.
      earlyS: index === 0 ? WAIT_EARLY_S : 0,
      endTime: null,
      lastBeat: first.s,
      prevLastTime: null,
      heard: false,
      totalNotes: judged.length,
      entries: [],
      byId: new Map(notes.map((n) => [n.id, n])),
      starts: notes.map((n) => n.s),
      hits: 0,
      extras: 0,
    }
  }

  /**
   * The notes of one lap: every note is drawn, and only the selected ones that start
   * inside the loop are judged. Each lap gets its own copies, so its states stay apart.
   */
  private lapNotes(
    song: Song,
    startBeat: number,
    endBeat: number
  ): { notes: GameNote[]; others: PlayableNote[]; judged: GameNote[] } {
    const notes = buildGameNotes(song, this.practice)
    if (this.loop !== null) {
      for (const n of notes) {
        if (!inLoop(n.s, { startBeat, endBeat })) n.scored = false
      }
    }
    return {
      notes,
      others: notes
        .filter((n) => !n.scored)
        .map((n) => ({ m: n.m, s: n.s, d: n.d, key: n.id })),
      judged: notes.filter((n) => n.scored),
    }
  }

  /** The current run's log, shared by its laps. */
  private endRun(completed: boolean): void {
    this.stopAccompaniment()
    this.clearLamp()
    if (this.laps.length === 0) return
    this.pausedAt = null
    this.lastLog = this.buildLog(completed)
    this.laps = []
    this.lastProgress = null
    this.provisionalUntil.clear()
    for (const n of this.notes) n.provisional = false
    this.rebuildScore()
    this.publishExpected()
    for (const cb of this.runEndSubs) {
      try {
        cb(this.lastLog)
      } catch (err) {
        console.error(err)
      }
    }
    this.emit()
  }

  private buildLog(completed: boolean): RunLog {
    return {
      mode: this.runMode,
      entries: [...this.runEntries],
      totalNotes: this.runTotal,
      laps: this.runLapCount,
      timingReliable: this.runTimingReliable,
      completed,
    }
  }

  /** The tempo in beats per second. */
  private bps(): number {
    return this.bpm / 60
  }

  /** Clicks, and the beat light, for the pulses due before the next frame. */
  private tickMetronome(clock: SongClock, startBeat: number, countIn: number, endBeat: number, now: number): void {
    if (this.metronomeMode === 'off' || !this.song) return
    this.metronome.tick(now, clock, this.song, startBeat, countIn, endBeat, this.metronomeMode === 'click')
  }

  /** Lights the beat for the latest pulse, if one is due. Changes the element only when its state changes. */
  private updateLamp(): void {
    if (!this.lamp) return
    const now = this.clock.now()
    const timed = this.current()?.mode === 'timed'
    const active = this.metronomeMode !== 'off' && (this.demoPlaying || timed)
    const pulse = active ? this.metronome.lamp(now) : null
    this.setLampState(pulse !== null, pulse?.accent === true)
  }

  private setLampState(on: boolean, accent: boolean): void {
    const el = this.lamp
    if (!el || (on === this.lampOn && accent === this.lampAccent)) return
    this.lampOn = on
    this.lampAccent = accent
    el.setAttribute('data-on', String(on))
    el.setAttribute('data-accent', String(accent))
  }

  private clearLamp(): void {
    this.setLampState(false, false)
  }

  private click(time: number, accent: boolean): void {
    try {
      this.clock.click(time, accent)
    } catch {
      // a failed click must not stop the lamp
    }
  }

  /** Recomputes what is drawn, after the notes or the settings change. */
  private refreshShown(): void {
    this.shown = this.otherNotes === 'hide' ? this.notes.filter((n) => n.scored) : this.notes
    this.falling.setNotes(this.shown)
    this.staff.setNotes(this.shown)
  }

  /** Plays the newest lap's other notes from the current beat. Timed mode only, and only when the sound is ready. */
  private startAccompaniment(): void {
    const lap = this.current()
    if (!lap || lap.mode !== 'timed' || !this.clock.isReady()) return
    this.resetAccompaniment(lap)
    this.accompanying = true
  }

  /**
   * Starts the accompaniment of a lap at its start, or at the current beat if that is later.
   * `sent` keeps the notes already sent in this lap from being sent again.
   */
  private resetAccompaniment(lap: Lap, sent?: ReadonlySet<string>): void {
    const now = this.clock.now()
    this.accompaniment.reset(lap.others, Math.max(lap.clock.beatAt(now), lap.startBeat), sent)
  }

  private stopAccompaniment(): void {
    if (!this.accompanying) return
    this.accompanying = false
    this.releaseSound()
  }

  /** Stops every sound that is playing. */
  private releaseSound(): void {
    try {
      this.clock.releaseAll()
    } catch {
      // the voice may already be torn down
    }
  }

  private playNote(midi: number, time: number, duration: number): void {
    try {
      this.clock.triggerAttackRelease(midiToFrequency(midi), duration, time, 0.75)
    } catch {
      // one failed note must not stop the others
    }
  }

  /** The previous lap, still unfinished, when a newer one is shown. */
  private previousLap(): Lap | null {
    return this.laps.length >= 2 ? (this.laps[this.laps.length - 2] ?? null) : null
  }

  private offsetSeconds(): number {
    return (this.inputOffsetMs ?? 0) / 1000
  }

  /**
   * Sends the pitches expected now, but only when the list changed. In the last
   * window of the previous lap, its pitches are expected too.
   */
  private publishExpected(): void {
    const now = this.clock.now()
    const lap = this.current()
    let next: number[] = []
    if (lap) {
      next = lap.judge.expectedMidis(now)
      const prev = this.previousLap()
      if (prev && prev.endTime !== null && now >= prev.endTime - HIT_WINDOW_S) {
        next = [...new Set([...next, ...prev.judge.expectedMidis(now)])].sort((a, b) => a - b)
      }
    }
    if (sameList(next, this.expected)) return
    this.expected = next
    for (const cb of this.expectedSubs) {
      try {
        cb(next)
      } catch (err) {
        console.error(err)
      }
    }
  }

  private setScore(text: string): void {
    if (text === this.lastScoreText) return
    this.lastScoreText = text
    this.emit()
  }

  private emit(): void {
    const status = this.getStatus()
    for (const cb of this.statusSubs) {
      try {
        cb(status)
      } catch (err) {
        console.error(err)
      }
    }
  }

  getStatus(): EngineStatus {
    return {
      demoPlaying: this.demoPlaying,
      paused: this.pausedAt !== null,
      playRunning: this.laps.length > 0,
      scoreText: this.lastScoreText,
      diagnostics: this.diagnostics,
      lap: this.current()?.index ?? 0,
      speed: this.percent,
    }
  }
}

/** The start beat of the group Wait mode is waiting for, or null when the song is done. */
function waitTarget(lap: Lap): number | null {
  return lap.judge instanceof WaitJudge ? lap.judge.targetBeat : null
}

function samePractice(a: PracticeSelection, b: PracticeSelection): boolean {
  if (a.kind === 'all') return b.kind === 'all'
  if (a.kind === 'hand') return b.kind === 'hand' && b.hand === a.hand
  return b.kind === 'part' && b.index === a.index
}

function sameRange(a: LoopRange | null, b: LoopRange | null): boolean {
  if (a === null || b === null) return a === b
  return a.startBeat === b.startBeat && a.endBeat === b.endBeat
}

function sameRamp(a: LoopRamp | null, b: LoopRamp | null): boolean {
  if (a === null || b === null) return a === b
  return a.cleanLaps === b.cleanLaps && a.stepPercent === b.stepPercent && a.maxPercent === b.maxPercent
}

/**
 * When a timed lap's window opens. A count-in shorter than MIN_COUNT_IN_S splits the gap
 * between this lap's first note and the previous lap's last one, so the windows stay apart.
 */
function openTimeOf(
  lap: Pick<Lap, 'clock' | 'startBeat' | 'countInBeats' | 'firstBeat' | 'prevLastTime'>
): number {
  const first = lap.clock.timeOf(lap.firstBeat)
  const countIn = lap.clock.timeOf(lap.startBeat) - lap.clock.timeOf(lap.startBeat - lap.countInBeats)
  if (lap.prevLastTime !== null && countIn < MIN_COUNT_IN_S) return (lap.prevLastTime + first) / 2
  return first - HIT_WINDOW_S
}

function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sameList(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function sameKeyRange(a: KeyRange, b: KeyRange | null): boolean {
  return b !== null && a.low === b.low && a.high === b.high
}

function sameSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

/** How many of the sorted values are at or before `beat`. */
function countUpTo(sorted: readonly number[], beat: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((sorted[mid] ?? Infinity) <= beat) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** The index of the first sorted value that is at or after `value`. */
function lowerBound(sorted: readonly number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((sorted[mid] ?? Infinity) < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** What the score shows for one note. A note that is not scored is muted, whatever its state. */
function scoreStateOf(n: GameNote): ScoreNoteState {
  if (!n.scored) return 'muted'
  if (n.provisional) return 'provisional'
  if (n.state === 1) return 'hit'
  if (n.state === 2) return 'missed'
  return 'pending'
}

export { noteName }
