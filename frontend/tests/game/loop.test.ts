import { describe, it, expect } from 'vitest'
import {
  DEFAULT_RAMP,
  SpeedRamp,
  inLoop,
  isValidLoop,
  lapQuality,
  rangeFromMeasures,
} from '../../src/game/loop'
import type { LapQuality, LoopRamp } from '../../src/game/loop'
import type { VerdictEntry, Verdict } from '../../src/game/judge'
import { createSong } from '../../src/songs/model'
import type { Song } from '../../src/songs/types'

// Four 3/4 measures: [0,3) [3,6) [6,9) [9,12).
function waltz(): Song {
  return createSong({
    source: 'midi',
    bpm: 120,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 3, denominator: 4 }],
    parts: [
      {
        name: 'Melody',
        notes: [
          { midi: 60, startBeat: 0, beats: 1 },
          { midi: 62, startBeat: 8.5, beats: 1 },
        ],
      },
    ],
  })
}

function withMeasures(song: Song, measures: Song['measures']): Song {
  return { ...song, measures }
}

function entry(verdict: Verdict): VerdictEntry {
  return { verdict, midi: 60, beat: 0, noteId: null, offsetMs: null, lap: 1 }
}

describe('loop ranges', () => {
  it('builds and checks loop ranges', () => {
    const song = waltz()
    expect(song.measures.length).toBe(4)

    // Single measure and multi-measure ranges.
    expect(rangeFromMeasures(song, 1, 1)).toEqual({ startBeat: 3, endBeat: 6 })
    expect(rangeFromMeasures(song, 0, 2)).toEqual({ startBeat: 0, endBeat: 9 })

    // A pickup first measure is shorter than its meter; its own start and beats still apply.
    const pickup = withMeasures(song, [
      { number: '0', startBeat: 0, beats: 1 },
      { number: '1', startBeat: 1, beats: 3 },
    ])
    expect(rangeFromMeasures(pickup, 0, 1)).toEqual({ startBeat: 0, endBeat: 4 })
    expect(isValidLoop(pickup, { startBeat: 0, endBeat: 1 })).toBe(true)

    // Invalid indexes.
    expect(rangeFromMeasures(song, -1, 0)).toBeNull()
    expect(rangeFromMeasures(song, 0.5, 1)).toBeNull()
    expect(rangeFromMeasures(song, 0, 1.5)).toBeNull()
    expect(rangeFromMeasures(song, Number.NaN, 1)).toBeNull()
    expect(rangeFromMeasures(song, 0, 4)).toBeNull()
    expect(rangeFromMeasures(song, 2, 1)).toBeNull()

    // isValidLoop accepts a loop inside the song, including one that ends at the last measure's end.
    expect(isValidLoop(song, { startBeat: 3, endBeat: 6 })).toBe(true)
    expect(isValidLoop(song, { startBeat: 0, endBeat: 12 })).toBe(true)
    expect(isValidLoop(song, { startBeat: Number.NaN, endBeat: 3 })).toBe(false)
    expect(isValidLoop(song, { startBeat: 0, endBeat: Number.POSITIVE_INFINITY })).toBe(false)
    expect(isValidLoop(song, { startBeat: -1, endBeat: 3 })).toBe(false)
    expect(isValidLoop(song, { startBeat: 3, endBeat: 3 })).toBe(false)
    expect(isValidLoop(song, { startBeat: 6, endBeat: 3 })).toBe(false)
    expect(isValidLoop(song, { startBeat: 0, endBeat: 12.5 })).toBe(false)

    // A song with no measures has no valid loop.
    const empty = createSong({ source: 'midi', bpm: 120, bpmTrusted: true, parts: [{ name: 'Empty', notes: [] }] })
    expect(empty.measures).toEqual([])
    expect(isValidLoop(empty, { startBeat: 0, endBeat: 1 })).toBe(false)

    // The start is in the loop and the end is not, with a 1e-6 tolerance on both sides.
    const range = { startBeat: 3, endBeat: 6 }
    expect(inLoop(3, range)).toBe(true)
    expect(inLoop(3 - 1e-7, range)).toBe(true)
    expect(inLoop(5.9, range)).toBe(true)
    expect(inLoop(2.9, range)).toBe(false)
    expect(inLoop(6, range)).toBe(false)
    expect(inLoop(6 - 1e-7, range)).toBe(false)
    expect(inLoop(6 + 1e-7, range)).toBe(false)
  })
})

describe('lap quality', () => {
  it.each<[string, Verdict[], number, LapQuality]>([
    ['clean lap with only hits', ['hit', 'hit'], 2, 'clean'],
    ['lap with a missed note', ['hit', 'missed'], 2, 'mistakes'],
    ['lap with an extra note', ['hit', 'extra', 'hit'], 2, 'mistakes'],
    ['lap with an unknown entry', ['hit', 'unknown'], 2, 'unknown'],
    ['lap with no scored notes', [], 0, 'unknown'],
    ['lap with fewer played notes than totalNotes', ['hit'], 2, 'unknown'],
    ['lap with early and late counted as played', ['early', 'late'], 2, 'clean'],
    ['lap with an unsure entry and hits', ['hit', 'hit', 'unsure'], 2, 'clean'],
  ])('does not reward or punish uncertain laps: %s', (_name, verdicts, totalNotes, expected) => {
    expect(lapQuality(verdicts.map(entry), totalNotes)).toBe(expected)
  })
})

describe('speed ramp', () => {
  const ramp = (settings: Partial<LoopRamp> = {}): SpeedRamp =>
    new SpeedRamp({ ...DEFAULT_RAMP, ...settings })

  it('raises speed only after enough clean laps', () => {
    const r = ramp()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBe(55)
    // The count starts again from zero after a step.
    expect(r.finishLap('clean', 55)).toBeNull()
    expect(r.finishLap('clean', 55)).toBeNull()
    expect(r.finishLap('clean', 55)).toBe(60)
  })

  it('leaves the count alone on an unknown lap', () => {
    const r = ramp()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('unknown', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBe(55)
  })

  it('resets the count after a lap with mistakes', () => {
    const r = ramp()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('mistakes', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBeNull()
    expect(r.finishLap('clean', 50)).toBe(55)
  })

  it('does not go past maxPercent', () => {
    const near = ramp()
    expect(near.finishLap('clean', 98)).toBeNull()
    expect(near.finishLap('clean', 98)).toBeNull()
    expect(near.finishLap('clean', 98)).toBe(100)

    const atMax = ramp()
    expect(atMax.finishLap('clean', 100)).toBeNull()
    expect(atMax.finishLap('clean', 100)).toBeNull()
    expect(atMax.finishLap('clean', 100)).toBeNull()
  })

  it.each<[string, Partial<LoopRamp>]>([
    ['cleanLaps 0', { cleanLaps: 0 }],
    ['cleanLaps 1.5', { cleanLaps: 1.5 }],
    ['cleanLaps 11', { cleanLaps: 11 }],
    ['cleanLaps NaN', { cleanLaps: Number.NaN }],
    ['stepPercent 0', { stepPercent: 0 }],
    ['stepPercent 30', { stepPercent: 30 }],
    ['maxPercent 20', { maxPercent: 20 }],
    ['maxPercent 101', { maxPercent: 101 }],
    ['maxPercent NaN', { maxPercent: Number.NaN }],
  ])('rejects invalid settings: %s', (_name, settings) => {
    expect(() => ramp(settings)).toThrow(RangeError)
  })
})
