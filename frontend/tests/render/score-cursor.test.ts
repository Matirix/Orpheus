import { describe, it, expect } from 'vitest'
import { ScoreCursor } from '../../src/render/score-cursor'

describe('ScoreCursor', () => {
  it('maps played beats to score positions', () => {
    // Beats 0-4 move forward, then a repeat jumps back to x 10 at beat 4.
    const cursor = new ScoreCursor([
      { beat: 4, x: 10 },
      { beat: 0, x: 100 },
      { beat: 2, x: 200 },
      { beat: 4, x: 300 }, // same beat as the jump back: the smallest x wins
      { beat: 6, x: 40 },
      { beat: 8, x: 140 },
    ])

    // Before the first anchor and after the last anchor use the nearest x.
    expect(cursor.xAt(-5)).toBe(100)
    expect(cursor.xAt(20)).toBe(140)

    // Forward: interpolate between anchors.
    expect(cursor.xAt(1)).toBe(150)
    expect(cursor.xAt(2)).toBe(200)

    // Jump back: hold the old x until the next anchor, then jump.
    expect(cursor.xAt(3)).toBe(200)
    expect(cursor.xAt(4)).toBe(10)
    expect(cursor.xAt(5)).toBe(25)
    expect(cursor.xAt(6)).toBe(40)
    expect(cursor.xAt(7)).toBe(90)

    // Same-beat anchors within 1e-6 keep the smallest x.
    const close = new ScoreCursor([
      { beat: 1, x: 50 },
      { beat: 1 + 1e-7, x: 20 },
    ])
    expect(close.xAt(1)).toBe(20)
  })

  it('ignores non-finite anchors and returns null without anchors', () => {
    expect(new ScoreCursor([]).xAt(1)).toBeNull()
    const cursor = new ScoreCursor([
      { beat: Number.NaN, x: 1 },
      { beat: 0, x: Number.POSITIVE_INFINITY },
      { beat: 2, x: 30 },
    ])
    expect(cursor.xAt(1)).toBe(30)
  })
})
