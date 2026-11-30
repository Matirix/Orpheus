import { describe, it, expect } from 'vitest'
import {
  FULL_RANGE,
  countWhiteKeys,
  firstIndex,
  songKeyRange,
  whiteKeyWidth,
} from '../../src/render/layout'

const notesAt = (...midis: number[]) => midis.map((m) => ({ m }))

describe('songKeyRange', () => {
  // Expected values are worked by hand from the rules: add 3 semitones each side,
  // grow to 24 semitones alternating from the low side, then move a black end out.
  it.each([
    {
      name: 'an empty song uses the full keyboard',
      notes: [],
      low: 21,
      high: 108,
      whites: 52,
    },
    {
      // 57..63, grown by 9 each way to 48..72: C3 to C5, 24 semitones
      name: 'a single note at 60 gets 3 semitones and the 24 minimum',
      notes: notesAt(60),
      low: 48,
      high: 72,
      whites: 15,
    },
    {
      // 21-3 and 108+3 are clamped to the piano ends
      name: 'a song spanning the whole piano keeps both ends',
      notes: notesAt(21, 108),
      low: 21,
      high: 108,
      whites: 52,
    },
    {
      // 61-3 = 58 is A#3, black, so it moves down to A3 (57); 90+3 = 93 is A6, white
      name: 'a black low end moves down to a white key',
      notes: notesAt(61, 90),
      low: 57,
      high: 93,
      whites: 22,
    },
    {
      // 103+3 = 106 is A#7, black, so it moves up to B7 (107); 60-3 = 57 is white
      name: 'a black high end moves up to a white key',
      notes: notesAt(60, 103),
      low: 57,
      high: 107,
      whites: 30,
    },
    {
      // 21+3 is clamped to 21, so the range grows upwards only: 24 + 21 = 45
      name: 'a narrow song on the low edge grows upwards',
      notes: notesAt(21),
      low: 21,
      high: 45,
      whites: 15,
    },
    {
      // 108-3 = 105, grown downwards only to 84 (C6), the first white key of the octave
      name: 'a narrow song on the high edge grows downwards',
      notes: notesAt(108),
      low: 84,
      high: 108,
      whites: 15,
    },
    {
      // 60-3 = 57 is white; 84+3 = 87 is black, so it moves up to E6 (88)
      name: 'a C4 to C6 song',
      notes: notesAt(60, 84),
      low: 57,
      high: 88,
      whites: 19,
    },
  ])('fits the song range: $name', ({ notes, low, high, whites }) => {
    const range = songKeyRange(notes)
    expect(range).toEqual({ low, high })
    expect(countWhiteKeys(range)).toBe(whites)
  })

  it('returns the full keyboard as FULL_RANGE for no notes', () => {
    expect(songKeyRange([])).toBe(FULL_RANGE)
  })
})

describe('whiteKeyWidth', () => {
  it('makes song keys wider', () => {
    const notes = notesAt(60, 84)
    const song = whiteKeyWidth(1180, countWhiteKeys(songKeyRange(notes)))
    const full = whiteKeyWidth(1180)
    expect(song).toBeGreaterThanOrEqual(1.9 * full)
  })

  it('keeps the full-keyboard width when no white count is given', () => {
    // 1040 px over the 52 white keys of the full keyboard
    expect(whiteKeyWidth(1040)).toBe(20)
    expect(whiteKeyWidth(1040, 52)).toBe(20)
  })
})

describe('firstIndex', () => {
  const sorted = [1, 2, 2, 5, 9]

  it('finds the first value at or above a target', () => {
    expect(firstIndex(sorted, 2)).toBe(1)
    expect(firstIndex(sorted, 3)).toBe(3)
    expect(firstIndex(sorted, 10)).toBe(5)
    expect(firstIndex([], 3)).toBe(0)
  })

  it('finds the first value strictly above a target when asked', () => {
    expect(firstIndex(sorted, 2, true)).toBe(3)
    expect(firstIndex(sorted, 0, true)).toBe(0)
    expect(firstIndex(sorted, 9, true)).toBe(5)
  })
})
