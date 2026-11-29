import { describe, it, expect } from 'vitest'
import { BUILTIN_SONGS } from '../../src/songs/builtin'
import { normalizeSong } from '../../src/songs/model'

describe('built-in songs', () => {
  it('keeps every built-in song valid and unchanged', () => {
    expect(Object.keys(BUILTIN_SONGS)).toEqual([
      'Ode to Joy',
      'Twinkle Twinkle',
      'Chords: C – F – G – C',
    ])

    const expected: Record<string, { bpm: number; count: number; first: unknown; last: unknown }> = {
      'Ode to Joy': {
        bpm: 70,
        count: 15,
        first: { midi: 64, startBeat: 0, beats: 1 },
        last: { midi: 62, startBeat: 14, beats: 2 },
      },
      'Twinkle Twinkle': {
        bpm: 70,
        count: 14,
        first: { midi: 60, startBeat: 0, beats: 1 },
        last: { midi: 60, startBeat: 14, beats: 2 },
      },
      'Chords: C – F – G – C': {
        bpm: 50,
        count: 12,
        first: { midi: 60, startBeat: 0, beats: 2 },
        last: { midi: 67, startBeat: 6, beats: 2 },
      },
    }

    for (const [title, want] of Object.entries(expected)) {
      const song = BUILTIN_SONGS[title]!
      const notes = song.parts.flatMap((p) => p.notes)
      expect(song.bpm).toBe(want.bpm)
      expect(song.bpmTrusted).toBe(true)
      expect(notes).toHaveLength(want.count)
      expect(notes[0]).toMatchObject(want.first as object)
      expect(notes[notes.length - 1]).toMatchObject(want.last as object)
      expect(normalizeSong(JSON.parse(JSON.stringify(song)))).toEqual(song)
    }
  })
})
