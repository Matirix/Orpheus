import type { RunLog } from './engine'
import type { Verdict, VerdictEntry } from './judge'
import type { Measure, Song } from '../songs/types'

export interface BarResult {
  readonly index: number // index in song.measures
  readonly number: string
  readonly startBeat: number
  readonly endBeat: number
  readonly total: number // judged notes, excluding unknown
  readonly correct: number // hit + early + late
  readonly missed: number
  readonly extra: number
}
export interface RunSummary {
  readonly hit: number
  readonly early: number
  readonly late: number
  readonly missed: number
  readonly unknown: number
  readonly extra: number
  readonly unsure: number
  readonly total: number // log.totalNotes
  readonly accuracy: number | null // 0..1; null when no notes could be judged
  readonly medianOffsetMs: number | null
  readonly bars: readonly BarResult[]
  readonly weakBars: readonly BarResult[] // at most 3
}

/** Beat comparisons allow this much float error, so a note on a bar line is in the bar that starts there. */
const EPS = 1e-6
const WEAK_RATIO = 0.8
const WEAK_EXTRA = 2
const MAX_WEAK_BARS = 3

interface BarCount {
  index: number
  number: string
  startBeat: number
  endBeat: number
  total: number
  correct: number
  missed: number
  extra: number
}

export function summarizeRun(log: RunLog, song: Song): RunSummary {
  const counts: Record<Verdict, number> = {
    hit: 0,
    early: 0,
    late: 0,
    missed: 0,
    unknown: 0,
    extra: 0,
    unsure: 0,
  }
  for (const e of log.entries) counts[e.verdict]++
  const { hit, early, late, missed, unknown, extra, unsure } = counts
  const correct = hit + early + late

  // An unfinished run has unplayed notes, which are not counted as mistakes.
  const denominator = log.completed ? log.totalNotes - unknown : correct + missed
  const accuracy = denominator > 0 ? Math.min(1, correct / denominator) : null

  const bars = barResults(log.entries, song)
  const weakBars = bars
    .filter((b) => ratioOf(b) < WEAK_RATIO || b.extra >= WEAK_EXTRA)
    .sort(
      (a, b) =>
        ratioOf(a) - ratioOf(b) ||
        b.missed + b.extra - (a.missed + a.extra) ||
        a.index - b.index
    )
    .slice(0, MAX_WEAK_BARS)

  return {
    hit,
    early,
    late,
    missed,
    unknown,
    extra,
    unsure,
    total: log.totalNotes,
    accuracy,
    medianOffsetMs: log.timingReliable ? medianOffset(log.entries) : null,
    bars,
    weakBars,
  }
}

/** Correct share of a bar. A bar with no judged notes counts as 1, so only its extra notes can make it weak. */
function ratioOf(bar: BarResult): number {
  return bar.total === 0 ? 1 : bar.correct / bar.total
}

function medianOffset(entries: readonly VerdictEntry[]): number | null {
  const offsets: number[] = []
  for (const e of entries) if (e.offsetMs !== null) offsets.push(e.offsetMs)
  if (offsets.length === 0) return null
  offsets.sort((a, b) => a - b)
  const mid = Math.floor(offsets.length / 2)
  const high = offsets[mid]
  if (high === undefined) return null
  if (offsets.length % 2 === 1) return high
  const low = offsets[mid - 1]
  return low === undefined ? null : Math.round((low + high) / 2)
}

/** One result per song measure that has a judged or extra note, in measure order. */
function barResults(entries: readonly VerdictEntry[], song: Song): BarResult[] {
  const measures = song.measures
  const counts: BarCount[] = measures.map((m: Measure, index) => ({
    index,
    number: m.number,
    startBeat: m.startBeat,
    endBeat: m.startBeat + m.beats,
    total: 0,
    correct: 0,
    missed: 0,
    extra: 0,
  }))
  if (counts.length === 0) return []

  for (const e of entries) {
    if (e.verdict === 'unknown' || e.verdict === 'unsure') continue
    const bar = counts[measureIndex(measures, e.beat)]
    if (!bar) continue
    if (e.verdict === 'extra') {
      bar.extra++
      continue
    }
    bar.total++
    if (e.verdict === 'missed') bar.missed++
    else bar.correct++
  }
  return counts.filter((b) => b.total > 0 || b.extra > 0)
}

/**
 * The last measure that starts at or before the beat. A beat before the first
 * measure goes to the first one, and a beat at or after the end to the last.
 */
function measureIndex(measures: readonly Measure[], beat: number): number {
  let low = 0
  let high = measures.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    const start = measures[mid]?.startBeat ?? Infinity
    if (beat >= start - EPS) low = mid
    else high = mid - 1
  }
  return low
}
