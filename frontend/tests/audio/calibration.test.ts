import { describe, expect, it } from 'vitest'
import {
  chordNotes,
  estimateOffset,
  percentile,
  recommendGate,
} from '../../src/audio/calibration'

const DEFAULT_GATE = 0.003

/** `count` copies of one value. */
const same = (count: number, value: number): number[] => Array.from({ length: count }, () => value)

describe('percentile', () => {
  it('interpolates, ignores invalid values, and returns 0 for nothing', () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5)
    expect(percentile([4, 1, 3, 2], 0)).toBe(1)
    expect(percentile([4, 1, 3, 2], 1)).toBe(4)
    expect(percentile([NaN, -1, Infinity, 2, 6], 0.5)).toBe(4)
    expect(percentile([], 0.95)).toBe(0)
  })
})

describe('calibration', () => {
  it('recommends a safe gate', () => {
    // Each row: quiet values, soft values, expected gate, reason and ok.
    const rows: Array<{
      name: string
      quiet: number[]
      soft: number[]
      gate: number
      reason: string
      ok: boolean
    }> = [
      {
        name: 'a good room',
        quiet: same(60, 0.001),
        soft: same(50, 0.02),
        gate: 0.0015,
        reason: 'ok',
        ok: true,
      },
      {
        name: 'a noisy room, gate capped at 0.02',
        quiet: same(60, 0.015),
        soft: same(50, 0.1),
        gate: 0.02,
        reason: 'too-noisy',
        ok: false,
      },
      {
        name: 'a room where soft notes stay under the gate floor',
        quiet: same(60, 0.0001),
        soft: same(50, 0.0004),
        gate: 0.0005,
        reason: 'too-quiet',
        ok: false,
      },
      {
        name: 'soft notes barely above the noise',
        quiet: same(60, 0.004),
        soft: same(50, 0.0085),
        gate: 0.006,
        reason: 'too-noisy',
        ok: false,
      },
      {
        name: 'too few quiet values',
        quiet: same(49, 0.001),
        soft: same(50, 0.02),
        gate: DEFAULT_GATE,
        reason: 'not-enough-audio',
        ok: false,
      },
      {
        name: 'invalid values leave too few samples',
        quiet: [...same(45, 0.001), ...same(15, NaN)],
        soft: same(50, 0.02),
        gate: DEFAULT_GATE,
        reason: 'not-enough-audio',
        ok: false,
      },
      {
        name: 'negative and infinite values are ignored',
        quiet: [...same(50, 0.001), ...same(10, -0.5), ...same(5, Infinity)],
        soft: same(50, 0.02),
        gate: 0.0015,
        reason: 'ok',
        ok: true,
      },
      {
        name: 'exactly 50 values is enough',
        quiet: same(50, 0.001),
        soft: same(50, 0.02),
        gate: 0.0015,
        reason: 'ok',
        ok: true,
      },
      {
        name: 'exactly 10 active soft values is enough',
        quiet: same(50, 0.001),
        soft: [...same(10, 0.02), ...same(40, 0)],
        gate: 0.0015,
        reason: 'ok',
        ok: true,
      },
      {
        name: 'nine active soft values is too quiet',
        quiet: same(50, 0.001),
        soft: [...same(9, 0.02), ...same(41, 0)],
        gate: 0.0015,
        reason: 'too-quiet',
        ok: false,
      },
      {
        name: 'a silent room uses the lowest gate',
        quiet: same(60, 0),
        soft: same(50, 0.02),
        gate: 0.0005,
        reason: 'ok',
        ok: true,
      },
    ]
    for (const row of rows) {
      const advice = recommendGate(row.quiet, row.soft)
      expect(advice, row.name).toMatchObject({ reason: row.reason, ok: row.ok })
      expect(advice.gate, row.name).toBeCloseTo(row.gate, 9)
    }
  })

  it('measures a steady timing offset', () => {
    for (const offsetMs of [-50, 0, 180]) {
      const clicks = Array.from({ length: 8 }, (_, k) => k)
      const events = clicks.map((t) => t + offsetMs / 1000)
      const result = estimateOffset(clicks, events)
      expect(result.reason, `${offsetMs} ms`).toBe('ok')
      expect(result.offsetMs, `${offsetMs} ms`).toBeCloseTo(offsetMs, 0)
      expect(Math.abs((result.offsetMs ?? NaN) - offsetMs), `${offsetMs} ms`).toBeLessThanOrEqual(1)
      expect(result.matches).toBe(8)
      expect(result.spreadMs).toBe(0)
    }
  })

  it('rejects unreliable timing', () => {
    const clicks = Array.from({ length: 8 }, (_, k) => k)

    // Clicks 3 and 6 are missing, click 4 is 400 ms late, and two extra notes sit
    // 450 ms after clicks that already have their own note. The result is still 50 ms.
    const messy = estimateOffset(clicks, [0.05, 1.05, 1.45, 2.05, 4.4, 5.05, 5.45, 7.05])
    expect(messy).toMatchObject({ reason: 'ok', offsetMs: 50, matches: 6, spreadMs: 0 })

    // Too few notes.
    const few = estimateOffset(clicks, [0, 1, 2, 3].map((t) => t + 0.05))
    expect(few).toEqual({ offsetMs: null, matches: 4, spreadMs: null, reason: 'not-enough-notes' })

    // Uneven: alternating 0 and 200 ms, so the spread is 100 ms.
    const uneven = estimateOffset(
      clicks,
      clicks.map((t, i) => t + (i % 2 === 0 ? 0 : 0.2))
    )
    expect(uneven).toMatchObject({ offsetMs: null, reason: 'inconsistent', spreadMs: 100 })

    // Out of range, both ways.
    const late = estimateOffset(clicks, clicks.map((t) => t + 0.45))
    expect(late).toMatchObject({ offsetMs: null, reason: 'out-of-range' })
    const early = estimateOffset(clicks, clicks.map((t) => t - 0.2))
    expect(early).toMatchObject({ offsetMs: null, reason: 'out-of-range' })

    // One event can match only one click.
    const shared = estimateOffset([0, 0.2], [0.1])
    expect(shared.matches).toBe(1)
  })

  it('breaks a tie in favour of the earlier event', () => {
    // Click 1 is equally close to 0.9 and 1.1. Taking 0.9 (-100 ms) makes the spread
    // 100 ms; taking 1.1 (+100 ms) would make the spread 0 and the result ok.
    const result = estimateOffset([1, 2, 3, 4, 5], [0.9, 1.1, 2, 3.1, 4.1, 5])
    expect(result).toMatchObject({ reason: 'inconsistent', spreadMs: 100, matches: 5 })
  })

  it('finds a chord played within one second', () => {
    const chord = [60, 64, 67]
    expect(
      chordNotes(
        [
          { midi: 60, time: 1 },
          { midi: 64, time: 1.4 },
          { midi: 67, time: 2.0 },
        ],
        chord,
        1
      )
    ).toEqual({ complete: true, heard: [60, 64, 67] })
    // Spread over more than one second: not a chord, but the notes heard are listed.
    expect(
      chordNotes(
        [
          { midi: 60, time: 1 },
          { midi: 64, time: 1.4 },
          { midi: 67, time: 2.5 },
        ],
        chord,
        1
      )
    ).toEqual({ complete: false, heard: [60, 64, 67] })
    expect(chordNotes([{ midi: 64, time: 1 }], chord, 1)).toEqual({ complete: false, heard: [64] })
  })
})
