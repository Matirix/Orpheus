import type { Song } from '../songs/types'
import type { VerdictEntry } from './judge'

export interface LoopRange { startBeat: number; endBeat: number }
export interface LoopRamp { cleanLaps: number; stepPercent: number; maxPercent: number }
export const DEFAULT_RAMP: LoopRamp = { cleanLaps: 3, stepPercent: 5, maxPercent: 100 }

// Beats are float sums, so a boundary can land a hair off its exact value.
const EPS = 1e-6

/** The beats from the start of measure `first` to the end of measure `last` (indexes, inclusive). */
export function rangeFromMeasures(song: Song, first: number, last: number): LoopRange | null {
  if (!Number.isInteger(first) || !Number.isInteger(last)) return null
  if (first < 0 || last >= song.measures.length || first > last) return null
  const start = song.measures[first]
  const end = song.measures[last]
  if (!start || !end) return null
  return { startBeat: start.startBeat, endBeat: end.startBeat + end.beats }
}

export function isValidLoop(song: Song, range: LoopRange): boolean {
  const { startBeat, endBeat } = range
  const lastMeasure = song.measures[song.measures.length - 1]
  if (!lastMeasure) return false
  if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat)) return false
  const songEnd = lastMeasure.startBeat + lastMeasure.beats
  return startBeat >= -EPS && endBeat > startBeat + EPS && endBeat <= songEnd + EPS
}

/** The end is excluded, so a note that starts exactly where the loop stops belongs to the next lap. */
export function inLoop(startBeat: number, range: LoopRange): boolean {
  return startBeat >= range.startBeat - EPS && startBeat < range.endBeat - EPS
}

export type LapQuality = 'clean' | 'mistakes' | 'unknown'

/**
 * A lap is only "clean" when the judge is sure of every note. Anything it could not
 * judge, or a note count that does not add up, leaves the lap neither rewarded nor punished.
 */
export function lapQuality(entries: readonly VerdictEntry[], totalNotes: number): LapQuality {
  let played = 0
  let uncertain = false
  for (const entry of entries) {
    if (entry.verdict === 'missed' || entry.verdict === 'extra') return 'mistakes'
    if (entry.verdict === 'unknown') uncertain = true
    else if (entry.verdict === 'hit' || entry.verdict === 'early' || entry.verdict === 'late') played += 1
  }
  if (uncertain || totalNotes === 0 || played !== totalNotes) return 'unknown'
  return 'clean'
}

function isWhole(value: number): boolean {
  return Number.isInteger(value) && value > 0
}

export class SpeedRamp {
  private readonly settings: LoopRamp
  private cleanCount = 0

  constructor(settings: LoopRamp) {
    const valid =
      isWhole(settings.cleanLaps) &&
      settings.cleanLaps <= 10 &&
      isWhole(settings.stepPercent) &&
      settings.stepPercent <= 25 &&
      isWhole(settings.maxPercent) &&
      settings.maxPercent >= 25 &&
      settings.maxPercent <= 100
    if (!valid) throw new RangeError('Invalid loop ramp settings')
    this.settings = { ...settings }
  }

  /** Returns a new speed, or null if it does not change. */
  finishLap(quality: LapQuality, currentSpeed: number): number | null {
    if (quality === 'mistakes') {
      this.cleanCount = 0
      return null
    }
    if (quality === 'unknown') return null
    this.cleanCount += 1
    if (this.cleanCount < this.settings.cleanLaps) return null
    this.cleanCount = 0
    const next = Math.min(this.settings.maxPercent, currentSpeed + this.settings.stepPercent)
    return next > currentSpeed ? next : null
  }
}
