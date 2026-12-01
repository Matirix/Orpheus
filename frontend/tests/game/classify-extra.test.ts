import { describe, it, expect } from 'vitest'
import { classifyExtra } from '../../src/game/classify-extra'
import type { NoteOnEvent } from '../../src/audio/events'

function mic(midi: number, time: number, confidence: number): NoteOnEvent {
  return { midi, time, confidence, source: 'mic', provisional: false }
}

describe('classifyExtra', () => {
  it('uses the confidence boundary', () => {
    expect(classifyExtra(mic(62, 1, 0.69), [])).toBe('unsure')
    expect(classifyExtra(mic(62, 1, 0.7), [])).toBe('extra')
  })

  it('recognises likely harmonics only', () => {
    const played = [{ midi: 60, time: 1 }]
    // octave, twelfth and double octave, in both directions, within 0.15 s
    expect(classifyExtra(mic(72, 1.1, 0.9), played)).toBe('unsure')
    expect(classifyExtra(mic(55, 1.1, 0.9), [{ midi: 67, time: 1 }])).toBe('unsure') // 67-12
    expect(classifyExtra(mic(60 + 19, 1, 0.9), played)).toBe('unsure')
    expect(classifyExtra(mic(60 + 24, 1, 0.9), played)).toBe('unsure')
    expect(classifyExtra(mic(60 - 24, 1, 0.9), played)).toBe('unsure')
    // exactly 0.15 s is still a harmonic (anchored at 0, where the float gap is exact), and so is -19 semitones
    const anchored = [{ midi: 60, time: 0 }]
    expect(classifyExtra(mic(72, 0.15, 0.9), anchored)).toBe('unsure')
    expect(classifyExtra(mic(72, 0.16, 0.9), anchored)).toBe('extra')
    expect(classifyExtra(mic(41, 1, 0.9), played)).toBe('unsure')
    // other intervals are extra
    expect(classifyExtra(mic(67, 1.05, 0.9), played)).toBe('extra')
    // a harmonic played after the 0.15 s window is extra
    expect(classifyExtra(mic(72, 1.2, 0.9), played)).toBe('extra')
  })

  it('never calls keyboard input uncertain', () => {
    const key: NoteOnEvent = { midi: 72, time: 1, confidence: 0.1, source: 'keyboard', provisional: false }
    expect(classifyExtra(key, [{ midi: 60, time: 1 }])).toBe('extra')
  })
})
