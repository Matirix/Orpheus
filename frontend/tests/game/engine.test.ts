import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { GameEngine, buildGameNotes } from '../../src/game/engine'
import { DeadClock, FakeClock, makeDriver } from './fakes'
import { twoFourSong as testSong } from './fakes'

const SONG = testSong([
  { midi: 60, startBeat: 0, beats: 1 },
  { midi: 64, startBeat: 1, beats: 1 },
])

function mount(engine: GameEngine) {
  const keyboard = document.createElement('div')
  const falling = document.createElement('canvas')
  const staff = document.createElement('canvas')
  vi.spyOn(falling, 'getContext').mockReturnValue(null)
  vi.spyOn(staff, 'getContext').mockReturnValue(null)
  engine.mount(keyboard, falling, staff, 1200)
  return { keyboard, falling, staff }
}

describe('buildGameNotes', () => {
  it('flattens parts and sorts by start beat', () => {
    const notes = buildGameNotes(SONG)
    expect(notes).toHaveLength(2)
    expect(notes[0]?.s).toBe(0)
    expect(notes[1]?.s).toBe(1)
    expect(notes[0]?.state).toBe(0)
  })
})

describe('GameEngine frame loop', () => {
  let clock: FakeClock
  let driver: ReturnType<typeof makeDriver>
  let engine: GameEngine

  beforeEach(() => {
    clock = new FakeClock()
    driver = makeDriver(clock)
    engine = new GameEngine({
      clock,
      requestFrame: driver.requestFrame,
      cancelFrame: driver.cancelFrame,
    })
    engine.setSong(SONG)
  })

  afterEach(() => {
    engine.unmount()
  })

  it('keeps requesting frames while mounted', () => {
    mount(engine)
    expect(driver.hasPendingFrame).toBe(true)
    driver.step(16)
    expect(driver.hasPendingFrame).toBe(true)
  })

  it('stops requesting frames after unmount', () => {
    mount(engine)
    engine.unmount()
    expect(driver.hasPendingFrame).toBe(false)
  })

  it('advances song time during play and reports hits', () => {
    const scores: string[] = []
    engine.subscribe((s) => scores.push(s.scoreText))
    mount(engine)
    engine.startPlay()

    // countdown is 2 beats at 120bpm; 100ms per frame advances t by 0.2 beats
    for (let i = 0; i < 15; i++) driver.step(100)
    expect(scores.some((s) => s.startsWith('Hit'))).toBe(true)
  })

  it('marks a note hit when its strike is detected', () => {
    engine.setMode('timed')
    mount(engine)
    engine.startPlay()
    // the first note is expected at 1.0 s of audio time
    for (let i = 0; i < 10; i++) driver.step(100)
    engine.handleEvent({ midi: 60, time: clock.now(), confidence: 0.9, source: 'mic', provisional: false })
    // run past the second note's miss threshold, then past the end of the song
    for (let i = 0; i < 40; i++) driver.step(100)

    const status = engine.getStatus()
    expect(status.playRunning).toBe(false)
    expect(status.scoreText).toMatch(/Done! 1 \/ 2/)
  })

  it('schedules notes on the audio clock during listen', () => {
    mount(engine)
    engine.startDemo()
    expect(clock.played).toHaveLength(0)

    clock.time = 1
    driver.step(16)
    clock.time = 2
    driver.step(16)

    expect(clock.played.length).toBeGreaterThan(0)
    // midi 60 = C4 = 261.63Hz, midi 64 = E4 = 329.63Hz
    const freq = (m: number) => 440 * Math.pow(2, (m - 69) / 12)
    expect(clock.played.some((p) => p.freq === freq(60))).toBe(true)
    expect(clock.played.some((p) => p.freq === freq(64))).toBe(true)
  })

  it('releases the voice when listen stops', () => {
    mount(engine)
    engine.startDemo()
    engine.stopDemo('Stopped')
    expect(clock.released).toBe(1)
    expect(engine.getStatus().scoreText).toBe('Stopped')
  })

  it('does not schedule the same note twice', () => {
    mount(engine)
    engine.startDemo()
    clock.time = 2
    driver.step(16)
    const afterFirst = clock.played.length
    driver.step(16)
    driver.step(16)
    expect(clock.played.length).toBe(afterFirst)
  })

  it('stops listening when the song changes', () => {
    mount(engine)
    engine.startDemo()
    expect(engine.getStatus().demoPlaying).toBe(true)
    engine.setSong(SONG)
    expect(engine.getStatus().demoPlaying).toBe(false)
    expect(clock.released).toBe(1)
  })
})

describe('listen refuses to run without a live audio clock', () => {
  it('reports failure instead of finishing instantly', () => {
    const dead = new DeadClock()
    const d = makeDriver(dead)
    const e = new GameEngine({
      clock: dead,
      requestFrame: d.requestFrame,
      cancelFrame: d.cancelFrame,
    })
    mount(e)
    e.setSong(SONG)

    // The bug: with now() stuck at 0 the scheduler computed a large negative
    // time, queued nothing, and immediately reported "Finished".
    expect(e.startDemo()).toBe('the audio clock has not started')
    expect(e.getStatus().demoPlaying).toBe(false)

    dead.time = 2
    d.step(16)
    expect(dead.played).toHaveLength(0)
    expect(e.getStatus().scoreText).not.toMatch(/Finished/)
    e.unmount()
  })
})

describe('tempo control', () => {
  it('restarts scheduling at the new rate', () => {
    const clock = new FakeClock()
    const driver = makeDriver(clock)
    const engine = new GameEngine({
      clock,
      requestFrame: driver.requestFrame,
      cancelFrame: driver.cancelFrame,
    })
    mount(engine)
    engine.setSong(SONG)
    engine.setSpeed(50) // 60 BPM: half the song's 120
    expect(engine.startDemo()).toBeNull()

    // At 60bpm a beat lasts a second: after the 2-beat countdown, t=0.2 at
    // t=2.2s, so only the first note has reached its start time. The second
    // note (1 beat later) would need t=0.75.
    clock.time = 2.2
    driver.step(16)
    expect(clock.played).toHaveLength(1)
    engine.unmount()
  })

  it('keeps listening through a speed change', () => {
    const clock = new FakeClock()
    const driver = makeDriver(clock)
    const engine = new GameEngine({
      clock,
      requestFrame: driver.requestFrame,
      cancelFrame: driver.cancelFrame,
    })
    mount(engine)
    engine.setSong(SONG)
    engine.startDemo()
    expect(engine.getStatus().demoPlaying).toBe(true)
    engine.setSpeed(75)
    expect(engine.getStatus().demoPlaying).toBe(true)
    expect(engine.getStatus().scoreText).not.toMatch(/Stopped/)
    engine.unmount()
  })
})
