import type { NoteOnEvent } from '../audio/events'

export type NoteState = 0 | 1 | 2 // pending, hit, or missed/unknown
export type Verdict = 'hit' | 'early' | 'late' | 'missed' | 'unknown' | 'extra' | 'unsure'

export interface JudgedNote {
  readonly id: string
  readonly midi: number
  readonly startBeat: number
  readonly expectedTime: number // ignored in Wait mode
}

export interface VerdictEntry {
  readonly verdict: Verdict
  readonly midi: number
  readonly beat: number // note start, or song position of an extra note
  readonly noteId: string | null
  readonly offsetMs: number | null // played minus expected; null in Wait mode or if not played
  readonly lap: number
}

export interface Judge {
  onEvent(event: NoteOnEvent, beat: number): VerdictEntry[]
  advance(finalizedUntil: number): VerdictEntry[]
  addGap(from: number, to: number): void
  stateOf(noteId: string): NoteState
  /** Pitches that should be played now, for the expected-note detector. */
  expectedMidis(now: number): number[]
  readonly done: boolean
}

export const HIT_WINDOW_S = 0.3
export const ON_TIME_S = 0.1
export const UNSURE_CONFIDENCE = 0.7

export interface Gap {
  readonly from: number
  readonly to: number
}

/** Keeps a gap only if it has a positive, finite length. */
export function pushGap(gaps: Gap[], from: number, to: number): void {
  if (Number.isFinite(from) && Number.isFinite(to) && to > from) gaps.push({ from, to })
}

export function touchesGap(gaps: readonly Gap[], from: number, to: number): boolean {
  return gaps.some((g) => g.from < to && g.to > from)
}
