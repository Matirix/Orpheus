import { describe, it, expect } from 'vitest'
import {
  buildMeasures,
  createSong,
  meterAt,
  meterBeats,
  normalizeSong,
  pulseBeats,
} from '../../src/songs/model'
import type { Song } from '../../src/songs/types'

describe('song model', () => {
  it('converts meters to quarter-note beats and pulses', () => {
    const cases = [
      { m: { numerator: 3, denominator: 4 }, beats: 3, pulse: 1 },
      { m: { numerator: 6, denominator: 8 }, beats: 3, pulse: 1.5 },
      { m: { numerator: 3, denominator: 8 }, beats: 1.5, pulse: 0.5 },
      { m: { numerator: 2, denominator: 2 }, beats: 4, pulse: 2 },
      { m: { numerator: 12, denominator: 8 }, beats: 6, pulse: 1.5 },
    ]
    for (const { m, beats, pulse } of cases) {
      expect(meterBeats(m)).toBe(beats)
      expect(pulseBeats(m)).toBe(pulse)
    }
  })

  it('builds contiguous measures across meter changes', () => {
    const meters = [
      { beat: 0, numerator: 4, denominator: 4 },
      { beat: 8, numerator: 3, denominator: 4 },
      { beat: 14, numerator: 6, denominator: 8 },
    ]
    expect(buildMeasures(meters, 20).map((m) => [m.number, m.startBeat, m.beats])).toEqual([
      ['1', 0, 4],
      ['2', 4, 4],
      ['3', 8, 3],
      ['4', 11, 3],
      ['5', 14, 3],
      ['6', 17, 3],
    ])

    // A change partway through a measure ends that measure at the change.
    const shortened = [
      { beat: 0, numerator: 4, denominator: 4 },
      { beat: 6, numerator: 3, denominator: 4 },
    ]
    expect(buildMeasures(shortened, 10).map((m) => [m.startBeat, m.beats])).toEqual([
      [0, 4],
      [4, 2],
      [6, 3],
      [9, 3],
    ])
  })

  it('does not add an empty measure at the end', () => {
    const fourFour = [{ beat: 0, numerator: 4, denominator: 4 }]
    expect(buildMeasures(fourFour, 8)).toHaveLength(2)
    // Rounding noise below the tolerance does not start a third measure.
    expect(buildMeasures(fourFour, 8 + 1e-7)).toHaveLength(2)
    // A meter change at the last beat does not create an empty measure either.
    const changeAtEnd = [
      { beat: 0, numerator: 4, denominator: 4 },
      { beat: 8, numerator: 3, denominator: 4 },
    ]
    expect(buildMeasures(changeAtEnd, 8)).toHaveLength(2)
    expect(buildMeasures(fourFour, 0)).toEqual([])
  })

  it('creates a v2 song without mutating its input', () => {
    const input = {
      source: 'midi' as const,
      bpm: 96,
      bpmTrusted: true,
      parts: [
        {
          name: 'Melody',
          notes: [
            { midi: 60, startBeat: 0, beats: 1, hand: 'left' as const },
            { midi: 62, startBeat: 1, beats: 1 },
          ],
        },
        { name: 'Bass', notes: [{ midi: 36, startBeat: 0, beats: 2 }] },
      ],
    }
    const before = structuredClone(input)

    const song = createSong(input)

    expect(input).toEqual(before)
    expect(song.version).toBe(2)
    expect(song.draft).toBe(false)
    expect(song.notation).toBeNull()
    expect(song.warnings).toEqual([])
    expect(song.meters).toEqual([{ beat: 0, numerator: 4, denominator: 4 }])
    expect(song.tempos).toEqual([{ beat: 0, bpm: 96 }])
    expect(song.parts[0]?.notes.map((n) => n.id)).toEqual(['p0n0', 'p0n1'])
    expect(song.parts[1]?.notes[0]?.id).toBe('p1n0')
    expect(song.parts[0]?.notes[0]?.hand).toBe('left')
    expect(song.parts[0]?.notes[1]?.hand).toBeNull()
    expect(song.parts[0]?.notes[0]?.symbolIds).toEqual([])
    // The song ends at beat 2, so one 4/4 measure covers it.
    expect(song.measures).toEqual([{ number: '1', startBeat: 0, beats: 4 }])
  })

  it('finds the meter at a beat', () => {
    const song = createSong({
      source: 'midi',
      bpm: 120,
      bpmTrusted: true,
      meters: [
        { beat: 0, numerator: 4, denominator: 4 },
        { beat: 8, numerator: 3, denominator: 4 },
      ],
      parts: [],
    })
    const numeratorAt = (beat: number) => meterAt(song, beat).numerator

    expect(numeratorAt(-1)).toBe(4) // before the first meter
    expect(numeratorAt(0)).toBe(4)
    expect(numeratorAt(7.9)).toBe(4) // before the change
    expect(numeratorAt(8 - 1e-7)).toBe(3) // within the tolerance
    expect(numeratorAt(8)).toBe(3)
    expect(numeratorAt(20)).toBe(3)
  })

  it('migrates v1 songs', () => {
    const v1 = (bar: number) => ({
      bpm: 80,
      bar,
      parts: [{ name: 'Melody', notes: [{ midi: 60, startBeat: 0, beats: 1 }] }],
    })

    const threeFour = normalizeSong(v1(3))
    expect(threeFour?.version).toBe(2)
    expect(threeFour?.bpm).toBe(80)
    expect(threeFour?.bpmTrusted).toBe(true)
    expect(threeFour?.source).toBe('midi')
    expect(threeFour?.meters).toEqual([{ beat: 0, numerator: 3, denominator: 4 }])
    expect(normalizeSong(v1(1.5))?.meters).toEqual([{ beat: 0, numerator: 3, denominator: 8 }])
    expect(normalizeSong(v1(1.3))?.meters).toEqual([{ beat: 0, numerator: 4, denominator: 4 }])

    const empty = normalizeSong({ bpm: 80, bar: 4, parts: [] }, 'builtin')
    expect(empty?.source).toBe('builtin')
    expect(empty?.measures).toEqual([])
  })

  it('round-trips a v2 song', () => {
    const song = createSong({
      source: 'musicxml',
      bpm: 72,
      bpmTrusted: true,
      meters: [
        { beat: 0, numerator: 6, denominator: 8 },
        { beat: 6, numerator: 3, denominator: 4 },
      ],
      tempos: [
        { beat: 0, bpm: 72 },
        { beat: 4, bpm: 90 },
      ],
      parts: [
        {
          name: 'Melody',
          notes: [
            { midi: 60, startBeat: 0, beats: 1.5, hand: 'right' },
            { midi: 64, startBeat: 1.5, beats: 1.5 },
          ],
        },
      ],
    })

    expect(normalizeSong(JSON.parse(JSON.stringify(song)))).toEqual(song)
  })

  it('rejects invalid songs', () => {
    const base = (): Song =>
      createSong({
        source: 'midi',
        bpm: 120,
        bpmTrusted: true,
        meters: [
          { beat: 0, numerator: 4, denominator: 4 },
          { beat: 8, numerator: 3, denominator: 4 },
        ],
        tempos: [
          { beat: 0, bpm: 120 },
          { beat: 4, bpm: 90 },
        ],
        parts: [
          {
            name: 'Melody',
            notes: [
              { midi: 60, startBeat: 0, beats: 1 },
              { midi: 62, startBeat: 1, beats: 1 },
            ],
          },
        ],
      })
    // Edit the plain JSON, so the broken value is never typed as a Song.
    interface Raw {
      version: unknown
      meters: { beat: unknown }[]
      tempos: { beat: unknown }[]
      parts: { notes: { id: unknown; midi: unknown; beats: unknown }[] }[]
    }
    const edit = (change: (json: Raw) => void): unknown => {
      const json = JSON.parse(JSON.stringify(base())) as Raw
      change(json)
      return json
    }
    const first = (j: Raw) => j.parts[0]!.notes[0]!

    expect(normalizeSong(null)).toBeNull()
    expect(normalizeSong(edit((j) => (j.version = 3)))).toBeNull()
    expect(normalizeSong(edit((j) => (first(j).midi = 20)))).toBeNull()
    expect(normalizeSong(edit((j) => (first(j).midi = 109)))).toBeNull()
    expect(normalizeSong(edit((j) => (first(j).beats = 0)))).toBeNull()
    expect(normalizeSong(edit((j) => (j.meters = [])))).toBeNull()
    expect(normalizeSong(edit((j) => j.meters.reverse()))).toBeNull()
    expect(normalizeSong(edit((j) => j.tempos.reverse()))).toBeNull()
    expect(normalizeSong(edit((j) => (j.meters[1]!.beat = 0)))).toBeNull()
    expect(normalizeSong(edit((j) => (j.parts[0]!.notes[1]!.id = first(j).id)))).toBeNull()
  })
})
