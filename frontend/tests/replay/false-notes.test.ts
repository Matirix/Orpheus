import { describe, expect, it } from 'vitest'
import type { NoteOnEvent } from '../../src/audio/events'
import { countFalseNotes } from '../../replay/false-notes'

const mic = (midi: number, time: number, confidence = 0.9): NoteOnEvent => ({
  midi,
  time,
  confidence,
  source: 'mic',
  provisional: false,
})

describe('countFalseNotes (D1 rule)', () => {
  const notes = [{ midi: 60, time: 1 }]

  it('counts a same-pitch duplicate near a label, even when it is confident', () => {
    // The second C4 is 0.12 s after the label and is not matched, so it counts.
    const result = countFalseNotes(notes, [mic(60, 1.0), mic(60, 1.12, 0.95)], 0)
    expect(result.counted).toBe(1)
    expect(result.samples[0]).toMatchObject({ midi: 60, semitonesFromNearestLabel: 0 })
  })

  it('counts a same-pitch duplicate that the judge marks unsure', () => {
    // Confidence below 0.7 makes the judge say unsure, so only the same-pitch rule counts it.
    expect(countFalseNotes(notes, [mic(60, 1.0), mic(60, 1.12, 0.6)], 0).counted).toBe(1)
    // Outside 150 ms, an unsure note is not counted.
    expect(countFalseNotes(notes, [mic(60, 1.0), mic(60, 1.2, 0.6)], 0).counted).toBe(0)
  })

  it('does not count a confident octave ghost that the judge marks unsure', () => {
    // A C5 just after a matched C4 is a 12-semitone ghost, which the judge marks unsure.
    const result = countFalseNotes(notes, [mic(60, 1.0), mic(72, 1.02, 0.69)], 0)
    expect(result.counted).toBe(0)
  })

  it('counts an unrelated pitch the judge calls extra', () => {
    const result = countFalseNotes(notes, [mic(60, 1.0), mic(66, 2.5, 0.9)], 0)
    expect(result.counted).toBe(1)
    expect(result.samples[0]).toMatchObject({ midi: 66, semitonesFromNearestLabel: 6 })
  })
})
