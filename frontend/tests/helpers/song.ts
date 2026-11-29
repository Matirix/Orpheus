import { createSong } from '../../src/songs/model'
import type { Song } from '../../src/songs/types'

/**
 * One part named "Melody", from MIDI. Ids come from createSong. The meter is 2/4, so a
 * count-in (one bar) is the two beats the timing tests were written for.
 */
export function testSong(
  notes: { midi: number; startBeat: number; beats: number }[],
  bpm = 120
): Song {
  return createSong({
    source: 'midi',
    bpm,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 2, denominator: 4 }],
    parts: [{ name: 'Melody', notes }],
  })
}
