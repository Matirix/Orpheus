import { DEFAULT_DETECTOR_SETTINGS } from './detector'

export interface GateAdvice {
  readonly gate: number
  readonly ok: boolean
  readonly reason: 'ok' | 'too-noisy' | 'too-quiet' | 'not-enough-audio'
}

export interface TimingResult {
  readonly offsetMs: number | null // positive means events are late
  readonly matches: number
  readonly spreadMs: number | null // median absolute deviation
  readonly reason: 'ok' | 'not-enough-notes' | 'inconsistent' | 'out-of-range'
}

export interface NoteTime {
  readonly midi: number
  readonly time: number
}

const MIN_GATE = 0.0005
const MAX_GATE = 0.02
const MIN_SAMPLES = 50
const MIN_ACTIVE = 10
const MATCH_WINDOW_S = 0.5
const MIN_MATCHES = 5
const MAX_SPREAD_MS = 60
const MIN_OFFSET_MS = -100
const MAX_OFFSET_MS = 400

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function nonNegative(values: readonly number[]): number[] {
  return values.filter((v) => Number.isFinite(v) && v >= 0)
}

function median(sorted: readonly number[]): number {
  const mid = sorted.length / 2
  const upper = sorted[Math.floor(mid)] ?? 0
  return sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? 0) + upper) / 2
}

export function percentile(values: readonly number[], p: number): number {
  const sorted = nonNegative(values).sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const at = (sorted.length - 1) * p
  const lo = Math.floor(at)
  const low = sorted[lo] ?? 0
  const high = sorted[Math.ceil(at)] ?? low
  return low + (high - low) * (at - lo)
}

/** Suggests a silence gate from quiet-room and soft-playing levels (RMS, 0..1). */
export function recommendGate(
  quietRms: readonly number[],
  softRms: readonly number[]
): GateAdvice {
  const quiet = nonNegative(quietRms)
  const soft = nonNegative(softRms)
  if (quiet.length < MIN_SAMPLES || soft.length < MIN_SAMPLES) {
    return { gate: DEFAULT_DETECTOR_SETTINGS.gate, ok: false, reason: 'not-enough-audio' }
  }
  const noise = percentile(quiet, 0.95)
  const gate = clamp(noise * 1.5, MIN_GATE, MAX_GATE)
  const floor = Math.max(noise * 2, MIN_GATE)
  const active = soft.filter((v) => v > floor)
  if (active.length < MIN_ACTIVE) return { gate, ok: false, reason: 'too-quiet' }
  const softLevel = percentile(active, 0.1)
  if (noise * 1.5 > MAX_GATE || softLevel < gate * 1.5) {
    return { gate, ok: false, reason: 'too-noisy' }
  }
  return { gate, ok: true, reason: 'ok' }
}

/**
 * Measures how late detected notes are. Each click takes the closest unused event
 * within 0.5 s, in click order, so one event never counts twice.
 */
export function estimateOffset(clicks: readonly number[], events: readonly number[]): TimingResult {
  const sortedClicks = clicks.filter((t) => Number.isFinite(t)).sort((a, b) => a - b)
  const sortedEvents = events.filter((t) => Number.isFinite(t)).sort((a, b) => a - b)
  const used = sortedEvents.map(() => false)
  const offsets: number[] = []
  for (const click of sortedClicks) {
    let best = -1
    let bestDistance = Infinity
    sortedEvents.forEach((time, i) => {
      const distance = Math.abs(time - click)
      if (used[i] || distance > MATCH_WINDOW_S) return
      // Events are sorted, so a tie keeps the earlier one.
      if (distance < bestDistance) {
        best = i
        bestDistance = distance
      }
    })
    if (best >= 0) {
      used[best] = true
      offsets.push((sortedEvents[best] ?? click) - click)
    }
  }

  const matches = offsets.length
  if (matches < MIN_MATCHES) {
    return { offsetMs: null, matches, spreadMs: null, reason: 'not-enough-notes' }
  }
  const sortedOffsets = offsets.sort((a, b) => a - b)
  const centre = median(sortedOffsets)
  const spread = median(sortedOffsets.map((o) => Math.abs(o - centre)).sort((a, b) => a - b))
  const offsetMs = centre * 1000
  const spreadMs = Math.round(spread * 1000)
  if (spread * 1000 > MAX_SPREAD_MS) {
    return { offsetMs: null, matches, spreadMs, reason: 'inconsistent' }
  }
  if (offsetMs < MIN_OFFSET_MS || offsetMs > MAX_OFFSET_MS) {
    return { offsetMs: null, matches, spreadMs, reason: 'out-of-range' }
  }
  return { offsetMs: Math.round(offsetMs), matches, spreadMs, reason: 'ok' }
}

/**
 * The pitches heard within one window. `complete` means every pitch was heard
 * within `windowS` of one another, starting from some note.
 */
export function chordNotes(
  notes: readonly NoteTime[],
  midis: readonly number[],
  windowS: number
): { complete: boolean; heard: number[] } {
  const heard = midis.filter((m) => notes.some((n) => n.midi === m))
  const complete = notes.some((start) =>
    midis.every((m) =>
      notes.some(
        (n) =>
          n.midi === m && n.time >= start.time - 1e-9 && n.time <= start.time + windowS + 1e-9
      )
    )
  )
  return { complete, heard }
}
