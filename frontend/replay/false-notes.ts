import type { NoteOnEvent } from '../src/audio/events'
import { TimedJudge } from '../src/game/timed-judge'
import { matchedDetections } from './metrics'
import type { LabelledNote } from './types'

/** A counted false note, kept so a failing run shows what was counted. */
export interface FalseSample {
  midi: number
  time: number // seconds from the start of the audio
  confidence: number
  semitonesFromNearestLabel: number
}

/**
 * The D1 rule (see README). A detection counts as false if the real TimedJudge calls it
 * `extra`, or if scoreEvents leaves it unmatched and a label has the same pitch within
 * 150 ms. The judge's `extra` verdict uses its 0.7 confidence limit. The same-pitch rule ignores confidence.
 * This rule is provisional until the user confirms it (C-09).
 */
export function countFalseNotes(
  notes: readonly LabelledNote[],
  events: readonly NoteOnEvent[],
  origin: number
): { counted: number; samples: FalseSample[] } {
  const relative = events.map((event) => ({ midi: event.midi, time: event.time - origin }))
  const matched = matchedDetections(notes, relative)
  const judge = new TimedJudge(
    notes.map((note, i) => ({
      id: `label-${i}`,
      midi: note.midi,
      startBeat: i,
      expectedTime: origin + note.time,
    })),
    0
  )
  const extra = new Set<number>()
  const byTime = events.map((_, i) => i).sort((a, b) => (events[a]?.time ?? 0) - (events[b]?.time ?? 0))
  for (const index of byTime) {
    const event = events[index]
    if (!event) continue
    for (const entry of judge.onEvent(event, event.time - origin)) {
      if (entry.verdict === 'extra') extra.add(index)
    }
  }
  const samples: FalseSample[] = []
  let counted = 0
  events.forEach((event, index) => {
    const time = event.time - origin
    const nearSameLabel = notes.some(
      (note) => note.midi === event.midi && Math.abs(note.time - time) <= 0.15
    )
    if (!extra.has(index) && (matched[index] || !nearSameLabel)) return
    counted++
    if (samples.length < 5) {
      const nearest = notes.reduce(
        (best, note) => Math.min(best, Math.abs(note.midi - event.midi)),
        Infinity
      )
      samples.push({
        midi: event.midi,
        time,
        confidence: event.confidence,
        semitonesFromNearestLabel: nearest,
      })
    }
  })
  return { counted, samples }
}
