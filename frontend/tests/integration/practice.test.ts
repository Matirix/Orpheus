import { describe, it, expect } from 'vitest'
import { GameEngine, type RunLog } from '../../src/game/engine'
import type { NoteOnEvent } from '../../src/audio/events'
import { DEFAULT_DETECTOR_SETTINGS } from '../../src/audio/detector'
import { EDGE_LAG_FRAMES, OnsetTracker } from '../../src/audio/onset-tracker'
import {
  MODEL_FRAMES,
  MODEL_HOP,
  MODEL_LOW_MIDI,
  MODEL_PITCHES,
  MODEL_SAMPLE_RATE,
} from '../../src/audio/pitch-model'
import { FakeClock, twoFourSong } from '../game/fakes'

type Notes = { midi: number; startBeat: number; beats: number }[]

const C4 = 60
const D4 = 62
const E4 = 64
const F4 = 65
const fourNotes: Notes = [
  { midi: C4, startBeat: 0, beats: 1 },
  { midi: D4, startBeat: 1, beats: 1 },
  { midi: E4, startBeat: 2, beats: 1 },
  { midi: F4, startBeat: 3, beats: 1 },
]
/** About one second of audio: the model window is 1.94 s and each pass moves on by this much. */
const STEP_FRAMES = 86

/** A key press the model hears, at a frame of its 22.05 kHz output. */
interface Strike {
  readonly midi: number
  readonly frame: number
}

/** Model frames are 256 samples apart, so detected times sit on this grid, not on the played time. */
function frameSeconds(frame: number): number {
  return (frame * MODEL_HOP) / MODEL_SAMPLE_RATE
}

function strike(midi: number, seconds: number): Strike {
  return { midi, frame: Math.round((seconds * MODEL_SAMPLE_RATE) / MODEL_HOP) }
}

/** The expected time of a beat in these songs: 120 BPM after a one-bar count-in. */
function expectedAt(beat: number): number {
  return 1 + beat / 2
}

/** The offset the engine reports: detected time minus expected time, in ms. */
function offsetOf(s: Strike, beat: number): number {
  return Math.round((frameSeconds(s.frame) - expectedAt(beat)) * 1000) || 0
}

interface Rig {
  readonly clock: FakeClock
  readonly engine: GameEngine
  readonly tracker: OnsetTracker
}

function rig(notes: Notes, mode: 'timed' | 'wait' = 'timed'): Rig {
  const clock = new FakeClock()
  const engine = new GameEngine({
    clock,
    requestFrame: () => 0,
    cancelFrame: () => {},
  })
  engine.setSong(twoFourSong(notes))
  engine.setMode(mode)
  engine.setInputActive(true)
  const tracker = new OnsetTracker()
  tracker.reset(0)
  return { clock, engine, tracker }
}

/**
 * One detection pass. The fake model marks `strikes` inside its window, the real
 * tracker turns them into events, and the engine receives them at audio time `now`.
 */
function pass(r: Rig, startFrame: number, strikes: readonly Strike[], now: number): void {
  const onsets = new Float32Array(MODEL_FRAMES * MODEL_PITCHES)
  for (const s of strikes) {
    const k = s.frame - startFrame
    if (k >= 0 && k < MODEL_FRAMES) onsets[k * MODEL_PITCHES + s.midi - MODEL_LOW_MIDI] = 0.9
  }
  const update = r.tracker.process(
    { onsets, startTime: frameSeconds(startFrame), capturedFrom: 0 },
    DEFAULT_DETECTOR_SETTINGS.onsetThreshold,
    EDGE_LAG_FRAMES[DEFAULT_DETECTOR_SETTINGS.speed]
  )
  r.clock.time = now
  // Events come before the progress that finalizes them, as in the detector.
  for (const event of update.events) r.engine.handleEvent(event)
  r.engine.handleProgress(update.progress)
}

/** Verdicts in song order, so the check does not depend on which pass reported a note first. */
function verdictsByBeat(log: RunLog | null): string[] {
  return [...(log?.entries ?? [])].sort((a, b) => a.beat - b.beat).map((e) => e.verdict)
}

describe('scores played events across the full practice flow', () => {
  it('repeated notes arrive late but score at their played times', () => {
    const notes = [0, 1, 2, 3].map((beat) => ({ midi: C4, startBeat: beat, beats: 1 }))
    const r = rig(notes)
    // Each note is played 30 ms after its beat.
    const strikes = [0, 1, 2, 3].map((beat) => strike(C4, expectedAt(beat) + 0.03))
    r.engine.startPlay()
    // Both passes run at 3 s, so every event reaches the engine about 1.5 s after it was played.
    pass(r, 0, strikes, 3)
    pass(r, STEP_FRAMES, strikes, 3)

    const log = r.engine.getRunLog()
    expect(verdictsByBeat(log)).toEqual(['hit', 'hit', 'hit', 'hit'])
    expect(log?.entries.map((e) => e.offsetMs)).toEqual(
      strikes.map((s, beat) => offsetOf(s, beat))
    )
    expect(r.engine.getStatus().scoreText).toBe('Done! 4 / 4 notes (100%)')
  })

  it('a skipped section is unknown, not missed', () => {
    const r = rig(fourNotes)
    r.engine.startPlay()
    // Capture stops at 0 s and restarts at 1.6 s. The tracker reports the lost audio.
    r.engine.handleProgress(r.tracker.skipTo(1.6))
    // Capture resumes from frame 121 (1.405 s). That start leaves no second gap before 1.6 s.
    pass(r, 121, [strike(E4, 2.01), strike(F4, 2.5)], 3.3)

    expect(verdictsByBeat(r.engine.getRunLog())).toEqual(['unknown', 'unknown', 'hit', 'hit'])
    expect(r.engine.getStatus().scoreText).toBe('Done! 2 / 4 notes (50%)')
  })

  it('a real mistake is missed, not unknown', () => {
    const r = rig(fourNotes)
    r.engine.startPlay()
    pass(r, 0, [strike(C4, 1.0), strike(D4, 1.5)], 1.94)
    // E4 (beat 2) is not played. The audio is there, so detection passes it as silence.
    pass(r, STEP_FRAMES, [strike(F4, 2.5)], 3)

    expect(verdictsByBeat(r.engine.getRunLog())).toEqual(['hit', 'hit', 'missed', 'hit'])
    expect(r.engine.getStatus().scoreText).toBe('Done! 3 / 4 notes (75%)')
  })

  it('Wait mode advances on one repeated strike at a time', () => {
    const threeC4: Notes = [0, 1, 2].map((beat) => ({ midi: C4, startBeat: beat, beats: 1 }))

    // A double detection of one strike, 58 ms apart, is still one strike: the tracker passes both through.
    const once = rig(threeC4, 'wait')
    once.engine.startPlay()
    pass(once, 0, [strike(C4, 0.5), strike(C4, 0.558)], 0.6)
    expect(verdictsByBeat(once.engine.getRunLog())).toEqual(['hit'])
    expect(once.engine.getStatus().playRunning).toBe(true)

    const steady = rig(threeC4, 'wait')
    steady.engine.startPlay()
    pass(
      steady,
      0,
      [
        strike(C4, 0.5),
        strike(C4, 0.558),
        strike(C4, 1.0),
        strike(C4, 1.058),
        strike(C4, 1.5),
      ],
      2
    )
    expect(verdictsByBeat(steady.engine.getRunLog())).toEqual(['hit', 'hit', 'hit'])
    expect(steady.engine.getStatus().scoreText).toBe('Done! 3 / 3 notes (100%)')
  })

  it('a late event scores in its own loop lap', () => {
    const r = rig(fourNotes)
    r.engine.setLoop({ startBeat: 0, endBeat: 2 })
    r.engine.startPlay()
    // Detection is slow. At 2.5 s the second lap (from 2 s) already exists, but the
    // strike of beat 1 at 1.52 s still belongs to the first lap.
    pass(r, 0, [strike(C4, 1.02), strike(D4, 1.52)], 2.5)
    // The second lap's first note is at 3 s.
    pass(r, 143, [strike(C4, 3.02)], 3.6)
    r.engine.stopPlay()

    expect(r.engine.getRunLog()?.entries.map((e) => [e.beat, e.lap, e.verdict])).toEqual([
      [0, 0, 'hit'],
      [1, 0, 'hit'],
      [0, 1, 'hit'],
    ])
  })

  it('a provisional event never scores', () => {
    const r = rig([{ midi: C4, startBeat: 0, beats: 1 }])
    r.engine.startPlay()
    // The expected-note detector highlights the key. This is not a played note.
    const provisional: NoteOnEvent = {
      midi: C4,
      time: 1.0,
      confidence: 1,
      source: 'expected',
      provisional: true,
    }
    r.clock.time = 1.2
    r.engine.handleEvent(provisional)
    expect(r.engine.getRunLog()?.entries).toEqual([])

    // No mic strike follows, so the note is missed when detection passes it.
    pass(r, 0, [], 2)
    expect(verdictsByBeat(r.engine.getRunLog())).toEqual(['missed'])
    expect(r.engine.getStatus().scoreText).toBe('Done! 0 / 1 notes (0%)')
  })
})
