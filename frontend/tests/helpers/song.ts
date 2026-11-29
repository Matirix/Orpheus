import { createSong } from '../../src/songs/model'
import type { Song } from '../../src/songs/types'

/** One part named "Melody", 4/4, from MIDI. Ids come from createSong. */
export function testSong(
  notes: { midi: number; startBeat: number; beats: number }[],
  bpm = 120
): Song {
  return createSong({
    source: 'midi',
    bpm,
    bpmTrusted: true,
    parts: [{ name: 'Melody', notes }],
  })
}
