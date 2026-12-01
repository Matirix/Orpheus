import { describe, it, expect } from 'vitest'
import { isSelected, practiceOptions } from '../../src/game/practice'
import type { Hand, Note, Part, Song } from '../../src/songs/types'

function note(id: string, hand: Hand | null): Note {
  return { id, midi: 60, startBeat: 0, beats: 1, hand, symbolIds: [] }
}

function song(parts: Part[]): Song {
  return {
    version: 2,
    source: 'builtin',
    draft: false,
    bpm: 120,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 4, denominator: 4 }],
    tempos: [{ beat: 0, bpm: 120 }],
    measures: [],
    parts,
    notation: null,
    warnings: [],
  }
}

const R = note('r', 'right')
const L = note('l', 'left')

describe('practiceOptions', () => {
  it.each([
    {
      name: 'one hand only',
      parts: [{ name: 'Piano', notes: [R] }],
      labels: ['All notes', 'Right hand'],
      keys: ['all', 'hand:right'],
    },
    {
      name: 'both hands',
      parts: [{ name: 'Piano', notes: [R, L] }],
      labels: ['Both hands', 'Right hand', 'Left hand'],
      keys: ['all', 'hand:right', 'hand:left'],
    },
    {
      name: 'unknown hands only',
      parts: [{ name: 'Piano', notes: [note('n', null)] }],
      labels: ['All notes'],
      keys: ['all'],
    },
    {
      name: 'an empty part gets no option',
      parts: [
        { name: 'Melody', notes: [R] },
        { name: 'Empty', notes: [] },
      ],
      labels: ['All notes', 'Right hand', 'Melody'],
      keys: ['all', 'hand:right', 'part:0'],
    },
    {
      name: 'two parts with the same name',
      parts: [
        { name: 'Piano', notes: [R] },
        { name: 'Piano', notes: [L] },
      ],
      labels: ['Both hands', 'Right hand', 'Left hand', 'Piano', 'Piano (2)'],
      keys: ['all', 'hand:right', 'hand:left', 'part:0', 'part:1'],
    },
    {
      name: 'a part with no notes gets no option',
      parts: [
        { name: 'Lead', notes: [L] },
        { name: 'Rest', notes: [] },
      ],
      labels: ['All notes', 'Left hand', 'Lead'],
      keys: ['all', 'hand:left', 'part:0'],
    },
    {
      name: 'an unnamed part is numbered by its position',
      parts: [
        { name: '', notes: [R] },
        { name: 'Lead', notes: [L] },
      ],
      labels: ['Both hands', 'Right hand', 'Left hand', 'Part 1', 'Lead'],
      keys: ['all', 'hand:right', 'hand:left', 'part:0', 'part:1'],
    },
  ])('offers only playable choices', ({ name, parts, labels, keys }) => {
    const options = practiceOptions(song(parts))
    expect({
      name,
      labels: options.map((o) => o.label),
      keys: options.map((o) => o.key),
    }).toEqual({ name, labels, keys })
  })
})

describe('isSelected', () => {
  it('does not guess an unknown hand', () => {
    const unknown = { hand: null, partIndex: 0 }
    expect(isSelected(unknown, { kind: 'hand', hand: 'left' })).toBe(false)
    expect(isSelected(unknown, { kind: 'hand', hand: 'right' })).toBe(false)
    expect(isSelected(unknown, { kind: 'all' })).toBe(true)
  })

  it('selects a part by its index in song.parts', () => {
    const left = { hand: 'left' as const }
    const part = { kind: 'part' as const, index: 1 }
    expect(isSelected({ ...left, partIndex: 1 }, part)).toBe(true)
    expect(isSelected({ ...left, partIndex: 0 }, part)).toBe(false)
  })
})
