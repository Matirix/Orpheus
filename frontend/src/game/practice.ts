import type { Hand, Song } from '../songs/types'

export type PracticeSelection =
  | { kind: 'all' }
  | { kind: 'hand'; hand: Hand }
  | { kind: 'part'; index: number }
export type OtherNotes = 'show' | 'hide' | 'play'

export interface PracticeOption {
  readonly key: string // "all", "hand:left", "hand:right" or "part:{index}"
  readonly label: string
  readonly selection: PracticeSelection
}

/** Only choices that select at least one note, so the menu never offers an empty practice. */
export function practiceOptions(song: Song): PracticeOption[] {
  const hands = new Set<Hand>()
  for (const part of song.parts) {
    for (const note of part.notes) {
      if (note.hand !== null) hands.add(note.hand)
    }
  }
  const both = hands.has('left') && hands.has('right')
  const options: PracticeOption[] = [
    {
      key: 'all',
      label: both ? 'Both hands' : 'All notes',
      selection: { kind: 'all' },
    },
  ]
  if (hands.has('right')) {
    options.push({
      key: 'hand:right',
      label: 'Right hand',
      selection: { kind: 'hand', hand: 'right' },
    })
  }
  if (hands.has('left')) {
    options.push({
      key: 'hand:left',
      label: 'Left hand',
      selection: { kind: 'hand', hand: 'left' },
    })
  }
  // A single part is the whole song, so offering it again would be noise.
  if (song.parts.length > 1) {
    const used = new Set<string>()
    song.parts.forEach((part, index) => {
      if (part.notes.length === 0) return
      const n = index + 1
      const base = part.name.trim() ? part.name : `Part ${n}`
      const label = used.has(base) ? `${base} (${n})` : base
      used.add(label)
      options.push({
        key: `part:${index}`,
        label,
        selection: { kind: 'part', index },
      })
    })
  }
  return options
}

/** A note with no known hand is never part of a single-hand selection. */
export function isSelected(
  note: { hand: Hand | null; partIndex: number },
  selection: PracticeSelection
): boolean {
  if (selection.kind === 'all') return true
  if (selection.kind === 'hand') return note.hand === selection.hand
  return note.partIndex === selection.index
}
