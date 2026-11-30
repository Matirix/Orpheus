import { describe, it, expect, vi, afterEach } from 'vitest'
import { GameEngine, type GameNote } from '../../src/game/engine'
import type { NoteOnEvent } from '../../src/audio/events'
import type { ScoreNoteState, ScoreView } from '../../src/render/score-view'
import { createSong } from '../../src/songs/model'
import type { Hand, Song } from '../../src/songs/types'
import { FakeClock, makeDriver } from './fakes'

/** Records what the score shows. Only the last state of each symbol is kept, as the real view does. */
class FakeView {
  readonly shown = new Map<string, ScoreNoteState>()
  calls = 0
  updates = 0
  setNoteState(ids: readonly string[], state: ScoreNoteState): void {
    this.calls++
    for (const id of ids) {
      if (state === 'pending') this.shown.delete(id)
      else this.shown.set(id, state)
    }
  }
  resetStates(): void {
    this.shown.clear()
  }
  update(): void {
    this.updates++
  }
}

interface ScoreNote {
  midi: number
  startBeat: number
  beats: number
  hand?: Hand
  symbols: string[]
}

/** 2/4 at 120 BPM: beat b is played at audio time 1 + b / 2, after a one-bar count-in. */
function scoreSong(notes: ScoreNote[]): Song {
  const song = createSong({
    source: 'musicxml',
    bpm: 120,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 2, denominator: 4 }],
    parts: [
      {
        name: 'Piano',
        notes: notes.map((n) => ({
          midi: n.midi,
          startBeat: n.startBeat,
          beats: n.beats,
          hand: n.hand,
        })),
      },
    ],
  })
  notes.forEach((n, i) => {
    const note = song.parts[0]?.notes[i]
    if (note) note.symbolIds = n.symbols
  })
  return song
}

function setup(song: Song) {
  const clock = new FakeClock()
  const driver = makeDriver(clock)
  const engine = new GameEngine({
    clock,
    requestFrame: driver.requestFrame,
    cancelFrame: driver.cancelFrame,
  })
  engine.setSong(song)
  engine.setMode('timed')
  const falling = document.createElement('canvas')
  const staff = document.createElement('canvas')
  vi.spyOn(falling, 'getContext').mockReturnValue(null)
  vi.spyOn(staff, 'getContext').mockReturnValue(null)
  engine.mount(document.createElement('div'), falling, staff, 1200)
  const view = new FakeView()
  engine.setScoreView(view as unknown as ScoreView)
  return { clock, driver, engine, view }
}

function mic(midi: number, time: number): NoteOnEvent {
  return { midi, time, confidence: 0.9, source: 'mic', provisional: false }
}

function expected(midi: number, time: number): NoteOnEvent {
  return { midi, time, confidence: 0.9, source: 'expected', provisional: true }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('engine score states', () => {
  it('maps played notes to tied and repeated symbols', () => {
    const { clock, driver, engine, view } = setup(
      scoreSong([
        // one tied note: two symbols that must change together
        { midi: 60, startBeat: 0, beats: 2, symbols: ['a1', 'a2'] },
        { midi: 62, startBeat: 2, beats: 1, symbols: ['b1'] },
        // the same symbols again, as a second pass of the first note
        { midi: 60, startBeat: 4, beats: 2, symbols: ['a1', 'a2'] },
      ])
    )
    engine.setInputActive(true)
    engine.startPlay()
    clock.time = 1.0
    engine.handleEvent(mic(60, 1.0))
    expect(view.shown.get('a1')).toBe('hit')
    expect(view.shown.get('a2')).toBe('hit')

    // Beat 2.5: the second note is current, and the first pass still shows as hit.
    driver.step(1250)
    expect(view.shown.get('a1')).toBe('hit')
    expect(view.shown.has('b1')).toBe(false)

    // Beat 4.2: the second pass is current and not played yet, so its symbols go back to pending.
    driver.step(850)
    expect(view.shown.has('a1')).toBe(false)
    expect(view.shown.has('a2')).toBe(false)

    clock.time = 3.0
    engine.handleEvent(mic(60, 3.0))
    expect(view.shown.get('a1')).toBe('hit')
    expect(view.shown.get('a2')).toBe('hit')
  })

  it('shows and resets score states', () => {
    const { clock, engine, view } = setup(
      scoreSong([
        { midi: 60, startBeat: 0, beats: 1, hand: 'right', symbols: ['r0'] },
        { midi: 62, startBeat: 1, beats: 1, hand: 'left', symbols: ['l1'] },
        { midi: 64, startBeat: 2, beats: 1, hand: 'left', symbols: ['l2'] },
      ])
    )
    engine.setPractice({ kind: 'hand', hand: 'left' })
    engine.setInputActive(true)
    engine.startPlay()
    // Notes that are not scored are muted before anything is played.
    expect(view.shown.get('r0')).toBe('muted')
    expect(view.shown.has('l1')).toBe(false)

    clock.time = 1.5
    engine.handleEvent(expected(62, 1.5))
    expect(view.shown.get('l1')).toBe('provisional')

    engine.handleEvent(mic(62, 1.5))
    expect(view.shown.get('l1')).toBe('hit')

    // Without a strike, the third note is missed once detection has passed it.
    engine.handleProgress({ finalizedUntil: 3, gap: null })
    expect(view.shown.get('l2')).toBe('missed')

    // A new run starts every note pending again.
    engine.startPlay()
    expect(view.shown.has('l1')).toBe(false)
    expect(view.shown.has('l2')).toBe(false)
    expect(view.shown.get('r0')).toBe('muted')
  })

  it('does no per-frame work for unchanged notes', () => {
    const notes: ScoreNote[] = Array.from({ length: 5000 }, (_, i) => ({
      midi: 60 + (i % 12),
      startBeat: i,
      beats: 1,
      symbols: [`s${i}`],
    }))
    const { clock, driver, engine, view } = setup(scoreSong(notes))
    engine.setInputActive(true)
    engine.startPlay()
    driver.step(16)

    // Count every field read on the notes the engine uses.
    let reads = 0
    const current = (engine as unknown as { notes: GameNote[] }).notes
    for (const note of current) {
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

    const calls = view.calls
    const frames = view.updates
    // Each frame moves the beat by a few thousandths, within the gap between two notes.
    for (let i = 0; i < 600; i++) driver.step(0.5)
    expect(clock.time).toBeGreaterThan(0)
    expect(view.updates - frames).toBe(600)
    expect(view.calls - calls).toBe(0)
    expect(reads).toBeLessThan(200)
  })

  it('draws the simple staff only without a score', () => {
    const { driver, engine } = setup(scoreSong([{ midi: 60, startBeat: 0, beats: 2, symbols: ['a1'] }]))
    // A staff canvas whose context counts the clears a frame makes.
    let clears = 0
    const store: Record<PropertyKey, unknown> = {}
    const context = new Proxy(store, {
      get: (target, key) => (key === 'clearRect' ? () => clears++ : key in target ? target[key] : () => undefined),
      set: (target, key, value: unknown) => {
        target[key] = value
        return true
      },
    }) as unknown as CanvasRenderingContext2D
    const staff = document.createElement('canvas')
    vi.spyOn(staff, 'getContext').mockReturnValue(context)
    engine.mount(document.createElement('div'), document.createElement('canvas'), staff, 1200)

    engine.startPlay()
    driver.step(16)
    expect(clears).toBe(0)

    engine.setScoreView(null)
    driver.step(16)
    expect(clears).toBeGreaterThan(0)
  })

})

