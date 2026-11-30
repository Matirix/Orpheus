import { describe, it, expect, vi, afterEach } from 'vitest'
import { GameEngine, type GameNote, type EngineStatus } from '../../src/game/engine'
import { createSong } from '../../src/songs/model'
import type { Song } from '../../src/songs/types'
import { FakeClock, makeDriver } from './fakes'

/** A 2/4 song of `count` quarter notes, one per beat, so a 5,000-note song is a long score. */
function longSong(count: number): Song {
  return createSong({
    source: 'midi',
    bpm: 120,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 2, denominator: 4 }],
    parts: [
      {
        name: 'Piano',
        notes: Array.from({ length: count }, (_, i) => ({
          midi: 60 + (i % 12),
          startBeat: i,
          beats: 1,
        })),
      },
    ],
  })
}

/** A 2D context that accepts every call and property, so the renderers really draw. */
function noopContext(): CanvasRenderingContext2D {
  const store: Record<PropertyKey, unknown> = {}
  return new Proxy(store, {
    get: (target, key) => (key in target ? target[key] : () => undefined),
    set: (target, key, value: unknown) => {
      target[key] = value
      return true
    },
  }) as unknown as CanvasRenderingContext2D
}

/** A 2D context that records every call as [name, ...args]. */
function recordingContext(calls: unknown[][]): CanvasRenderingContext2D {
  const store: Record<PropertyKey, unknown> = {}
  return new Proxy(store, {
    get: (target, key) =>
      key in target
        ? target[key]
        : (...args: unknown[]) => {
            calls.push([String(key), ...args])
          },
    set: (target, key, value: unknown) => {
      target[key] = value
      return true
    },
  }) as unknown as CanvasRenderingContext2D
}

function canvasWithContext(): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(noopContext())
  return canvas
}

function setup(song: Song) {
  const clock = new FakeClock()
  const driver = makeDriver(clock)
  let requests = 0
  const engine = new GameEngine({
    clock,
    requestFrame: (cb) => {
      requests++
      return driver.requestFrame(cb)
    },
    cancelFrame: driver.cancelFrame,
  })
  engine.setSong(song)
  engine.setMode('timed')
  const keyboard = document.createElement('div')
  const falling = canvasWithContext()
  const staff = canvasWithContext()
  engine.mount(keyboard, falling, staff, 1200)
  return { clock, driver, engine, keyboard, falling, staff, requests: () => requests }
}

/** The notes the engine draws. Tests read them only to count property reads. */
function countReads(engine: GameEngine): { reads: () => number } {
  let reads = 0
  for (const note of (engine as unknown as { notes: GameNote[] }).notes) {
    for (const key of ['id', 'm', 's', 'd', 'state', 'provisional', 'scored', 'symbolIds'] as const) {
      let value: unknown = note[key]
      Object.defineProperty(note, key, {
        get() {
          reads++
          return value
        },
        set(next: unknown) {
          value = next
        },
        enumerable: true,
        configurable: true,
      })
    }
  }
  return { reads: () => reads }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('engine per-frame work', () => {
  it('does not rescan unchanged songs', () => {
    const { driver, engine } = setup(longSong(5000))
    engine.setInputActive(true)
    engine.startPlay()
    driver.step(16) // the first frame

    const statuses: EngineStatus[] = []
    engine.subscribe((status) => statuses.push(status))
    const counter = countReads(engine)
    // Each frame moves the beat by under a thousandth: no note starts or ends in these frames.
    for (let i = 0; i < 600; i++) driver.step(1)

    // Each frame reads only the few notes on screen, never the whole song.
    expect(counter.reads() / 600).toBeLessThan(200)
    // The score text does not change while nothing is judged.
    expect(statuses).toHaveLength(0)
  })

  it('resizes without restarting practice', () => {
    const { driver, engine, keyboard, falling, staff, requests } = setup(longSong(40))
    engine.setInputActive(true)
    engine.startPlay()
    driver.step(16)
    driver.step(1500)
    const beatBefore = (engine as unknown as { t: number }).t
    const requestsBefore = requests()

    // A resize mounts the view again with a new width and height, during the run.
    engine.mount(keyboard, falling, staff, 900, 200)
    engine.mount(keyboard, falling, staff, 800, 180)

    expect((engine as unknown as { t: number }).t).toBe(beatBefore)
    expect(engine.getStatus().playRunning).toBe(true)
    // Mounting again must not start a second animation loop.
    expect(requests()).toBe(requestsBefore)
    expect(driver.hasPendingFrame).toBe(true)

    // Unmounting forgets the notes and measures; the next mount must draw them again.
    const fallingCalls: unknown[][] = []
    const staffCalls: unknown[][] = []
    const fallingNew = document.createElement('canvas')
    const staffNew = document.createElement('canvas')
    vi.spyOn(fallingNew, 'getContext').mockReturnValue(recordingContext(fallingCalls))
    vi.spyOn(staffNew, 'getContext').mockReturnValue(recordingContext(staffCalls))
    engine.unmount()
    engine.mount(keyboard, fallingNew, staffNew, 800, 180)
    driver.step(16)

    expect(engine.getStatus().playRunning).toBe(true)
    expect(fallingCalls.some((c) => c[0] === 'roundRect')).toBe(true)
    // The barline at bar 4 (beat 4): the staff places it at NOW_X + (4 - 0.4 - t) * 90.
    const beat = (engine as unknown as { t: number }).t
    const barX = 110 + (4 - 0.4 - beat) * 90
    expect(staffCalls.some((c) => c[0] === 'moveTo' && Math.abs((c[1] as number) - barX) < 1e-6)).toBe(true)
  })
})
