import type { DetectionProgress, NoteOnEvent } from '../audio/events'
import { EMPTY_DIAGNOSTICS, type Diagnostics } from '../audio/detector'
import { KeyboardRenderer } from '../render/keyboard'
import { StaffRenderer } from '../render/staff'
import { FallingRenderer } from '../render/falling'
import { FALLING_HEIGHT, noteName } from '../render/layout'
import type { AudioClock } from '../playback/clock'
import { midiToFrequency } from '../playback/clock'
import type { Hand, Song } from '../songs/types'
import { meterBeats } from '../songs/model'
import { SongClock } from './clock'
import {
  HIT_WINDOW_S,
  type Judge,
  type JudgedNote,
  type NoteState,
  type VerdictEntry,
} from './judge'
import type { Mode } from './modes'
import { isSelected, type OtherNotes, type PracticeSelection } from './practice'
import { NoteScheduler } from './scheduler'
import { TimedJudge } from './timed-judge'
import { GROUP_EPSILON_BEATS, WaitJudge } from './wait-judge'

export type { OtherNotes, PracticeSelection } from './practice'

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
  playRunning: boolean
  scoreText: string
  diagnostics: Diagnostics
}

export interface EngineOptions {
  clock: AudioClock
  requestFrame?: (cb: FrameRequestCallback) => number
  cancelFrame?: (handle: number) => void
}

/** One run of the song. Later laps (loops) add to the same log. */
interface Lap {
  index: number
  notes: GameNote[]
  judge: Judge
  /** Events at or after this corrected audio time belong to this lap. */
  openTime: number
  endBeat: number
  mode: Mode
  timingReliable: boolean
  entries: VerdictEntry[]
}

const COUNTDOWN_BEATS = 2
/** Diagnostics are status text: a few updates a second is plenty. */
const DIAGNOSTIC_EMIT_INTERVAL_MS = 250
const LOOKAHEAD_SECONDS = 0.25
/** How long a provisional (unconfirmed) note stays highlighted. */
const PROVISIONAL_SECONDS = 1.5
const PROVISIONAL_WINDOW_S = HIT_WINDOW_S
/** Wait mode accepts strikes this much before its start, after input correction. */
const WAIT_EARLY_S = 0.15
/** Wait mode eases the display toward the next note. Animation only; judging never reads it. */
const DISPLAY_SMOOTHING_S = 0.08
const MAX_DISPLAY_STEP_S = 0.1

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
  private readonly songClock = new SongClock()

  private readonly statusSubs = new Set<(status: EngineStatus) => void>()
  private readonly expectedSubs = new Set<(midis: readonly number[]) => void>()
  private readonly runEndSubs = new Set<(log: RunLog) => void>()
  private readonly provisionalUntil = new Map<string, number>()

  private notes: GameNote[] = []
  /** The notes drawn: all of them, or only the scored ones when other notes are hidden. */
  private shown: GameNote[] = []
  /** Notes that are not scored: the accompaniment, when it plays. */
  private others: GameNote[] = []
  private songEnd = 0
  private practice: PracticeSelection = { kind: 'all' }
  private otherNotes: OtherNotes = 'show'
  private readonly accompaniment = new NoteScheduler((midi, time, duration) =>
    this.playOther(midi, time, duration)
  )
  private accompanying = false
  private song: Song | null = null
  private bpm = 120
  private barBeats = 4
  private mode: Mode = 'timed'
  private inputOffsetMs: number | null = null
  private inputActive = false

  private t = 0
  private lap: Lap | null = null
  private lastProgress: number | null = null
  private lastLog: RunLog | null = null
  private expected: readonly number[] = []
  private detected = new Set<number>()

  private demoPlaying = false
  private demoNotes: GameNote[] = []
  private demoNextIndex = 0
  private demoBps = 1

  private diagnostics: Diagnostics = EMPTY_DIAGNOSTICS
  private lastScoreText = ''
  private lastDiagnosticEmit = 0
  private lastFrameMs = Number.NaN
  private rafHandle = 0
  private mounted = false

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
    this.bpm = song.bpm
    this.barBeats = meterBeats(song.meters[0] ?? { numerator: 4, denominator: 4 })
    this.practice = { kind: 'all' }
    this.otherNotes = 'show'
    this.notes = buildGameNotes(song)
    this.refreshShown()
    this.lastLog = null
    this.resetNotes()
  }

  setMode(mode: Mode): void {
    this.mode = mode
    // Accompaniment needs the steady clock of Timed mode.
    if (mode === 'wait') this.stopAccompaniment()
  }

  /** Which notes are scored. Ends a Play run and Listen; the same selection does nothing. */
  setPractice(selection: PracticeSelection): void {
    if (samePractice(selection, this.practice)) return
    this.stopPlay()
    this.stopDemo()
    this.practice = selection
    for (const n of this.notes) n.scored = isSelected(n, selection)
    this.refreshShown()
  }

  /** How unscored notes are shown, and whether they sound. Can change during a run. */
  setOtherNotes(mode: OtherNotes): void {
    if (mode === this.otherNotes) return
    this.otherNotes = mode
    this.refreshShown()
    if (mode === 'play') this.startAccompaniment()
    else this.stopAccompaniment()
  }

  /** Live tempo control. Stops Listen; during Play it changes the speed of pending notes. */
  setBpm(bpm: number): void {
    const next = Math.min(400, Math.max(30, Math.round(bpm)))
    if (next === this.bpm) return
    this.bpm = next
    if (this.demoPlaying) {
      this.stopDemo('Stopped')
      return
    }
    if (this.lap) {
      this.songClock.setRate(this.clock.now(), next / 60)
      // Wait mode has no timed notes to move.
      if (this.lap.judge instanceof TimedJudge) {
        this.lap.judge.retime((beat) => this.songClock.timeOf(beat))
        // the opening time follows the first note, so the count-in moves with the tempo
        const first = this.lap.notes.find((n) => n.scored)
        if (first) this.lap.openTime = this.songClock.timeOf(first.s) - HIT_WINDOW_S
      }
      this.publishExpected()
    }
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
    const lap = this.lap
    if (!lap) return
    const offset = event.source === 'keyboard' ? 0 : this.offsetSeconds()
    const corrected: NoteOnEvent = { ...event, time: event.time - offset }
    if (corrected.time < lap.openTime - (lap.mode === 'wait' ? WAIT_EARLY_S : 0)) return
    if (event.provisional) {
      this.markProvisional(lap, corrected)
      return
    }
    const beat = this.positionAt(lap, corrected.time)
    this.record(lap.judge.onEvent(corrected, beat))
    // The last group is complete, so the display stays on it.
    if (lap.mode === 'wait' && lap.judge.done) this.t = beat
    this.settle()
  }

  /** Finalizes notes that detection has now passed. Gaps are unknown, not missed. */
  handleProgress(progress: DetectionProgress): void {
    const lap = this.lap
    if (!lap) return
    const offset = this.offsetSeconds()
    const until = progress.finalizedUntil - offset
    if (this.lastProgress !== null && until < this.lastProgress) return
    this.lastProgress = until
    if (progress.gap) {
      // Save the gap before advancing, so notes it covers are not missed.
      lap.judge.addGap(progress.gap.from - offset, progress.gap.to - offset)
    }
    this.record(lap.judge.advance(until))
    this.settle()
  }

  mount(
    keyboardEl: HTMLElement,
    fallingCanvas: HTMLCanvasElement,
    staffCanvas: HTMLCanvasElement,
    viewportWidth: number,
    fallingHeight: number = FALLING_HEIGHT
  ): void {
    this.keyboard.mount(keyboardEl, viewportWidth)
    const width = Math.round(this.keyboard.width)
    // Both surfaces are measured from the keyboard, so the manuscript, the well
    // and the keys all share one left/right edge instead of drifting apart.
    this.falling.mount(fallingCanvas, width, fallingHeight)
    this.staff.mount(staffCanvas, width)
    this.mounted = true
    if (!this.rafHandle) {
      this.rafHandle = this.requestFrame(this.frame)
    }
  }

  unmount(): void {
    this.mounted = false
    if (this.rafHandle) {
      this.cancelFrame(this.rafHandle)
      this.rafHandle = 0
    }
    this.keyboard.unmount()
    this.falling.unmount()
    this.staff.unmount()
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
    // Only scored notes are judged, counted and expected. The others never change the result.
    const notes = this.notes.filter((n) => n.scored)
    if (notes.length === 0) {
      this.setScore('No notes to play.')
      return
    }
    const now = this.clock.now()
    this.songClock.reset(now, -COUNTDOWN_BEATS, this.bpm / 60)
    const judged: JudgedNote[] = notes.map((n) => ({
      id: n.id,
      midi: n.m,
      startBeat: n.s,
      expectedTime: this.songClock.timeOf(n.s),
    }))
    const timed = this.mode !== 'wait'
    const firstTime = Math.min(...judged.map((j) => j.expectedTime))
    const firstBeat = Math.min(...notes.map((n) => n.s))
    this.lap = {
      index: 0,
      notes,
      judge: timed ? new TimedJudge(judged, 0) : new WaitJudge(judged, 0),
      openTime: timed ? firstTime - HIT_WINDOW_S : now,
      endBeat: notes.reduce((a, n) => Math.max(a, n.s + n.d), 0),
      mode: this.mode,
      timingReliable: timed && this.inputOffsetMs !== null,
      entries: [],
    }
    // Timed counts in before the song; Wait shows the first note coming in.
    this.t = timed ? -COUNTDOWN_BEATS : firstBeat - 1
    this.lastFrameMs = Number.NaN
    this.lastProgress = null
    this.lastScoreText = ''
    this.setScore('Get ready...')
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
    this.demoNotes = [...this.notes]
    this.demoNextIndex = 0
    this.demoBps = this.bpm / 60
    this.songClock.reset(this.clock.now(), -COUNTDOWN_BEATS, this.demoBps)
    this.t = -COUNTDOWN_BEATS
    this.demoPlaying = true
    this.lastScoreText = ''
    this.setScore('Playing...')
    return null
  }

  stopDemo(message?: string): void {
    if (!this.demoPlaying) return
    this.demoPlaying = false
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
    return this.lap ? this.buildLog(this.lap, false) : this.lastLog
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
    const lit = this.demoPlaying
      ? this.tickDemo()
      : new Set([...this.detected, ...this.keyboard.manual])
    if (this.lap) this.tickRun(dt)

    this.staff.draw(this.shown, this.t, this.barBeats)
    this.falling.draw(
      this.shown,
      this.t,
      this.keyboard.geom,
      this.lap !== null || this.demoPlaying
    )
    this.keyboard.setActive(lit)

    if (this.mounted) this.rafHandle = this.requestFrame(this.frame)
  }

  /** Advances the "Listen" playback clock and schedules upcoming notes. */
  private tickDemo(): Set<number> {
    const now = this.clock.now()
    this.t = this.songClock.beatAt(now)
    while (this.demoNextIndex < this.demoNotes.length) {
      const n = this.demoNotes[this.demoNextIndex]
      if (!n) break
      const when = this.songClock.timeOf(n.s)
      if (when >= now + LOOKAHEAD_SECONDS) break
      this.demoNextIndex++
      try {
        this.clock.triggerAttackRelease(
          midiToFrequency(n.m),
          Math.max(n.d / this.demoBps, 0.12),
          Math.max(when, now),
          0.75
        )
      } catch {
        // a failed note must not stop the loop
      }
    }

    const active = new Set(this.keyboard.manual)
    let done = true
    for (const n of this.notes) {
      if (this.t >= n.s) n.state = 1
      if (this.t >= n.s && this.t < n.s + n.d) active.add(n.m)
      if (this.t < n.s + n.d) done = false
    }
    if (done) this.stopDemo('Finished')
    return active
  }

  /** Per-frame work for a run: display position, clock-based finalizing and the run's end. */
  private tickRun(dt: number): void {
    const lap = this.lap
    if (!lap) return
    const now = this.clock.now()
    if (lap.mode === 'wait') this.stepWaitDisplay(lap, dt)
    else this.t = this.songClock.beatAt(now)
    if (this.accompanying) this.accompaniment.tick(now, this.songClock, this.songEnd)
    // With the microphone off, the clock is the only source of finalized time.
    if (!this.inputActive) this.record(lap.judge.advance(now))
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
    const lap = this.lap
    if (!lap) return
    if (lap.mode !== 'wait') this.t = this.songClock.beatAt(this.clock.now())
    for (const n of lap.notes) {
      n.state = lap.judge.stateOf(n.id)
      if (n.state !== 0 && n.provisional) this.clearProvisional(n.id)
    }
    this.publishExpected()
    const extra = lap.entries.filter((e) => e.verdict === 'extra').length
    const tail = extra > 0 ? ` · ${extra} extra` : ''
    if (this.t >= 0) {
      const hits = lap.notes.filter((n) => n.state === 1).length
      this.setScore(`Hit ${hits} / ${lap.notes.length}${tail}`)
    }
    if (lap.judge.done && (lap.mode === 'wait' || this.t >= lap.endBeat)) {
      const total = lap.notes.length
      const hits = lap.notes.filter((n) => n.state === 1).length
      const pct = total ? Math.round((100 * hits) / total) : 0
      this.setScore(`Done! ${hits} / ${total} notes (${pct}%)${tail}`)
      this.endRun(true)
    }
  }

  /** The song position for an event at `time`. In Wait mode, the start beat of the group being waited for. */
  private positionAt(lap: Lap, time: number): number {
    if (lap.mode !== 'wait') return this.songClock.beatAt(time)
    return waitTarget(lap) ?? this.t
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
            n.m === event.midi &&
            Math.abs(n.s - target) <= GROUP_EPSILON_BEATS
        ) ?? null
    } else {
      let best = Infinity
      for (const n of lap.notes) {
        if (n.state !== 0 || n.m !== event.midi) continue
        const gap = Math.abs(event.time - this.songClock.timeOf(n.s))
        if (gap <= PROVISIONAL_WINDOW_S + 1e-9 && gap < best) {
          best = gap
          pick = n
        }
      }
    }
    if (!pick) return
    pick.provisional = true
    this.provisionalUntil.set(pick.id, this.clock.now() + PROVISIONAL_SECONDS)
  }

  private clearProvisional(id: string): void {
    this.provisionalUntil.delete(id)
    const n = this.notes.find((note) => note.id === id)
    if (n) n.provisional = false
  }

  private record(entries: VerdictEntry[]): void {
    if (this.lap && entries.length) this.lap.entries.push(...entries)
  }

  private endRun(completed: boolean): void {
    this.stopAccompaniment()
    const lap = this.lap
    if (!lap) return
    this.lastLog = this.buildLog(lap, completed)
    this.lap = null
    this.lastProgress = null
    this.provisionalUntil.clear()
    for (const n of this.notes) n.provisional = false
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

  private buildLog(lap: Lap, completed: boolean): RunLog {
    return {
      mode: lap.mode,
      entries: [...lap.entries],
      totalNotes: lap.notes.length,
      laps: lap.index + 1,
      timingReliable: lap.timingReliable,
      completed,
    }
  }

  /** Recomputes what is drawn and what sounds as accompaniment, after the notes or the settings change. */
  private refreshShown(): void {
    this.shown = this.otherNotes === 'hide' ? this.notes.filter((n) => n.scored) : this.notes
    this.others = this.notes.filter((n) => !n.scored)
    this.songEnd = this.notes.reduce((a, n) => Math.max(a, n.s + n.d), 0)
  }

  /** Plays the unscored notes from the current beat. Timed mode only, and only when the sound is ready. */
  private startAccompaniment(): void {
    if (!this.lap || this.lap.mode !== 'timed' || !this.clock.isReady()) return
    this.accompaniment.reset(this.others, this.songClock.beatAt(this.clock.now()))
    this.accompanying = true
  }

  private stopAccompaniment(): void {
    if (!this.accompanying) return
    this.accompanying = false
    try {
      this.clock.releaseAll()
    } catch {
      // the voice may already be torn down
    }
  }

  private playOther(midi: number, time: number, duration: number): void {
    try {
      this.clock.triggerAttackRelease(midiToFrequency(midi), duration, time, 0.75)
    } catch {
      // one failed note must not stop the others
    }
  }

  private offsetSeconds(): number {
    return (this.inputOffsetMs ?? 0) / 1000
  }

  /** Sends the pitches expected now, but only when the list changed. */
  private publishExpected(): void {
    const next = this.lap ? this.lap.judge.expectedMidis(this.clock.now()) : []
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
      playRunning: this.lap !== null,
      scoreText: this.lastScoreText,
      diagnostics: this.diagnostics,
    }
  }
}

/** The start beat of the group Wait mode is waiting for, or null when the song is done. */
function waitTarget(lap: Lap): number | null {
  return lap.judge instanceof WaitJudge ? lap.judge.targetBeat : null
}

function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function samePractice(a: PracticeSelection, b: PracticeSelection): boolean {
  if (a.kind === 'all') return b.kind === 'all'
  if (a.kind === 'hand') return b.kind === 'hand' && b.hand === a.hand
  return b.kind === 'part' && b.index === a.index
}

function sameList(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export { noteName }
