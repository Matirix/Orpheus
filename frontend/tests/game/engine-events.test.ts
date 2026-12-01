import { describe, it, expect, vi, afterEach } from 'vitest'
import { GameEngine, type GameNote, type RunLog } from '../../src/game/engine'
import type { DetectionProgress, NoteOnEvent } from '../../src/audio/events'
import type { Diagnostics } from '../../src/audio/detector'
import { EMPTY_DIAGNOSTICS } from '../../src/audio/detector'
import { FakeClock, makeDriver } from './fakes'
import { twoFourSong as testSong } from './fakes'

type Notes = { midi: number; startBeat: number; beats: number }[]

/** 120 BPM: beat b is played at audio time 1 + b / 2 after the count-in starts at 0. */
function setup(notes: Notes, mode: 'timed' | 'wait' = 'timed') {
  const clock = new FakeClock()
  const driver = makeDriver(clock)
  const engine = new GameEngine({
    clock,
    requestFrame: driver.requestFrame,
    cancelFrame: driver.cancelFrame,
  })
  engine.setSong(testSong(notes))
  engine.setMode(mode)
  const keyboard = document.createElement('div')
  const falling = document.createElement('canvas')
  const staff = document.createElement('canvas')
  vi.spyOn(falling, 'getContext').mockReturnValue(null)
  vi.spyOn(staff, 'getContext').mockReturnValue(null)
  engine.mount(keyboard, falling, staff, 1200)
  return { clock, driver, engine, keyboard }
}

function mic(midi: number, time: number, confidence = 0.9): NoteOnEvent {
  return { midi, time, confidence, source: 'mic', provisional: false }
}

function progress(finalizedUntil: number, gap: DetectionProgress['gap'] = null): DetectionProgress {
  return { finalizedUntil, gap }
}

/** The engine's notes. Tests read them only to check the visual flags. */
function notesOf(engine: GameEngine): GameNote[] {
  return (engine as unknown as { notes: GameNote[] }).notes
}

function lastLogOf(engine: GameEngine): RunLog | null {
  return engine.getRunLog()
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('song time and arrival', () => {
  it('does not lose song time during a frame stall', () => {
    // beat 2 is expected at 2.0 s; the second note is pressed after a 2-second stall
    const { clock, driver, engine } = setup([
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 62, startBeat: 2, beats: 1 },
    ])
    engine.setInputActive(true)
    engine.startPlay()
    driver.step(16)
    driver.step(2000)
    expect(clock.now()).toBeCloseTo(2.016, 3)
    engine.handleEvent(mic(62, 2.0))
    expect(engine.getStatus().scoreText).toBe('Hit 1 / 2')
  })

  it('scores by played time, not arrival time', () => {
    const { clock, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 3 // the event arrives two seconds after the note was played
    engine.handleEvent(mic(60, 1.0))
    expect(engine.getStatus().scoreText).toBe('Done! 1 / 1 notes (100%)')
    expect(lastLogOf(engine)?.entries[0]?.verdict).toBe('hit')
  })

  it('scores repeated notes without a release', () => {
    const { clock, driver, engine } = setup([
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 60, startBeat: 1, beats: 1 },
    ])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1.0
    engine.handleEvent(mic(60, 1.0))
    clock.time = 1.5
    engine.handleEvent(mic(60, 1.5))
    driver.step(1500) // the song ends at beat 2, which is 3.0 s
    expect(engine.getStatus().playRunning).toBe(false)
    expect(lastLogOf(engine)?.entries.map((e) => e.verdict)).toEqual(['hit', 'hit'])
  })

  it('waits for detection before marking a miss', () => {
    const { clock, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 5 // the clock is far past the window, but detection has not caught up
    engine.handleProgress(progress(1.2))
    expect(engine.getStatus().playRunning).toBe(true)
    expect(lastLogOf(engine)?.entries).toEqual([])
    engine.handleProgress(progress(1.31))
    expect(engine.getStatus().playRunning).toBe(false)
    expect(lastLogOf(engine)?.entries.map((e) => e.verdict)).toEqual(['missed'])
  })

  it('does not blame the player for skipped audio', () => {
    const { clock, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1.5
    // the gap and the progress that finalizes the note arrive together
    engine.handleProgress(progress(1.35, { from: 0.9, to: 1.25 }))
    expect(lastLogOf(engine)?.entries.map((e) => e.verdict)).toEqual(['unknown'])
    expect(engine.getStatus().scoreText).toBe('Done! 0 / 1 notes (0%)')
  })

  it('applies the input offset consistently', () => {
    const { engine } = setup([
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 62, startBeat: 1, beats: 1 },
    ])
    engine.setInputActive(true)
    engine.setInputOffset(100)
    engine.startPlay()
    // mic strikes are 100 ms later than the sound that reached the detector
    engine.handleEvent(mic(60, 1.1))
    // keyboard presses are not corrected
    engine.handleEvent({ midi: 62, time: 1.5, confidence: 1, source: 'keyboard', provisional: false })
    expect(lastLogOf(engine)?.entries.map((e) => e.offsetMs)).toEqual([0, 0])
    expect(lastLogOf(engine)?.timingReliable).toBe(true)
  })

  it('reports timing as reliable only after calibration in Timed mode', () => {
    const { engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.startPlay()
    expect(lastLogOf(engine)?.timingReliable).toBe(false)
    engine.stopPlay()
    engine.setInputOffset(0)
    engine.startPlay()
    engine.stopPlay()
    expect(lastLogOf(engine)?.timingReliable).toBe(true)
    engine.setMode('wait')
    engine.startPlay()
    engine.stopPlay()
    expect(lastLogOf(engine)?.timingReliable).toBe(false)
  })
})

describe('provisional and detected notes', () => {
  it('treats provisional notes as visual only', () => {
    const { clock, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1
    engine.handleEvent({ midi: 60, time: 1, confidence: 0.4, source: 'expected', provisional: true })
    expect(notesOf(engine)[0]?.provisional).toBe(true)
    expect(notesOf(engine)[0]?.state).toBe(0)
    expect(engine.getStatus().scoreText).toBe('Get ready...')
    expect(lastLogOf(engine)?.entries).toEqual([])

    // a confirmed strike clears the highlight and scores
    engine.handleEvent(mic(60, 1.02))
    expect(notesOf(engine)[0]?.provisional).toBe(false)
    expect(lastLogOf(engine)?.entries.map((e) => e.verdict)).toEqual(['hit'])
  })

  it('clears a provisional highlight after 1.5 seconds', () => {
    const { clock, driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 4 }])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1
    engine.handleEvent({ midi: 60, time: 1, confidence: 0.4, source: 'expected', provisional: true })
    driver.step(1400)
    expect(notesOf(engine)[0]?.provisional).toBe(true)
    driver.step(200)
    expect(notesOf(engine)[0]?.provisional).toBe(false)
  })

  it('uses detected pitches only for lights', () => {
    const { driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    engine.setDetected(new Set([60]))
    for (let i = 0; i < 20; i++) driver.step(100)
    expect(engine.getStatus().scoreText).toBe('Hit 0 / 1')
    expect(lastLogOf(engine)?.entries).toEqual([])
  })

  it('sends one event per on-screen press', () => {
    const { clock, engine, keyboard } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.startPlay()
    clock.time = 1
    const key = keyboard.querySelector('.key[title="C4"]') as HTMLElement
    key.dispatchEvent(new Event('pointerdown'))
    key.dispatchEvent(new Event('pointerdown')) // still held: no second event
    const entries = engine.getRunLog()?.entries ?? []
    expect(entries.map((e) => e.verdict)).toEqual(['hit'])
  })
})

describe('run ends and expected pitches', () => {
  it('reports each run once', () => {
    const { clock, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    const logs: RunLog[] = []
    engine.onRunEnd((log) => logs.push(log))

    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1.5
    engine.handleEvent(mic(60, 1))
    engine.handleEvent(mic(60, 1.05)) // the run already ended: no more logs
    expect(logs).toHaveLength(1)
    expect(logs[0]?.completed).toBe(true)

    engine.startPlay()
    engine.stopPlay()
    engine.stopPlay()
    expect(logs).toHaveLength(2)
    expect(logs[1]?.completed).toBe(false)

    engine.startPlay()
    engine.abortRun('Stopped by the test')
    expect(logs).toHaveLength(3)
    expect(logs[2]?.completed).toBe(false)
    expect(engine.getStatus().scoreText).toBe('Stopped by the test')
  })

  it('does not add misses when a run is aborted', () => {
    const { clock, driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 10 // long past the window, so a miss would show if abort judged notes
    engine.abortRun('Paused')
    driver.step(16)
    expect(lastLogOf(engine)?.entries).toEqual([])
    expect(lastLogOf(engine)?.completed).toBe(false)
  })

  it('publishes expected pitches only when they change', () => {
    const { clock, driver, engine } = setup([
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 62, startBeat: 1, beats: 1 },
    ])
    engine.setInputActive(true)
    const calls: number[][] = []
    engine.onExpected((midis) => calls.push([...midis]))
    engine.startPlay()
    driver.step(16)
    clock.time = 0.7
    driver.step(16)
    clock.time = 0.8
    driver.step(16)
    clock.time = 1.2
    driver.step(16)
    expect(calls).toEqual([[], [60], [60, 62]])
    engine.stopPlay()
    expect(calls.at(-1)).toEqual([])
  })
})

describe('diagnostics', () => {
  it('updates diagnostics during silence without per-frame React work', () => {
    const { driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const emits = vi.fn()
    engine.subscribe(emits)

    const diag: Diagnostics = { ...EMPTY_DIAGNOSTICS, chunkCount: 0 }
    // One second of silence: a worklet chunk every 10 ms.
    for (let i = 0; i < 100; i++) {
      now = i * 10
      engine.setDiagnostics({ ...diag, chunkCount: i })
      driver.step(10)
    }
    expect(emits.mock.calls.length).toBeLessThanOrEqual(4)
    expect(emits.mock.calls.length).toBeGreaterThan(0)
  })
})

describe('wait mode', () => {
  it('does not limit wait mode to the song tempo', () => {
    // four quarter notes at 120 BPM would take 2 s; the player goes faster, with no frames between
    const { clock, engine } = setup(
      [0, 1, 2, 3].map((b, i) => ({ midi: 60 + i, startBeat: b, beats: 1 })),
      'wait'
    )
    engine.startPlay()
    for (let i = 0; i < 4; i++) {
      clock.time = 0.1 * (i + 1)
      engine.handleEvent(mic(60 + i, clock.time))
    }
    expect(engine.getStatus().playRunning).toBe(false)
    expect(engine.getStatus().scoreText).toBe('Done! 4 / 4 notes (100%)')
  })

  it('shows a reset chord note as pending', () => {
    const { clock, engine } = setup(
      [
        { midi: 60, startBeat: 0, beats: 1 },
        { midi: 64, startBeat: 0, beats: 1 },
      ],
      'wait'
    )
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 0.1
    engine.handleEvent(mic(60, 0))
    expect(notesOf(engine)[0]?.state).toBe(1)
    // the second note comes more than 3 s after the first: the first is pending again
    clock.time = 4
    engine.handleEvent(mic(64, 4))
    expect(notesOf(engine)[0]?.state).toBe(0)
    expect(notesOf(engine)[1]?.state).toBe(1)
  })

  it('keeps wait-mode judging independent of animation', () => {
    // the same strikes, judged at 60 FPS and at 10 FPS
    const outcomes = [16, 100].map((frameMs) => {
      const { clock, driver, engine } = setup(
        [0, 1, 2].map((b) => ({ midi: 60 + b, startBeat: b, beats: 1 })),
        'wait'
      )
      engine.setInputActive(true)
      engine.startPlay()
      for (let i = 0; i < 5; i++) driver.step(frameMs)
      for (let i = 0; i < 3; i++) {
        clock.time = 2 + i
        engine.handleEvent(mic(60 + i, 2 + i))
        driver.step(frameMs)
      }
      return engine.getRunLog()?.entries.map((e) => [e.verdict, e.noteId, e.beat])
    })
    expect(outcomes[0]).toEqual(outcomes[1])
    expect(outcomes[0]).toHaveLength(3)
  })

  it('updates expected pitches immediately', () => {
    const { clock, engine } = setup(
      [
        { midi: 60, startBeat: 0, beats: 1 },
        { midi: 64, startBeat: 0, beats: 1 },
        { midi: 67, startBeat: 1, beats: 1 },
      ],
      'wait'
    )
    const calls: number[][] = []
    engine.onExpected((m) => calls.push([...m]))
    engine.startPlay()
    clock.time = 0.1
    engine.handleEvent(mic(60, 0.1))
    engine.handleEvent(mic(64, 0.1))
    // the chord completed inside those calls, so the next group is already published
    expect(calls.at(-1)).toEqual([67])
  })

  it('starts at the first playable note', () => {
    const { clock, engine } = setup([{ midi: 60, startBeat: 2, beats: 1 }], 'wait')
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 0.5
    engine.handleEvent(mic(60, 0.5))
    expect(engine.getRunLog()?.entries.map((e) => e.verdict)).toEqual(['hit'])
    expect(engine.getStatus().scoreText).toBe('Done! 1 / 1 notes (100%)')
  })

  it('does not start an empty song', () => {
    const { engine } = setup([], 'wait')
    engine.startPlay()
    expect(engine.getStatus().playRunning).toBe(false)
    expect(engine.getStatus().scoreText).toBe('No notes to play.')
  })
})

describe('wait mode display', () => {
  it('eases toward the next note in frame time, capped at 0.1 s a frame', () => {
    const { driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }], 'wait')
    engine.startPlay()
    const position = () => (engine as unknown as { t: number }).t
    expect(position()).toBe(-1) // one beat before the first note
    driver.step(100) // the first frame has no earlier frame to measure from
    expect(position()).toBe(-1)
    driver.step(100)
    expect(position()).toBeCloseTo(-1 + (1 - Math.exp(-1.25)), 3)
    // a long stall moves the display by at most the capped step, never past the note
    driver.step(5000)
    // 0.1 s of easing from -0.2865 leaves exp(-2.5) of the distance to 0
    expect(position()).toBeCloseTo(-Math.exp(-2.5), 3)
  })
})

describe('uncertain and extra notes', () => {
  const modes = ['timed', 'wait'] as const

  it.each(modes)('uses confidence only for unmatched notes (%s)', (mode) => {
    // a second note keeps the run going after the first is played
    const { clock, engine } = setup(
      [
        { midi: 60, startBeat: 0, beats: 1 },
        { midi: 64, startBeat: 1, beats: 1 },
      ],
      mode
    )
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1
    // a low-confidence strike that matches the expected note still counts
    engine.handleEvent(mic(60, 1, 0.3))
    // an unmatched low-confidence strike is unsure, not extra
    engine.handleEvent(mic(62, 1.02, 0.3))
    expect(engine.getRunLog()?.entries.map((e) => e.verdict)).toEqual(['hit', 'unsure'])
  })

  it.each(modes)('does not punish uncertain notes (%s)', (mode) => {
    const { clock, engine } = setup(
      [
        { midi: 60, startBeat: 0, beats: 1 },
        { midi: 62, startBeat: 1, beats: 1 },
      ],
      mode
    )
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1
    engine.handleEvent(mic(60, 1))
    // the octave above the note just played is a likely harmonic
    engine.handleEvent(mic(72, 1.05, 0.9))
    expect(engine.getRunLog()?.entries.map((e) => e.verdict)).toEqual(['hit', 'unsure'])
    expect(engine.getStatus().scoreText).not.toMatch(/extra/)
    // the uncertain strike did not reset or advance anything
    clock.time = 1.5
    engine.handleEvent(mic(62, 1.5))
    expect(engine.getRunLog()?.entries.map((e) => e.verdict)).toEqual(['hit', 'unsure', 'hit'])
  })

  it('shows extra notes separately from accuracy', () => {
    const { clock, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1
    engine.handleEvent(mic(60, 1))
    engine.handleEvent(mic(65, 1.02, 0.95))
    engine.handleEvent(mic(66, 1.03, 0.95))
    clock.time = 3
    engine.handleEvent(mic(70, 3, 0.95)) // ends the run with the same percentage
    expect(engine.getStatus().scoreText).toBe('Done! 1 / 1 notes (100%) · 3 extra')
  })

  it('reports 1 correct and 87 extra when all 88 keys are pressed in a one-note song', () => {
    const { clock, engine, keyboard } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    // Only the whole piano has 88 keys; by default the keys show the song's range.
    engine.setFullKeyboard(true)
    engine.startPlay()
    clock.time = 1
    for (const key of Array.from(keyboard.querySelectorAll<HTMLElement>('.key'))) {
      key.dispatchEvent(new Event('pointerdown'))
    }
    const verdicts = engine.getRunLog()?.entries.map((e) => e.verdict) ?? []
    expect(verdicts.filter((v) => v === 'hit')).toHaveLength(1)
    expect(verdicts.filter((v) => v === 'extra')).toHaveLength(87)
    expect(engine.getStatus().scoreText).toBe('Hit 1 / 1 · 87 extra')
  })
})

describe('tempo changes during the count-in', () => {
  it('moves the opening time with the tempo', () => {
    // Speeds are a percentage of the song's 120 BPM, limited to 25-100%.
    // Faster: at 50% the first note (beat 0) is at 2.0 s; at 100% it moves to about 1.05 s,
    // so a strike at 1.05 s must count even though it is before the old opening time.
    const faster = setup([
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 62, startBeat: 8, beats: 1 },
    ])
    faster.engine.setSpeed(50)
    faster.engine.setInputActive(true)
    faster.engine.startPlay()
    faster.clock.time = 0.1
    faster.engine.setSpeed(100)
    faster.clock.time = 1.05
    faster.engine.handleEvent(mic(60, 1.05))
    expect(faster.engine.getRunLog()?.entries.map((e) => e.verdict)).toEqual(['hit'])

    // Slower: at 100% the first note is at 1.0 s; at 50% it moves to 2.0 s, so an
    // early strike at 1.0 s is not a player's note.
    const slower = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    slower.engine.setInputActive(true)
    slower.engine.startPlay()
    slower.clock.time = 0.1
    slower.engine.setSpeed(50)
    slower.clock.time = 1
    slower.engine.handleEvent(mic(65, 1))
    expect(slower.engine.getRunLog()?.entries).toEqual([])
  })
})

describe('wait mode follows the judge', () => {
  it('keeps the display on the last group', () => {
    const { driver, engine } = setup(
      [0, 1, 2, 3].map((b) => ({ midi: 60 + b, startBeat: b, beats: 1 })),
      'wait'
    )
    engine.startPlay()
    for (let b = 0; b < 4; b++) {
      engine.handleEvent(mic(60 + b, 0.1 * (b + 1)))
    }
    expect(engine.getStatus().playRunning).toBe(false)
    for (let i = 0; i < 50; i++) driver.step(16)
    expect((engine as unknown as { t: number }).t).toBe(3)
  })

  it("uses the judge's group for nearly simultaneous notes", () => {
    const notes = [
      { midi: 60, startBeat: 0, beats: 1 },
      { midi: 64, startBeat: 0.0005, beats: 1 },
    ]
    // a provisional 64 highlights the second note of the group
    const highlight = setup(notes, 'wait')
    highlight.engine.setInputActive(true)
    highlight.engine.startPlay()
    highlight.clock.time = 0.2
    highlight.engine.handleEvent({ midi: 64, time: 0.2, confidence: 0.4, source: 'expected', provisional: true })
    expect((highlight.engine as unknown as { notes: { provisional: boolean }[] }).notes[1]?.provisional).toBe(true)

    // an extra note after the first note of the group is logged at the group's beat
    const extra = setup(notes, 'wait')
    extra.engine.setInputActive(true)
    extra.engine.startPlay()
    extra.engine.handleEvent(mic(60, 0.2))
    extra.engine.handleEvent(mic(71, 0.5))
    // 60 alone does not finish the group, so the only entry is the extra 71
    const entries = extra.engine.getRunLog()?.entries.map((e) => [e.verdict, e.beat])
    expect(entries).toEqual([['extra', 0]])
  })
})

describe('engine rules', () => {
  it('applies the input offset to progress and gaps', () => {
    // each case: a fresh run with the mic on and a 100 ms offset; the note is expected at 1.0 s
    const run = () => {
      const r = setup([{ midi: 60, startBeat: 0, beats: 1 }])
      r.engine.setInputOffset(100)
      r.engine.setInputActive(true)
      r.engine.startPlay()
      r.clock.time = 1.5
      return r.engine
    }
    // corrected progress is 1.25 s: the note is not final yet
    const early = run()
    early.handleProgress(progress(1.35))
    expect(lastLogOf(early)?.entries).toEqual([])
    early.handleProgress(progress(1.41))
    expect(lastLogOf(early)?.entries.map((e) => e.verdict)).toEqual(['missed'])

    // a gap that is inside the window only after correction makes the note unknown
    const inside = run()
    inside.handleProgress(progress(1.41, { from: 1.32, to: 1.38 }))
    expect(lastLogOf(inside)?.entries.map((e) => e.verdict)).toEqual(['unknown'])

    // a gap that is outside the window only after correction does not
    const outside = run()
    outside.handleProgress(progress(1.41, { from: 0.72, to: 0.78 }))
    expect(lastLogOf(outside)?.entries.map((e) => e.verdict)).toEqual(['missed'])
  })

  it('ignores older progress', () => {
    const { engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    engine.setInputActive(true)
    engine.startPlay()
    engine.handleProgress(progress(1.2))
    // an older progress message, with a gap, is ignored entirely
    engine.handleProgress(progress(0.5, { from: 0.9, to: 1.1 }))
    engine.handleProgress(progress(1.31))
    expect(lastLogOf(engine)?.entries.map((e) => e.verdict)).toEqual(['missed'])
  })

  it('ignores strikes before the run opens', () => {
    // Timed: the opening time is the note's expected time minus 0.3 s
    const timed = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    timed.engine.setInputActive(true)
    timed.engine.startPlay()
    timed.clock.time = 0.5
    timed.engine.handleEvent(mic(65, 0.5))
    expect(lastLogOf(timed.engine)?.entries).toEqual([])

    // Wait: a strike up to 0.15 s before the start counts; earlier ones do not
    const onTime = setup([{ midi: 60, startBeat: 0, beats: 1 }], 'wait')
    onTime.clock.time = 1
    onTime.engine.startPlay()
    onTime.engine.handleEvent(mic(60, 0.9))
    expect(lastLogOf(onTime.engine)?.entries.map((e) => e.verdict)).toEqual(['hit'])

    const tooEarly = setup([{ midi: 60, startBeat: 0, beats: 1 }], 'wait')
    tooEarly.clock.time = 1
    tooEarly.engine.startPlay()
    tooEarly.engine.handleEvent(mic(60, 0.8))
    expect(lastLogOf(tooEarly.engine)?.entries).toEqual([])
    expect(tooEarly.engine.getStatus().playRunning).toBe(true)
  })

  it('keeps running when a subscriber fails', () => {
    const { driver, engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    vi.spyOn(console, 'error').mockImplementation(() => {})
    engine.subscribe(() => {
      throw new Error('a broken view')
    })
    const second = vi.fn()
    engine.subscribe(second)
    engine.startPlay()
    driver.step(16)
    expect(second).toHaveBeenCalled()
    expect(driver.hasPendingFrame).toBe(true)
  })

  it('ends the run before changing the song or starting Listen', () => {
    const { engine } = setup([{ midi: 60, startBeat: 0, beats: 1 }])
    const logs: RunLog[] = []
    engine.onRunEnd((log) => logs.push(log))

    engine.startPlay()
    engine.setSong(testSong([{ midi: 64, startBeat: 0, beats: 1 }]))
    expect(logs.map((l) => l.completed)).toEqual([false])
    expect(engine.getRunLog()).toBeNull()

    engine.setSong(testSong([{ midi: 60, startBeat: 0, beats: 1 }]))
    engine.startPlay()
    expect(engine.startDemo()).toBeNull()
    expect(logs.map((l) => l.completed)).toEqual([false, false])
  })
})
