import { describe, it, expect, vi } from 'vitest'
import { GameEngine, type RunLog } from '../../src/game/engine'
import type { NoteOnEvent } from '../../src/audio/events'
import { midiToFrequency } from '../../src/playback/clock'
import { createSong } from '../../src/songs/model'
import type { Hand, Song } from '../../src/songs/types'
import { DeadClock, FakeClock, makeDriver } from './fakes'

interface SimpleNote {
  midi: number
  startBeat: number
  beats: number
  hand?: Hand
}

/** Two-part songs: scored notes are chosen by hand or part. 120 BPM: beat b is played at audio time 1 + b / 2. */
function partsSong(parts: { name: string; notes: SimpleNote[] }[]): Song {
  // 2/4: a one-bar count-in is the two beats these timings assume
  return createSong({
    source: 'midi',
    bpm: 120,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 2, denominator: 4 }],
    parts,
  })
}

function setup(song: Song, mode: 'timed' | 'wait' = 'timed') {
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

function strike(midi: number, time: number): NoteOnEvent {
  return { midi, time, confidence: 0.9, source: 'mic', provisional: false }
}

function entriesOf(log: RunLog | null) {
  return (log?.entries ?? []).map((e) => [e.verdict, e.midi])
}

/** Two parts: the left hand plays C4 (60) on beat 0, the right hand E4 (64) on beat 1. */
const TWO_HANDS = partsSong([
  { name: 'Right', notes: [{ midi: 64, startBeat: 1, beats: 1, hand: 'right' }] },
  { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
])

describe('practice selection', () => {
  it('scores only selected notes', () => {
    for (const mode of ['timed', 'wait'] as const) {
      const { clock, driver, engine } = setup(TWO_HANDS, mode)
      engine.setPractice({ kind: 'hand', hand: 'left' })
      const expected: (readonly number[])[] = []
      engine.onExpected((midis) => expected.push(midis))
      engine.startPlay()
      // timed mode only expects a note close to its time, so move close to beat 0 first
      clock.time = 0.8
      driver.step(16)
      expect(expected.at(-1)).toEqual([60])
      engine.handleEvent(strike(60, 1))
      driver.step(16)
      // the right hand's note was never a target, so the run ends with one scored note
      expect(engine.getRunLog()?.totalNotes).toBe(1)
      expect(entriesOf(engine.getRunLog())).toEqual([['hit', 60]])
    }
  })

  it('does not score accompaniment', () => {
    const { engine } = setup(TWO_HANDS)
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.startPlay()
    engine.handleEvent(strike(60, 1))
    // the same pitch again, while the selected note is already matched, is extra
    engine.handleEvent(strike(60, 1.01))
    expect(entriesOf(engine.getRunLog())).toEqual([
      ['hit', 60],
      ['extra', 60],
    ])
  })

  it('changes selection safely', () => {
    const { engine } = setup(TWO_HANDS)
    const ends: RunLog[] = []
    engine.onRunEnd((log) => ends.push(log))
    engine.startPlay()
    engine.setPractice({ kind: 'hand', hand: 'left' })
    expect(ends).toHaveLength(1)
    expect(ends[0]?.completed).toBe(false)
    expect(entriesOf(ends[0] ?? null)).toEqual([])
    // the same selection does nothing
    engine.setPractice({ kind: 'hand', hand: 'left' })
    expect(ends).toHaveLength(1)
  })

  it('listens to the whole song', () => {
    const { clock, driver, engine } = setup(TWO_HANDS)
    engine.setPractice({ kind: 'hand', hand: 'left' })
    expect(engine.startDemo()).toBeNull()
    clock.time = 10
    driver.step(16)
    const freqs = clock.played.map((p) => Math.round(p.freq))
    expect(freqs).toContain(Math.round(midiToFrequency(60)))
    expect(freqs).toContain(Math.round(midiToFrequency(64)))
  })
})

describe('accompaniment', () => {
  it('plays only unselected notes in timed mode', () => {
    const { clock, driver, engine } = setup(TWO_HANDS, 'timed')
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.setOtherNotes('play')
    engine.startPlay()
    clock.time = 0.5
    driver.step(16)
    clock.time = 3
    driver.step(16)
    const freqs = clock.played.map((p) => p.freq)
    expect(freqs).toContain(midiToFrequency(64))
    expect(freqs).not.toContain(midiToFrequency(60))
  })

  it('does not play accompaniment in wait mode', () => {
    const { clock, driver, engine } = setup(TWO_HANDS, 'wait')
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.setOtherNotes('play')
    engine.startPlay()
    clock.time = 3
    driver.step(16)
    expect(clock.played).toEqual([])
  })

  it.each([
    ['stopPlay', (e: GameEngine) => e.stopPlay()],
    ['abortRun', (e: GameEngine) => e.abortRun('Stopped')],
    ['show again', (e: GameEngine) => e.setOtherNotes('show')],
    ['wait mode', (e: GameEngine) => e.setMode('wait')],
    ['new song', (e: GameEngine) => e.setSong(TWO_HANDS)],
    ['setPractice', (e: GameEngine) => e.setPractice({ kind: 'all' })],
    [
      'normal end',
      (_: GameEngine, clock: FakeClock, driver: ReturnType<typeof makeDriver>) => {
        clock.time = 30
        driver.step(0)
      },
    ],
  ])('starts and stops accompaniment cleanly (%s)', (_, end) => {
    const { clock, driver, engine } = setup(TWO_HANDS, 'timed')
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.setOtherNotes('play')
    engine.startPlay()
    // the right hand's note on beat 1 (1.5 s) is already playing before each ending;
    // the run is still going at 1.6 s, so the ending is the one under test
    clock.time = 1.6
    driver.step(16)
    expect(clock.played.length).toBeGreaterThan(0)
    const before = clock.released
    end(engine, clock, driver)
    expect(clock.released).toBeGreaterThan(before)
    const played = clock.played.length
    clock.time = 4
    driver.step(16)
    expect(clock.played.length).toBe(played)
  })

  it('plays a later accompaniment note when turned on mid-run', () => {
    const { clock, driver, engine } = setup(
      partsSong([
        { name: 'Right', notes: [{ midi: 64, startBeat: 1, beats: 1, hand: 'right' }, { midi: 65, startBeat: 3, beats: 1, hand: 'right' }] },
        { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
      ]),
      'timed'
    )
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.startPlay()
    // 64 (1.5 s) passes before accompaniment is on
    clock.time = 1.7
    driver.step(16)
    engine.setOtherNotes('play')
    clock.time = 3.6
    driver.step(16)
    const freqs = clock.played.map((p) => p.freq)
    expect(freqs).toContain(midiToFrequency(65))
    expect(freqs).not.toContain(midiToFrequency(64))
  })

  it('starts a run without accompaniment when the sound is not ready', () => {
    const clock = new DeadClock()
    const driver = makeDriver(clock)
    const engine = new GameEngine({
      clock,
      requestFrame: driver.requestFrame,
      cancelFrame: driver.cancelFrame,
    })
    engine.setSong(TWO_HANDS)
    engine.setMode('timed')
    const falling = document.createElement('canvas')
    const staff = document.createElement('canvas')
    vi.spyOn(falling, 'getContext').mockReturnValue(null)
    vi.spyOn(staff, 'getContext').mockReturnValue(null)
    engine.mount(document.createElement('div'), falling, staff, 1200)
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.setOtherNotes('play')
    engine.startPlay()
    expect(engine.getStatus().playRunning).toBe(true)
    clock.time = 3
    driver.step(16)
    expect(clock.played).toEqual([])
  })

  it('starts accompaniment from the current beat', () => {
    const { clock, driver, engine } = setup(
      partsSong([
        { name: 'Right', notes: [{ midi: 64, startBeat: 0, beats: 1, hand: 'right' }] },
        { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
      ]),
      'timed'
    )
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.startPlay()
    // move well past the first accompaniment note, then turn accompaniment on
    clock.time = 4
    driver.step(16)
    engine.setOtherNotes('play')
    driver.step(16)
    expect(clock.played).toEqual([])
  })

  it('changes only how other notes look, not scoring', () => {
    const { engine } = setup(TWO_HANDS)
    engine.setPractice({ kind: 'hand', hand: 'left' })
    const drawn = () => (engine as unknown as { shown: unknown[] }).shown.length
    expect(drawn()).toBe(2)
    engine.setOtherNotes('hide')
    expect(drawn()).toBe(1)
    engine.startPlay()
    engine.handleEvent(strike(60, 1))
    expect(engine.getRunLog()?.totalNotes).toBe(1)
    expect(entriesOf(engine.getRunLog())).toEqual([['hit', 60]])
  })
})

describe('one key, one target', () => {
  it('one strike hits both copies of a key that start together', () => {
    const song = partsSong([
      { name: 'Right', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'right' }] },
      { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
    ])
    const { driver, engine } = setup(song, 'timed')
    engine.startPlay()
    engine.handleEvent(strike(60, 1))
    driver.step(16)
    expect(entriesOf(engine.getRunLog())).toEqual([
      ['hit', 60],
      ['hit', 60],
    ])
    expect(engine.getRunLog()?.entries.some((e) => e.verdict === 'missed')).toBe(false)
  })
})
