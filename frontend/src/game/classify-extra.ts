import type { NoteOnEvent } from '../audio/events'
import { UNSURE_CONFIDENCE } from './judge'

export const HARMONIC_WINDOW_S = 0.15
export const HARMONIC_INTERVALS: readonly number[] = [12, 19, 24]

export interface PlayedPitch {
  readonly midi: number
  readonly time: number
}

/** Classifies a strike that matched no expected note: a real mistake, or one the mic may have misheard. */
export function classifyExtra(
  event: NoteOnEvent,
  recent: readonly PlayedPitch[] // confirmed, matched notes
): 'extra' | 'unsure' {
  if (event.source === 'keyboard') return 'extra'
  if (event.confidence < UNSURE_CONFIDENCE) return 'unsure'
  const harmonic = recent.some(
    (r) =>
      Math.abs(r.time - event.time) <= HARMONIC_WINDOW_S + 1e-9 &&
      HARMONIC_INTERVALS.includes(Math.abs(event.midi - r.midi))
  )
  return harmonic ? 'unsure' : 'extra'
}
