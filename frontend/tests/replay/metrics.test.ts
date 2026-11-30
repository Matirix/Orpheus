import { describe, expect, it } from 'vitest'
import { matchedDetections, scoreEvents } from '../../replay/metrics'

const at = (midi: number, time: number) => ({ midi, time })

describe('scoreEvents', () => {
  it('matches repeated notes optimally', () => {
    // Matching the closest pair first would pair 0 with 0.04, then leave 0.07 with
    // nothing in tolerance. The best matching pairs 0 -> 0.04 and 0.07 -> 0.12.
    const result = scoreEvents([at(60, 0), at(60, 0.07)], [at(60, 0.04), at(60, 0.12)])

    expect(result.matched).toBe(2)
    expect(result.missed).toBe(0)
    expect(result.falseNotes).toBe(0)
    expect(result.recall).toBe(1)
    // The two errors are 40 ms and 50 ms.
    expect(result.medianErrorMs).toBeCloseTo(45, 6)

    // A duplicate 50 ms after the real note is a false note, not a second match.
    const duplicate = scoreEvents([at(60, 1)], [at(60, 1), at(60, 1.05)])
    expect(duplicate.matched).toBe(1)
    expect(duplicate.falseNotes).toBe(1)
    expect(duplicate.medianErrorMs).toBeCloseTo(0, 6)
  })

  it('marks only the detections matched to a label', () => {
    // Both detections are in tolerance, but only the closer one can match.
    expect(matchedDetections([at(60, 1)], [at(60, 1.05), at(60, 1.02), at(61, 1)])).toEqual([
      false,
      true,
      false,
    ])
  })

  it('does not match a note across pitches', () => {
    const result = scoreEvents([at(60, 1)], [at(61, 1)])

    expect(result.matched).toBe(0)
    expect(result.missed).toBe(1)
    expect(result.falseNotes).toBe(1)
    expect(result.medianErrorMs).toBeNull()
    expect(result.p95ErrorMs).toBeNull()
  })

  it('reports recall and false notes', () => {
    const expected = [at(60, 0), at(62, 1), at(64, 2), at(65, 3)]
    const actual = [
      at(60, 0.01), // 10 ms
      at(60, 0.5), // a duplicate detection, so a false note
      at(62, 1.02), // 20 ms
      at(70, 2.0), // a wrong pitch, so a false note
      at(65, 3.03), // 30 ms
    ]

    const result = scoreEvents(expected, actual)

    expect(result).toMatchObject({
      expected: 4,
      matched: 3,
      missed: 1,
      falseNotes: 2,
      recall: 0.75,
    })
    expect(result.medianErrorMs).toBeCloseTo(20, 6)
    // Interpolated between 20 ms and 30 ms at rank 0.95 of 3 errors (1.9).
    expect(result.p95ErrorMs).toBeCloseTo(29, 6)
  })

  it('counts every detection as false when nothing was expected', () => {
    const result = scoreEvents([], [at(60, 1), at(64, 2)])

    expect(result.recall).toBe(1)
    expect(result.falseNotes).toBe(2)
    expect(result.medianErrorMs).toBeNull()
  })

  it('treats a match exactly at the tolerance as a match', () => {
    // Exact binary values, so the boundary is not blurred by rounding.
    expect(scoreEvents([at(60, 0)], [at(60, 0.5)], 0.5).matched).toBe(1)
    expect(scoreEvents([at(60, 0)], [at(60, 0.51)], 0.5).matched).toBe(0)
  })
})
