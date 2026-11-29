import { describe, it, expect, vi, afterEach } from 'vitest'
import { BasicPitchDetector } from '../../src/audio/basic-pitch-detector'

// The listener tests never load the model, so the library is replaced.
vi.mock('@spotify/basic-pitch', () => ({ BasicPitch: class {} }))

/** The capture loop's dispatcher, reached directly: no microphone or model. */
interface Dispatch {
  sendNotes(sounding: Set<number>): void
}

describe('detector listeners', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('unsubscribes one listener without removing another', () => {
    const detector = new BasicPitchDetector()
    const seen: string[] = []
    const offA = detector.onNotes(() => seen.push('a'))
    detector.onNotes(() => seen.push('b'))

    offA()
    const dispatch = detector as unknown as Dispatch
    dispatch.sendNotes(new Set([60]))

    expect(seen).toEqual(['b'])
  })

  it('keeps calling the other listeners when one throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const detector = new BasicPitchDetector()
    const seen: number[] = []
    detector.onNotes(() => {
      throw new Error('broken listener')
    })
    detector.onNotes((sounding) => seen.push(sounding.size))

    const dispatch = detector as unknown as Dispatch
    dispatch.sendNotes(new Set([60, 64]))

    expect(seen).toEqual([2])
    expect(console.error).toHaveBeenCalled()
  })
})
