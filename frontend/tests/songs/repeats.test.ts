import { describe, expect, it } from 'vitest'
import {
  MAX_PERFORMED_MEASURES,
  performedOrder,
  type RepeatMark,
} from '../../src/songs/repeats'

const plain: RepeatMark = { forward: false, backwardTimes: 0, endings: [] }
const fwd: RepeatMark = { ...plain, forward: true }
const back = (times = 2, endings: number[] = []): RepeatMark => ({
  forward: false,
  backwardTimes: times,
  endings,
})
const ending = (...endings: number[]): RepeatMark => ({ ...plain, endings })

describe('repeat order', () => {
  it('expands repeat order', () => {
    // Measure indexes start at 0. |: is a forward repeat, :| a backward one (2 plays
    // unless stated), and [n] an ending.
    const cases: { name: string; marks: RepeatMark[]; expected: number[] }[] = [
      { name: '0, 1 :|, 2', marks: [plain, back(), plain], expected: [0, 1, 0, 1, 2] },
      { name: '0, |: 1, 2 :|, 3', marks: [plain, fwd, back(), plain], expected: [0, 1, 2, 1, 2, 3] },
      {
        name: '|: 0, 1 [1] :|, 2 [2], 3',
        marks: [fwd, back(2, [1]), ending(2), plain],
        expected: [0, 1, 0, 2, 3],
      },
      {
        name: '|: 0, 1 [1] :|, 2 [2] :|, 3',
        marks: [fwd, back(2, [1]), back(2, [2]), plain],
        expected: [0, 1, 0, 2, 3],
      },
      {
        name: '|: 0, 1 [1,2] :|, 2 [3], 3',
        marks: [fwd, back(2, [1, 2]), ending(3), plain],
        expected: [0, 1, 0, 1, 0, 2, 3],
      },
      {
        name: '|: 0, 1 [1] :|, 2, 3 :|',
        marks: [fwd, back(2, [1]), plain, back()],
        expected: [0, 1, 0, 2, 3, 2, 3],
      },
      { name: '0 :| with 3 plays, 1', marks: [back(3), plain], expected: [0, 0, 0, 1] },
    ]
    for (const c of cases) {
      expect(performedOrder(c.marks), c.name).toEqual({ order: c.expected, truncated: false })
    }
  })

  it('stops at the measure limit and says so', () => {
    // Ten plays of each of 2000 measures is far more than the limit.
    const long: RepeatMark[] = Array.from({ length: 2000 }, () => back(10))
    const result = performedOrder(long)
    expect(result.truncated).toBe(true)
    expect(result.order.length).toBe(MAX_PERFORMED_MEASURES)
    expect(performedOrder([back(10), plain]).truncated).toBe(false)
  })

  it('returns nothing for an empty score', () => {
    expect(performedOrder([])).toEqual({ order: [], truncated: false })
  })
})
