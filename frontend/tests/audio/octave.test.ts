import { describe, expect, it } from 'vitest'
import { OCTAVE_WINDOW, hasLowNote } from '../../src/audio/octave'
import { MODEL_SAMPLE_RATE } from '../../src/audio/pitch-model'

/** A piano-like low string: a weak fundamental under strong upper harmonics. */
function tone(midi: number): Float32Array {
  const f0 = 440 * 2 ** ((midi - 69) / 12)
  return Float32Array.from({ length: OCTAVE_WINDOW }, (_, i) => {
    let sum = 0
    for (let h = 1; h <= 10; h++) {
      sum += (h === 1 ? 0.05 : 1 / h) * Math.sin((2 * Math.PI * h * f0 * i) / MODEL_SAMPLE_RATE)
    }
    return sum / 4
  })
}

describe('hasLowNote', () => {
  it('tells B1 from B2', () => {
    expect(hasLowNote(tone(35), 0, 35)).toBe(true)
    expect(hasLowNote(tone(47), 0, 35)).toBe(false)
  })
  it('says no without enough audio', () => {
    expect(hasLowNote(tone(35), 1, 35)).toBe(false)
  })
})
