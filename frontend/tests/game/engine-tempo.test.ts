import { describe, it, expect, vi } from 'vitest'
import { GameEngine } from '../../src/game/engine'
import { rangeFromMeasures } from '../../src/game/loop'
import { midiToFrequency } from '../../src/playback/clock'
import { createSong } from '../../src/songs/model'
import type { Hand, Song } from '../../src/songs/types'
import { FakeClock, makeDriver } from './fakes'

interface SimpleNote {
  midi: number
  startBeat: number
  beats: number
  hand?: Hand
}

/** A 4/4 song at 120 BPM, so a count-in is one bar: 4 beats, 2 s. Beat b is at (b + 4) / 2 s. */
function songOf(notes: SimpleNote[], parts?: { name: string; notes: SimpleNote[] }[]): Song {
  return createSong({
    source: 'midi',
    bpm: 120,
    bpmTrusted: true,
    parts: parts ?? [{ name: 'Melody', notes }],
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

function at(t: number, clock: FakeClock, driver: ReturnType<typeof makeDriver>): void {
  clock.time = t
  driver.step(0)
}

/** Runs frames from `from` to `to` in steps, as a browser would, so pulses are on time. */
function run(
  from: number,
  to: number,
  clock: FakeClock,
  driver: ReturnType<typeof makeDriver>,
  step = 0.02
): void {
  for (let t = from; t <= to + 1e-9; t += step) at(t, clock, driver)
}

/** The review's default: notes 60 to 63 on beats 0 to 3 of a 4/4 song at 120 BPM. */
const ONE_BEAT_NOTES: SimpleNote[] = [
  { midi: 60, startBeat: 0, beats: 1 },
  { midi: 61, startBeat: 1, beats: 1 },
  { midi: 62, startBeat: 2, beats: 1 },
  { midi: 63, startBeat: 3, beats: 1 },
]

/** The song position the engine shows. */
function beatOf(engine: GameEngine): number {
  return (engine as unknown as { t: number }).t
}

interface LapView {
  index: number
  endTime: number | null
  countInBeats: number
  openTime: number
  clock: { timeOf(beat: number): number; beatAt(time: number): number }
}

function strike(midi: number, time: number) {
  return { midi, time, confidence: 0.9, source: 'mic' as const, provisional: false }
}

function progress(finalizedUntil: number) {
  return { finalizedUntil, gap: null }
}

/** The newest lap, and the time of its first note, from its own clock. */
function newest(engine: GameEngine): LapView {
  const lap = laps(engine).at(-1)
  if (!lap) throw new Error('no lap')
  return lap
}
function laps(engine: GameEngine): LapView[] {
  return (engine as unknown as { laps: LapView[] }).laps
}

/** A 2/4 song: a one-bar count-in is two beats, which the short-count-in rule needs. */
function twoFourOf(notes: SimpleNote[], bpm: number): Song {
  return createSong({
    source: 'midi',
    bpm,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 2, denominator: 4 }],
    parts: [{ name: 'Melody', notes }],
  })
}

const NOTES: SimpleNote[] = [
  { midi: 60, startBeat: 0, beats: 1 },
  { midi: 62, startBeat: 1, beats: 1 },
  { midi: 64, startBeat: 2, beats: 1 },
  { midi: 65, startBeat: 3, beats: 1 },
]

describe('practice speed', () => {
  it('validates practice speed', () => {
    const { engine } = setup(songOf(NOTES))
    expect(() => engine.setSpeed(Number.NaN)).toThrow(RangeError)
    expect(() => engine.setSpeed(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    engine.setSpeed(33.4)
    expect(engine.getSpeed()).toBe(33)
    engine.setSpeed(10)
    expect(engine.getSpeed()).toBe(25)
    engine.setSpeed(150)
    expect(engine.getSpeed()).toBe(100)
    expect(engine.getStatus().speed).toBe(100)
  })

  it('changes speed without moving the song', () => {
    const { clock, driver, engine } = setup(songOf(NOTES))
    engine.startPlay()
    at(3.1, clock, driver)
    const before = beatOf(engine)
    engine.setSpeed(50)
    driver.step(0)
    expect(Math.abs(beatOf(engine) - before)).toBeLessThan(1e-9)
    // a judged note keeps its result; a pending note moves with the new speed
    const judged = setup(songOf(ONE_BEAT_NOTES))
    judged.engine.startPlay()
    at(2.0, judged.clock, judged.driver)
    judged.engine.handleEvent(strike(60, 2.0))
    at(2.2, judged.clock, judged.driver)
    judged.engine.setSpeed(50) // beat 1 moves from 2.5 s to 2.8 s
    judged.engine.handleEvent(strike(61, 2.8))
    expect(judged.engine.getRunLog()?.entries.map((e) => [e.midi, e.verdict, e.offsetMs])).toEqual([
      [60, 'hit', 0],
      [61, 'hit', 0],
    ])
  })

  it('keeps earlier laps unchanged', () => {
    const song = songOf(NOTES)
    const { clock, driver, engine } = setup(song)
    const range = rangeFromMeasures(song, 0, 0)
    if (!range) throw new Error('bad range')
    engine.setLoop(range)
    engine.setInputActive(true)
    engine.startPlay()
    at(4.5, clock, driver) // lap 1 starts at 4 s
    at(8.5, clock, driver) // lap 2 starts at 8 s
    // lap 0 has not finished, so it is the first of the laps and ends at 4 s
    const earlier = laps(engine)[0]?.endTime
    expect(earlier).toBeCloseTo(4, 6)
    at(9, clock, driver)
    engine.setSpeed(50)
    expect(laps(engine)[0]?.endTime).toBe(earlier)
    // 1: the newest lap's end follows its new speed
    const endCase = setup(songOf([{ midi: 60, startBeat: 0, beats: 1 }]))
    endCase.engine.setLoop(rangeFromMeasures(songOf([{ midi: 60, startBeat: 0, beats: 1 }]), 0, 0))
    endCase.engine.startPlay()
    at(4.5, endCase.clock, endCase.driver)
    endCase.engine.setSpeed(50)
    const retimed = newest(endCase.engine)
    // at 50% (1 beat a second), beat 4 is (4 - beatAt(4.5)) beats away from 4.5 s
    expect(retimed.endTime).toBeCloseTo(4.5 + (4 - retimed.clock.beatAt(4.5)) / 1, 6)

    // 2: a speed change after a lap's end, with no frame in between, first creates that lap
    const dueCase = setup(songOf([{ midi: 60, startBeat: 0, beats: 1 }]))
    dueCase.engine.setLoop(rangeFromMeasures(songOf([{ midi: 60, startBeat: 0, beats: 1 }]), 0, 0))
    dueCase.engine.startPlay()
    dueCase.clock.time = 4.2
    dueCase.engine.setSpeed(50)
    const due = newest(dueCase.engine)
    expect(due.index).toBe(1)
    // lap 1 began at lap 0's end (4 s), and at 50% its end is 4.2 + (4 - beatAt(4.2)) / 1
    expect(due.endTime).toBeCloseTo(4.2 + (4 - due.clock.beatAt(4.2)) / 1, 6)

    // 3: a lap that heard an event keeps its window when it is slowed and then sped up again
    const heardCase = setup(songOf([{ midi: 60, startBeat: 0, beats: 1 }]))
    heardCase.engine.setLoop(rangeFromMeasures(songOf([{ midi: 60, startBeat: 0, beats: 1 }]), 0, 0))
    heardCase.engine.setInputActive(true)
    heardCase.engine.startPlay()
    at(4.0, heardCase.clock, heardCase.driver)
    heardCase.clock.time = 5.8
    heardCase.engine.handleEvent(strike(60, 5.8))
    heardCase.clock.time = 5.0
    heardCase.engine.setSpeed(50)
    const beforeSpeedUp = newest(heardCase.engine).openTime
    heardCase.clock.time = 5.5
    heardCase.engine.setSpeed(100)
    expect(newest(heardCase.engine).openTime).toBeGreaterThanOrEqual(beforeSpeedUp - 1e-9)
  })

  it('changes listen speed without duplicate notes', () => {
    const { clock, driver, engine } = setup(songOf(NOTES))
    engine.startDemo()
    at(1.9, clock, driver) // note 0 at 2 s is sent
    at(2.3, clock, driver)
    engine.setSpeed(50) // inside the 0.25 s window of note 0
    at(2.4, clock, driver)
    at(6, clock, driver)
    const sent = clock.played.map((p) => `${p.freq}@${p.time.toFixed(6)}`)
    expect(new Set(sent).size).toBe(sent.length)
    expect(clock.played).toHaveLength(NOTES.length)
  })

  it('sends a slowed note once, and places later notes at their new times', () => {
    // Note 60 is sent for 2.0 s. At 1.8 s the speed drops, so its beat moves to 2.6 s, and it
    // is changed again at 2.1 s, before that new time. It must still be sent once.
    const { clock, driver, engine } = setup(songOf(ONE_BEAT_NOTES))
    expect(engine.startDemo()).toBeNull()
    run(0, 1.8, clock, driver)
    clock.time = 1.8
    const releasedBeforeSlow = clock.released
    engine.setSpeed(25)
    expect(clock.released).toBeGreaterThan(releasedBeforeSlow)
    run(1.82, 2.1, clock, driver)
    clock.time = 2.1
    const releasedBeforeFast = clock.released
    engine.setSpeed(30)
    expect(clock.released).toBeGreaterThan(releasedBeforeFast)
    run(2.12, 4.5, clock, driver)
    const sixty = clock.played.filter((p) => Math.abs(p.freq - midiToFrequency(60)) < 1e-6)
    expect(sixty).toHaveLength(1)
    // Note 61 starts at beat 1: beat -0.25 at 2.1 s, at 30% (0.6 beats a second), so 4.183 s.
    const sixtyOne = clock.played.find((p) => Math.abs(p.freq - midiToFrequency(61)) < 1e-6)
    expect(sixtyOne?.time).toBeCloseTo(2.1 + 1.25 / 0.6, 3)
  })

  it('forgets scheduled notes when Listen restarts', () => {
    // Note 60 is sent in the first session. A new session plays it again, once.
    const { clock, driver, engine } = setup(songOf(ONE_BEAT_NOTES))
    expect(engine.startDemo()).toBeNull()
    run(0, 1.8, clock, driver)
    engine.stopDemo()
    clock.time = 1.8
    expect(engine.startDemo()).toBeNull()
    clock.time = 1.85
    engine.setSpeed(90)
    run(1.86, 9, clock, driver)
    const sixty = clock.played.filter((p) => Math.abs(p.freq - midiToFrequency(60)) < 1e-6)
    expect(sixty).toHaveLength(2)
  })

  it('changes accompaniment speed without duplicate notes', () => {
    const song = songOf([], [
      { name: 'Right', notes: [{ midi: 64, startBeat: 1, beats: 1, hand: 'right' }, { midi: 66, startBeat: 2, beats: 1, hand: 'right' }] },
      { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
    ])
    const { clock, driver, engine } = setup(song)
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.setOtherNotes('play')
    engine.startPlay()
    at(2.6, clock, driver)
    engine.setSpeed(50)
    at(2.7, clock, driver)
    at(8, clock, driver)
    const sent = clock.played.map((p) => `${p.freq}@${p.time.toFixed(6)}`)
    expect(new Set(sent).size).toBe(sent.length)
    expect(clock.played.length).toBeGreaterThan(0)
  })

  it('releases and re-sends accompaniment once per note after a speed change', () => {
    // Right hand (accompaniment): 64 is held for beats 0 to 4, and 66 starts on beat 3.
    const song = songOf([], [
      { name: 'Right', notes: [{ midi: 64, startBeat: 0, beats: 4, hand: 'right' }, { midi: 66, startBeat: 3, beats: 1, hand: 'right' }] },
      { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
    ])
    const { clock, driver, engine } = setup(song)
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.setOtherNotes('play')
    engine.startPlay()
    run(0, 3.6, clock, driver)
    const released = clock.released
    engine.setSpeed(50)
    expect(clock.released).toBeGreaterThan(released)
    run(3.62, 12, clock, driver)
    const count = (midi: number) =>
      clock.played.filter((p) => Math.abs(p.freq - midiToFrequency(midi)) < 1e-6).length
    expect(count(64)).toBe(1)
    expect(count(66)).toBe(1)
  })

  it('uses the new speed for the next lap\'s window', () => {
    // 2/4 at 240 BPM: 16 one-beat notes. Lap 0 starts at 50%, then 100% at 1 s, so it ends at 5 s,
    // and lap 1's first note is at 5.5 s. A strike there must count in lap 1.
    const notes: SimpleNote[] = Array.from({ length: 16 }, (_, i) => ({
      midi: 60 + i,
      startBeat: i,
      beats: 1,
    }))
    const song = twoFourOf(notes, 240)
    const { clock, driver, engine } = setup(song)
    const range = rangeFromMeasures(song, 0, 7)
    if (!range) throw new Error('bad range')
    engine.setLoop(range)
    engine.setSpeed(50)
    engine.setInputActive(true)
    engine.startPlay()
    at(1.0, clock, driver)
    engine.setSpeed(100)
    at(5.01, clock, driver)
    at(5.5, clock, driver)
    engine.handleEvent({ midi: 60, time: 5.5, confidence: 0.9, source: 'mic', provisional: false })
    expect(engine.getRunLog()?.entries.map((e) => [e.verdict, e.lap])).toEqual([['hit', 1]])
  })

  it('keeps the midpoint when speed changes in a short count-in', () => {
    // 2/4 at 240 BPM: a count-in is 0.5 s, so a lap's window splits the gap to the last lap.
    const notes: SimpleNote[] = [0, 1, 2, 3].map((b) => ({ midi: 60, startBeat: b, beats: 1 }))
    const song = twoFourOf(notes, 240)
    const { clock, driver, engine } = setup(song)
    const range = rangeFromMeasures(song, 0, 1)
    if (!range) throw new Error('bad range')
    engine.setLoop(range)
    engine.startPlay()
    at(1.51, clock, driver) // lap 1 starts at 1.5 s; its first note is at 2.0 s
    const open = () => (engine as unknown as { laps: { openTime: number }[] }).laps.at(-1)?.openTime
    // lap 0's last note is at 1.25 s, so the window opens at the midpoint, 1.625 s
    expect(open()).toBeCloseTo(1.625, 3)
    engine.setSpeed(99)
    expect(open()).toBeGreaterThan(1.62)
    expect(open()).toBeLessThan(1.64)
  })

  it('separates manual and automatic speed changes', () => {
    // One note on beat 0 of a 4/4 song. At 50% the count-in is 4 s, so each lap is 8 s, and its note is 4 s in.
    const song = songOf([{ midi: 60, startBeat: 0, beats: 1 }])
    const { clock, driver, engine } = setup(song)
    const range = rangeFromMeasures(song, 0, 0)
    if (!range) throw new Error('bad range')
    engine.setLoop(range, { cleanLaps: 2, stepPercent: 5, maxPercent: 100 })
    engine.setSpeed(50)
    engine.setInputActive(true)
    engine.startPlay()
    // lap 0 is clean: 1 of 2
    engine.handleEvent(strike(60, 4.0))
    const end0 = newest(engine).endTime ?? 0
    at(end0 + 0.5, clock, driver)
    engine.handleProgress(progress(end0 + 0.5))
    expect(engine.getSpeed()).toBe(50)
    // a change by hand resets the count, so lap 1 (clean) is 1 of 2 again, and does not raise the speed
    engine.setSpeed(60)
    engine.handleEvent(strike(60, newest(engine).clock.timeOf(0)))
    const end1 = newest(engine).endTime ?? 0
    at(end1 + 0.01, clock, driver)
    engine.handleProgress(progress(end1 + 0.5))
    expect(engine.getSpeed()).toBe(60)
    // lap 2 is the second clean lap: the speed goes up
    engine.handleEvent(strike(60, newest(engine).clock.timeOf(0)))
    const end2 = newest(engine).endTime ?? 0
    at(end2 + 0.01, clock, driver)
    engine.handleProgress(progress(end2 + 0.5))
    expect(engine.getSpeed()).toBe(65)
  })

  it('does not reset the ramp count when the ramp changes the speed', () => {
    // A ramp of one clean lap raises the speed after each clean lap, so two clean laps raise it twice.
    const song = songOf([{ midi: 60, startBeat: 0, beats: 1 }])
    const { clock, driver, engine } = setup(song)
    engine.setLoop(rangeFromMeasures(song, 0, 0), { cleanLaps: 1, stepPercent: 5, maxPercent: 100 })
    engine.setSpeed(50)
    engine.setInputActive(true)
    engine.startPlay()
    engine.handleEvent(strike(60, 4.0))
    const end0 = newest(engine).endTime ?? 0
    at(end0 + 0.5, clock, driver)
    engine.handleProgress(progress(end0 + 0.5))
    expect(engine.getSpeed()).toBe(55)
    engine.handleEvent(strike(60, newest(engine).clock.timeOf(0)))
    const end1 = newest(engine).endTime ?? 0
    at(end1 + 0.01, clock, driver)
    engine.handleProgress(progress(end1 + 0.5))
    expect(engine.getSpeed()).toBe(60)
  })
})

describe('one count-in rule', () => {
  it('uses one count-in rule everywhere', () => {
    const song = songOf(NOTES)
    const { clock, driver, engine } = setup(song)
    engine.startPlay()
    expect(beatOf(engine)).toBeCloseTo(-4, 9)
    expect(laps(engine)[0]?.countInBeats).toBe(4)
    // a speed change during the count-in keeps its length in beats
    at(0.5, clock, driver)
    engine.setSpeed(50)
    expect(laps(engine)[0]?.countInBeats).toBe(4)
    engine.stopPlay()

    engine.startDemo()
    expect(beatOf(engine)).toBeCloseTo(-4, 9)
  })
})

describe('metronome', () => {
  it('runs the metronome only with a steady clock', () => {
    const { clock, driver, engine } = setup(songOf(NOTES), 'wait')
    engine.setMetronome('click')
    engine.startPlay()
    at(5, clock, driver)
    expect(clock.clicks).toHaveLength(0)

    const timed = setup(songOf(NOTES), 'timed')
    timed.engine.setMetronome('click')
    timed.engine.startPlay()
    run(0, 5, timed.clock, timed.driver)
    expect(timed.clock.clicks.length).toBeGreaterThan(0)
    // Listen keeps a steady clock, so its clicks and light run, even when Wait mode is selected
    const listen = setup(songOf(ONE_BEAT_NOTES), 'wait')
    const lamp = document.createElement('span')
    listen.engine.setBeatLamp(lamp)
    listen.engine.setMetronome('click')
    const lampSet = vi.spyOn(lamp, 'setAttribute')
    expect(listen.engine.startDemo()).toBeNull()
    run(0, 3, listen.clock, listen.driver)
    expect(listen.clock.clicks.length).toBeGreaterThan(0)
    expect(lampSet.mock.calls.some((c) => c[0] === 'data-on' && c[1] === 'true')).toBe(true)
  })

  it('does not repeat a pulse', () => {
    const { clock, driver, engine } = setup(songOf(NOTES))
    engine.setMetronome('click')
    engine.startPlay()
    run(0, 3.5, clock, driver)
    engine.setSpeed(50)
    run(3.52, 3.6, clock, driver)
    engine.setMetronome('off')
    engine.setMetronome('click')
    run(3.62, 9, clock, driver)
    const times = clock.clicks.map((c) => c.time)
    expect(new Set(times.map((t) => t.toFixed(6))).size).toBe(times.length)
    expect([...times].sort((a, b) => a - b)).toEqual(times)

    // A speed change just after a click sends nothing again, in Play and in Listen.
    const play = setup(songOf(ONE_BEAT_NOTES))
    play.engine.setMetronome('click')
    play.engine.startPlay()
    run(0, 0.45, play.clock, play.driver)
    const playBefore = play.clock.clicks.length
    play.engine.setSpeed(90)
    run(0.46, 0.7, play.clock, play.driver)
    expect(play.clock.clicks.length).toBe(playBefore)

    const listen = setup(songOf(ONE_BEAT_NOTES))
    listen.engine.setMetronome('click')
    expect(listen.engine.startDemo()).toBeNull()
    run(0, 0.45, listen.clock, listen.driver)
    const listenBefore = listen.clock.clicks.length
    listen.engine.setSpeed(90)
    run(0.46, 0.7, listen.clock, listen.driver)
    expect(listen.clock.clicks.length).toBe(listenBefore)

    // Turning clicks off and on again, just after a click, sends nothing twice.
    const toggle = setup(songOf(ONE_BEAT_NOTES))
    toggle.engine.setMetronome('click')
    toggle.engine.startPlay()
    run(0, 0.45, toggle.clock, toggle.driver)
    const toggleBefore = toggle.clock.clicks.length
    toggle.engine.setMetronome('visual')
    toggle.engine.setMetronome('click')
    run(0.46, 0.55, toggle.clock, toggle.driver)
    expect(toggle.clock.clicks.length).toBe(toggleBefore)
  })

  it('clicks the first count-in pulse of every lap', () => {
    // Lap 1 starts at 4 s with a 4-beat count-in, so its first (accented) click is at 4 s.
    // This must hold whatever the frame times are.
    for (const step of [0.007, 0.0167, 0.033]) {
      const song = songOf(ONE_BEAT_NOTES)
      const { clock, driver, engine } = setup(song)
      const range = rangeFromMeasures(song, 0, 0)
      if (!range) throw new Error('bad range')
      engine.setLoop(range)
      engine.setMetronome('click')
      engine.startPlay()
      run(0, 4.45, clock, driver, step)
      const first = clock.clicks.filter((c) => c.time >= 3.95 && c.time <= 4.06)
      expect(first, `step ${step}`).toHaveLength(1)
      expect(first[0]?.accent, `step ${step}`).toBe(true)
    }
  })

  it('updates and clears the beat lamp efficiently', () => {
    const { clock, driver, engine } = setup(songOf(NOTES))
    const lamp = document.createElement('span')
    engine.setBeatLamp(lamp)
    engine.setMetronome('visual')
    engine.startPlay()
    const set = vi.spyOn(lamp, 'setAttribute')
    for (let i = 0; i < 200; i++) at(2 + i * 0.01, clock, driver)
    // the lamp is only written when its state changes: a few times per beat, not on every frame
    expect(set.mock.calls.length).toBeLessThan(200)
    expect(set.mock.calls.length).toBeGreaterThan(0)
    engine.stopPlay()
    expect(lamp.getAttribute('data-on')).toBe('false')
    set.mockClear()
    at(9, clock, driver)
    expect(set).not.toHaveBeenCalled()

    // A speed change just after a pulse keeps the light on for its full time.
    const sped = setup(songOf(ONE_BEAT_NOTES))
    const sendLamp = document.createElement('span')
    sped.engine.setBeatLamp(sendLamp)
    sped.engine.setMetronome('visual')
    sped.engine.startPlay()
    run(0, 0.53, sped.clock, sped.driver)
    expect(sendLamp.getAttribute('data-on')).toBe('true')
    sped.engine.setSpeed(90)
    at(0.54, sped.clock, sped.driver)
    expect(sendLamp.getAttribute('data-on')).toBe('true')
    // Stop, Abort and the end of a run each clear the light before another frame
    for (const ending of ['stop', 'abort', 'end'] as const) {
      const run1 = setup(songOf(ONE_BEAT_NOTES))
      const light = document.createElement('span')
      run1.engine.setBeatLamp(light)
      run1.engine.setMetronome('visual')
      run1.engine.startPlay()
      run(0, 0.53, run1.clock, run1.driver)
      expect(light.getAttribute('data-on'), ending).toBe('true')
      if (ending === 'stop') run1.engine.stopPlay()
      if (ending === 'abort') run1.engine.abortRun('Stopped')
      if (ending === 'end') at(30, run1.clock, run1.driver)
      expect(light.getAttribute('data-on'), ending).toBe('false')
    }
    // replacing the lamp turns the old one off straight away
    const old = setup(songOf(ONE_BEAT_NOTES))
    const first = document.createElement('span')
    old.engine.setBeatLamp(first)
    old.engine.setMetronome('visual')
    old.engine.startPlay()
    run(0, 0.53, old.clock, old.driver)
    expect(first.getAttribute('data-on')).toBe('true')
    old.engine.setBeatLamp(document.createElement('span'))
    expect(first.getAttribute('data-on')).toBe('false')
  })
})
