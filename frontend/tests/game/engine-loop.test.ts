import { describe, it, expect, vi } from 'vitest'
import { GameEngine, type GameNote, type RunLog } from '../../src/game/engine'
import type { NoteOnEvent, DetectionProgress } from '../../src/audio/events'
import { createSong } from '../../src/songs/model'
import type { Hand, Song } from '../../src/songs/types'
import { midiToFrequency } from '../../src/playback/clock'
import { rangeFromMeasures } from '../../src/game/loop'
import { FakeClock, makeDriver } from './fakes'

interface SimpleNote {
  midi: number
  startBeat: number
  beats: number
  hand?: Hand
}

/** 4/4 song with notes in one part. Measures are built by createSong. 120 BPM: beat b is at (b + 2) / 2 s from a start at 0. */
function songOf(notes: SimpleNote[], bpm = 120): Song {
  return createSong({ source: 'midi', bpm, bpmTrusted: true, parts: [{ name: 'Melody', notes }] })
}

function setup(notes: SimpleNote[], mode: 'timed' | 'wait' = 'timed', bpm = 120) {
  return setupSong(songOf(notes, bpm), mode)
}

function setupSong(song: Song, mode: 'timed' | 'wait' = 'timed') {
  const clock = new FakeClock()
  const driver = makeDriver(clock)
  const engine = new GameEngine({
    clock,
    requestFrame: driver.requestFrame,
    cancelFrame: driver.cancelFrame,
  })
  engine.setSong(song)
  engine.setMode(mode)
  const falling = document.createElement('canvas')
  const staff = document.createElement('canvas')
  vi.spyOn(falling, 'getContext').mockReturnValue(null)
  vi.spyOn(staff, 'getContext').mockReturnValue(null)
  engine.mount(document.createElement('div'), falling, staff, 1200)
  return { clock, driver, engine }
}

/** Moves the audio clock to `t` and runs one frame. */
function at(t: number, clock: FakeClock, driver: ReturnType<typeof makeDriver>): void {
  clock.time = t
  driver.step(0)
}

/** Runs frames from `from` to `to` in steps, as a browser would. */
function run(from: number, to: number, clock: FakeClock, driver: ReturnType<typeof makeDriver>, step = 0.02): void {
  for (let t = from; t <= to + 1e-9; t += step) at(t, clock, driver)
}

function strike(midi: number, time: number): NoteOnEvent {
  return { midi, time, confidence: 0.9, source: 'mic', provisional: false }
}

function progress(finalizedUntil: number): DetectionProgress {
  return { finalizedUntil, gap: null }
}

/** The newest lap's private state, for checks the public API cannot show. */
interface LapView {
  index: number
  endTime: number | null
  endBeat: number
  notes: GameNote[]
}
function laps(engine: GameEngine): LapView[] {
  return (engine as unknown as { laps: LapView[] }).laps
}
function shownNotes(engine: GameEngine): GameNote[] {
  return (engine as unknown as { notes: GameNote[] }).notes
}

/** Bar 0 of a 4/4 song: beats 0 to 4. At 120 BPM a lap is a 2 s count-in and a 2 s bar, so lap k ends at 4 (k + 1) s, and its beat 0 is at 4 k + 2 s. */
const BAR_ZERO = { first: 0, last: 0 }

function loopOf(song: Song, first: number, last: number) {
  const range = rangeFromMeasures(song, first, last)
  if (!range) throw new Error('bad range')
  return range
}

describe('loops', () => {
  it('starts each lap with fresh notes', () => {
    const { clock, driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setLoop(loopOf(songOf([{ midi: 60, startBeat: 0, beats: 1 }]), BAR_ZERO.first, BAR_ZERO.last))
    engine.startPlay()
    at(2.0, clock, driver)
    engine.handleEvent(strike(60, 2.0))
    const firstLapNote = shownNotes(engine)[0]
    expect(firstLapNote?.state).toBe(1)
    // lap 1 starts at 4.0 s
    at(4.5, clock, driver)
    expect(laps(engine).length).toBeGreaterThanOrEqual(1)
    const next = shownNotes(engine)[0]
    expect(next).not.toBe(firstLapNote)
    expect(next?.state).toBe(0)
    // the old lap keeps its state
    expect(firstLapNote?.state).toBe(1)
  })

  it('routes late events by played time', () => {
    const song = songOf([{ midi: 60, startBeat: 0, beats: 1 }])
    const { clock, driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setLoop(loopOf(song, 0, 0))
    engine.setInputActive(true)
    engine.startPlay()
    // lap 1's C4 is at 6.0 s and lap 2's at 10.0 s
    at(4.5, clock, driver)
    at(8.5, clock, driver)
    // lap 1's strike arrives 2 s into lap 2 (lap 2 starts at 8.0 s)
    at(10.0, clock, driver)
    engine.handleEvent(strike(60, 6.0))
    engine.handleEvent(strike(60, 10.0))
    expect(engine.getRunLog()?.entries.map((e) => [e.verdict, e.lap])).toEqual([
      ['hit', 1],
      ['hit', 2],
    ])
  })

  it('finalises old laps while a new lap plays', () => {
    const song = songOf([{ midi: 60, startBeat: 0, beats: 1 }])
    const { clock, driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setLoop(loopOf(song, 0, 0))
    engine.setInputActive(true)
    engine.startPlay()
    at(4.5, clock, driver)
    // detection passes lap 0's end and window: its unplayed note is missed, and lap 1 keeps showing
    engine.handleProgress(progress(4.5))
    expect(engine.getRunLog()?.entries.map((e) => [e.verdict, e.lap])).toEqual([['missed', 0]])
    expect(engine.getStatus().playRunning).toBe(true)
    expect(engine.getStatus().lap).toBe(1)
    // a gap over lap 0's unplayed note makes it unknown, although lap 1 is the one shown
    const gap = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    gap.engine.setLoop(loopOf(song, 0, 0))
    gap.engine.setInputActive(true)
    gap.engine.startPlay()
    at(4.5, gap.clock, gap.driver)
    gap.engine.handleProgress({ finalizedUntil: 4.5, gap: { from: 1.5, to: 2.6 } })
    expect(gap.engine.getRunLog()?.entries.map((e) => [e.verdict, e.lap])).toEqual([['unknown', 0]])

    // lap 0 is judged: progress just before its end plus the window keeps it, just after finishes it
    const timing = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    timing.engine.setLoop(loopOf(song, 0, 0))
    timing.engine.setInputActive(true)
    timing.engine.startPlay()
    timing.engine.handleEvent(strike(60, 2.0))
    at(4.5, timing.clock, timing.driver)
    timing.engine.handleProgress(progress(4.29))
    expect(laps(timing.engine)).toHaveLength(2)
    timing.engine.handleProgress(progress(4.31))
    expect(laps(timing.engine)).toHaveLength(1)
  })

  it('does not drift between laps', () => {
    const { clock, driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setLoop(loopOf(songOf([{ midi: 60, startBeat: 0, beats: 1 }]), 0, 0))
    engine.startPlay()
    // 1000 laps: every lap is 4 s, so lap k ends at exactly 4 * (k + 1) s
    for (let k = 0; k < 1000; k++) {
      at(4 * (k + 1) + 0.001 * (k % 3), clock, driver)
    }
    const last = laps(engine).at(-1)
    expect(last?.index).toBe(1000)
    // The lap that started after lap 999 ends at 4004 s, within 1 microsecond
    expect(Math.abs((last?.endTime ?? 0) - 4004)).toBeLessThan(1e-6)
  })

  it('recovers from missed lap boundaries', () => {
    const song = songOf([{ midi: 60, startBeat: 0, beats: 1 }])
    const { clock, driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setLoop(loopOf(song, 0, 0))
    engine.startPlay()
    // six lap ends in one frame (at 4, 8, ... 24 s): all are created
    at(24.1, clock, driver)
    expect(engine.getStatus().playRunning).toBe(true)
    expect(engine.getStatus().lap).toBe(6)
    // more than 20 lap ends in one frame: the run stops with a message
    const again = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    again.engine.setLoop(loopOf(song, 0, 0))
    again.engine.startPlay()
    at(84.1, again.clock, again.driver)
    expect(again.engine.getStatus().playRunning).toBe(false)
    expect(again.engine.getStatus().scoreText).toBe(
      'Practice stopped after a long pause. Press Play to start again.'
    )
    // exactly five lap ends in one frame: five laps are created and the run continues
    const five = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    five.engine.setLoop(loopOf(song, 0, 0))
    five.engine.startPlay()
    at(20.1, five.clock, five.driver)
    expect(five.engine.getStatus().playRunning).toBe(true)
    expect(five.engine.getStatus().lap).toBe(5)
    // exactly twenty lap ends in one frame: all twenty are created and the run continues
    const twenty = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    twenty.engine.setLoop(loopOf(song, 0, 0))
    twenty.engine.startPlay()
    at(80.1, twenty.clock, twenty.driver)
    expect(twenty.engine.getStatus().playRunning).toBe(true)
    expect(twenty.engine.getStatus().lap).toBe(20)
  })

  it('uses an exclusive loop end', () => {
    const notes = [
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 62, startBeat: 4, beats: 1 },
    ]
    const song = songOf(notes)
    const { engine } = setup(notes)
    engine.setLoop(loopOf(song, 0, 0))
    engine.startPlay()
    // the note at beat 4 is the next section, not this loop
    expect(engine.getRunLog()?.totalNotes).toBe(1)
    // accompaniment stops at the loop's end, and a note that runs past it is cut there
    const accompanied = createSong({
      source: 'midi',
      bpm: 120,
      bpmTrusted: true,
      parts: [
        {
          name: 'Right',
          notes: [
            { midi: 62, startBeat: 3, beats: 2, hand: 'right' },
            { midi: 64, startBeat: 4, beats: 1, hand: 'right' },
          ],
        },
        { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
      ],
    })
    const acc = setupSong(accompanied)
    acc.engine.setLoop(loopOf(accompanied, 0, 0))
    acc.engine.setPractice({ kind: 'hand', hand: 'left' })
    acc.engine.setOtherNotes('play')
    acc.engine.startPlay()
    run(0, 6.5, acc.clock, acc.driver)
    const sixtyTwo = acc.clock.played.filter((p) => Math.abs(p.freq - midiToFrequency(62)) < 1e-6)
    expect(sixtyTwo).toHaveLength(1)
    // beat 3 to beat 4 at 120 BPM: cut at the loop's end, 0.5 s long
    expect(sixtyTwo[0]?.duration).toBeCloseTo(0.5, 6)
    expect(acc.clock.played.some((p) => Math.abs(p.freq - midiToFrequency(64)) < 1e-6)).toBe(false)
  })

  it('applies speed changes between laps', () => {
    const notes = [{ midi: 60, startBeat: 0, beats: 1 }]
    const song = songOf(notes)
    const { clock, driver, engine } = setup(notes)
    engine.setLoop(loopOf(song, 0, 0), { cleanLaps: 1, stepPercent: 5, maxPercent: 100 })
    engine.setSpeed(50) // bps 1: a 4 s count-in and a 4 s bar, so lap 0's note is at 4 s and it ends at 8 s
    engine.setInputActive(true)
    engine.startPlay()
    engine.handleEvent(strike(60, 4.0))
    at(8.5, clock, driver) // lap 1 starts at 8 s, at 50%
    const lap1End = laps(engine).at(-1)?.endTime
    expect(lap1End).toBeCloseTo(16, 6)
    // lap 0 is clean and finishes now: 55% applies to the next lap that has not started yet
    engine.handleProgress(progress(8.5))
    expect(laps(engine).map((l) => l.index)).toEqual([1])
    expect(laps(engine)[0]?.endTime).toBeCloseTo(16, 6)
    at(16.5, clock, driver) // lap 2 starts at 16 s, at 55%: its count-in and bar are 8 / 1.1 s
    expect(laps(engine).at(-1)?.index).toBe(2)
    expect(laps(engine).at(-1)?.endTime).toBeCloseTo(16 + 8 / 1.1, 6)
  })

  it('does not raise speed after a lap with a miss', () => {
    const notes = [{ midi: 60, startBeat: 0, beats: 1 }]
    const song = songOf(notes)
    const { clock, driver, engine } = setup(notes)
    engine.setLoop(loopOf(song, 0, 0), { cleanLaps: 1, stepPercent: 5, maxPercent: 100 })
    engine.setSpeed(50)
    engine.setInputActive(true)
    engine.startPlay()
    // at 50% lap 0 ends at 8 s; its note (4 s) is never played, so it is missed and the lap is not clean
    at(8.5, clock, driver)
    engine.handleProgress(progress(8.5))
    expect(laps(engine).map((l) => l.index)).toEqual([1])
    expect(engine.getRunLog()?.entries.map((e) => e.verdict)).toContain('missed')
    expect(engine.getSpeed()).toBe(50)
  })

  it('loops wait mode without reusing a strike', () => {
    // one note per bar: the next lap starts when this one is played
    const notes = [{ midi: 60, startBeat: 0, beats: 1 }]
    const song = songOf(notes)
    const { engine } = setup(notes, 'wait')
    engine.setLoop(loopOf(song, 0, 0))
    engine.startPlay()
    engine.handleEvent(strike(60, 1.0)) // completes the lap; the next one opens 0.08 s later
    // a double detection of that strike, and replays of it up to 0.15 s, cannot play the next lap's note
    engine.handleEvent(strike(60, 1.05))
    engine.handleEvent(strike(60, 1.12))
    engine.handleEvent(strike(60, 1.149))
    expect(engine.getRunLog()?.entries.map((e) => [e.verdict, e.lap])).toEqual([['hit', 0]])
    // a new strike, 0.15 s after the completing one, does
    engine.handleEvent(strike(60, 1.15))
    expect(engine.getRunLog()?.entries.map((e) => [e.verdict, e.lap])).toEqual([
      ['hit', 0],
      ['hit', 1],
    ])
    expect(engine.getRunLog()?.completed).toBe(false)
  })

  it('opens the next wait lap from the last matched note', () => {
    // 60 on beat 0 and 72 on beat 1. The extra 65 at 2.5 s must not move the next lap's opening:
    // it opens 0.08 s after the matched 72 at 2.0 s, not after the extra.
    const notes = [
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 72, startBeat: 1, beats: 1 },
    ]
    const song = songOf(notes)
    const { engine } = setup(notes, 'wait')
    engine.setLoop(loopOf(song, 0, 0))
    engine.startPlay()
    engine.handleEvent(strike(60, 1))
    engine.handleEvent(strike(65, 2.5))
    engine.handleEvent(strike(72, 2.0))
    const openTime = (engine as unknown as { laps: { openTime: number }[] }).laps.at(-1)?.openTime
    expect(openTime).toBeCloseTo(2.08, 9)
  })

  it('stops all pending laps once', () => {
    const notes = [{ midi: 60, startBeat: 0, beats: 1 }]
    const song = songOf(notes)
    const { clock, driver, engine } = setup(notes)
    engine.setLoop(loopOf(song, 0, 0))
    engine.setInputActive(true)
    engine.startPlay()
    at(4.5, clock, driver)
    at(8.5, clock, driver)
    const ends: RunLog[] = []
    engine.onRunEnd((log) => ends.push(log))
    engine.stopPlay()
    expect(ends).toHaveLength(1)
    expect(ends[0]).toMatchObject({ laps: 3, totalNotes: 3, completed: false, entries: [] })
  })

  it('changes loops atomically', () => {
    const notes = [{ midi: 60, startBeat: 0, beats: 1 }]
    const song = songOf(notes)
    const { engine } = setup(notes)
    const bar0 = loopOf(song, 0, 0)
    engine.setLoop(bar0)
    expect(() => engine.setLoop({ startBeat: 0, endBeat: 100 })).toThrow(RangeError)
    expect(engine.getLoop()).toEqual(bar0)
    // setting the same loop during a run does not stop it
    const ends = vi.fn()
    engine.onRunEnd(ends)
    engine.startPlay()
    engine.setLoop(bar0)
    expect(engine.getStatus().playRunning).toBe(true)
    expect(ends).not.toHaveBeenCalled()
    // an invalid ramp throws before anything changes, even for a valid new range
    const wide = songOf([
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 62, startBeat: 7, beats: 1 },
    ])
    const running = setupSong(wide)
    running.engine.setLoop(loopOf(wide, 0, 0))
    running.engine.startPlay()
    expect(() =>
      running.engine.setLoop(loopOf(wide, 1, 1), { cleanLaps: 0, stepPercent: 5, maxPercent: 100 })
    ).toThrow(RangeError)
    expect(running.engine.getLoop()).toEqual(loopOf(wide, 0, 0))
    expect(running.engine.getStatus().playRunning).toBe(true)
    // a new song clears the loop
    running.engine.setSong(wide)
    expect(running.engine.getLoop()).toBeNull()
  })

  it('listens to the selected range, over and over', () => {
    const notes = [
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 64, startBeat: 4, beats: 1 },
      { midi: 67, startBeat: 6, beats: 4 },
    ]
    const song = songOf(notes)
    const { clock, driver, engine } = setup(notes)
    engine.setLoop(loopOf(song, 1, 1))
    expect(engine.startDemo()).toBeNull()
    // the notes are reached in turn, as they would be in a real frame sequence
    at(1.9, clock, driver)
    at(2.8, clock, driver)
    at(4.1, clock, driver)
    const freqs = clock.played.map((p) => Math.round(p.freq))
    const pass = [Math.round(midiToFrequency(64)), Math.round(midiToFrequency(67))]
    expect(freqs.slice(0, 2)).toEqual(pass)
    expect(freqs[2]).toBe(pass[0])
    // the note that runs past the loop's end is cut there: beat 6 to beat 8 is 1 s at 120 BPM
    expect(clock.played[1]?.duration).toBeCloseTo(1, 6)
    expect(engine.getStatus().demoPlaying).toBe(true)
  })

  it('keeps the status text during count-ins', () => {
    // A loop from beat 8 starts its count-in at beat 4: the text stays "Get ready..." until beat 8.
    const notes = Array.from({ length: 12 }, (_, i) => ({ midi: 60, startBeat: i, beats: 1 }))
    const late = songOf(notes)
    const lateSetup = setup(notes)
    lateSetup.engine.setLoop(loopOf(late, 2, 2))
    lateSetup.engine.startPlay()
    at(0.1, lateSetup.clock, lateSetup.driver)
    expect(lateSetup.engine.getStatus().scoreText).toBe('Get ready...')

    // A loop from beat 0 has a count-in before its first beat: its later laps still show their counts.
    const four = [0, 1, 2, 3].map((b) => ({ midi: 60 + b, startBeat: b, beats: 1 }))
    const song = songOf(four)
    const { clock, driver, engine } = setup(four)
    engine.setLoop(loopOf(song, 0, 0))
    engine.startPlay()
    run(0, 4.5, clock, driver)
    expect(engine.getStatus().scoreText).toBe('Pass 2: Hit 0 / 4')
  })

  it('creates the next lap before routing an event', () => {
    // Lap 1 starts at 4 s, and its note is at 6 s. The frame before the strike is at 3.9 s,
    // so the lap is only created when the event arrives.
    const notes = [{ midi: 60, startBeat: 0, beats: 1 }]
    const song = songOf(notes)
    const { clock, driver, engine } = setup(notes)
    engine.setLoop(loopOf(song, 0, 0))
    engine.setInputActive(true)
    engine.startPlay()
    at(2, clock, driver)
    engine.handleEvent(strike(60, 2))
    at(3.9, clock, driver)
    clock.time = 6.1
    engine.handleEvent(strike(60, 6.0))
    expect(engine.getRunLog()?.entries.map((e) => [e.verdict, e.lap])).toEqual([
      ['hit', 0],
      ['hit', 1],
    ])
  })

  it('keeps feedback and expected notes in the right lap', () => {
    // beat 3.6 is at 3.8 s; lap 1 starts at 4.0 s, so its window reaches back to lap 0's last note
    const notes = [
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 62, startBeat: 3.6, beats: 0.4 },
    ]
    const song = songOf(notes)
    const { clock, driver, engine } = setup(notes)
    const seen: number[][] = []
    engine.onExpected((midis) => seen.push([...midis]))
    engine.setLoop(loopOf(song, 0, 0))
    engine.startPlay()
    at(4.05, clock, driver)
    expect(seen.at(-1)).toEqual([62])
    // a provisional event for the old lap highlights nothing; one for the shown lap highlights its note
    const shown = (engine as unknown as { notes: GameNote[] }).notes
    engine.handleEvent({ midi: 60, time: 2.0, confidence: 0.9, source: 'mic', provisional: true })
    expect(shown.some((n) => n.provisional)).toBe(false)
    expect(laps(engine)[0]?.notes.some((n) => n.provisional)).toBe(false)
    engine.handleEvent({ midi: 60, time: 6.0, confidence: 0.9, source: 'mic', provisional: true })
    expect(shown[0]?.provisional).toBe(true)
  })
})

/** Four bars of 4/4, each with four notes on beats 0-3 of the bar, from C4 up. */
function fourBars(): SimpleNote[] {
  const notes: SimpleNote[] = []
  for (let bar = 0; bar < 4; bar++) {
    for (let j = 0; j < 4; j++) notes.push({ midi: 60 + j, startBeat: bar * 4 + j, beats: 1 })
  }
  return notes
}

describe('extra notes and loop positions', () => {
  it('keeps extra notes in a loop inside the loop', () => {
    const { clock, driver, engine } = setup(fourBars())
    engine.setLoop({ startBeat: 4, endBeat: 8 })
    engine.setInputActive(true)
    engine.startPlay()
    // Bar 2 played correctly. Then wrong keys in the next count-in, which is past the loop's end.
    for (const [midi, t] of [
      [60, 2.0],
      [61, 2.5],
      [62, 3.0],
      [63, 3.5],
    ] as const) {
      at(t, clock, driver)
      engine.handleEvent(strike(midi, t))
    }
    at(4.4, clock, driver)
    engine.handleEvent(strike(90, 4.4))
    at(5.0, clock, driver)
    engine.handleEvent(strike(90, 5.0))

    const extras = (engine.getRunLog()?.entries ?? []).filter((e) => e.verdict === 'extra')
    expect(extras).toHaveLength(2)
    for (const e of extras) {
      expect(e.beat).toBeGreaterThanOrEqual(4)
      expect(e.beat).toBeLessThan(8)
    }
  })

  it('keeps the real beat of an extra note outside a loop', () => {
    const { clock, driver, engine } = setup(fourBars())
    engine.setInputActive(true)
    engine.startPlay()
    at(4.4, clock, driver)
    engine.handleEvent(strike(90, 4.4))

    const extra = engine.getRunLog()?.entries.find((e) => e.verdict === 'extra')
    expect(extra?.beat).toBeCloseTo(4.8, 6)
  })
})
