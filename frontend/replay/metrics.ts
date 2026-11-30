import type { NoteOnEvent } from '../src/audio/events'
import type { LabelledNote, ReplayMetrics } from './types'

const DEFAULT_TOLERANCE_S = 0.08

type Detection = Pick<NoteOnEvent, 'midi' | 'time'>

/**
 * Matches labelled notes with detected ones. Each note is matched at most once,
 * using the most matches and then the lowest total absolute time error per pitch.
 */
export function scoreEvents(
  expected: readonly LabelledNote[],
  actual: readonly Detection[],
  toleranceSeconds: number = DEFAULT_TOLERANCE_S
): ReplayMetrics {
  const expectedByPitch = groupByPitch(expected)
  const actualByPitch = groupByPitch(actual)
  const errorsMs: number[] = []
  for (const [midi, times] of expectedByPitch) {
    const heard = actualByPitch.get(midi)
    if (heard) {
      for (const error of matchTimes(times, heard, toleranceSeconds)) {
        errorsMs.push(error * 1000)
      }
    }
  }
  const matched = errorsMs.length
  errorsMs.sort((a, b) => a - b)
  return {
    expected: expected.length,
    matched,
    missed: expected.length - matched,
    falseNotes: actual.length - matched,
    recall: expected.length === 0 ? 1 : matched / expected.length,
    medianErrorMs: percentile(errorsMs, 0.5),
    p95ErrorMs: percentile(errorsMs, 0.95),
  }
}

function groupByPitch(notes: readonly Detection[]): Map<number, number[]> {
  const groups = new Map<number, number[]>()
  for (const note of notes) {
    const times = groups.get(note.midi) ?? []
    times.push(note.time)
    groups.set(note.midi, times)
  }
  for (const times of groups.values()) times.sort((a, b) => a - b)
  return groups
}

/** Linear interpolation between the nearest ranks. `sorted` must be ascending. */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  const position = p * (sorted.length - 1)
  const low = Math.floor(position)
  const high = Math.ceil(position)
  const lowValue = sorted[low] ?? 0
  const highValue = sorted[high] ?? lowValue
  return lowValue + (highValue - lowValue) * (position - low)
}

/**
 * Absolute errors of the best matching between two sorted lists of times.
 * Sorting the whole pitch into blocks separated by more than two tolerances is
 * exact, because no pair can cross such a gap. Each block then uses dynamic
 * programming over (most matches, lowest error).
 */
function matchTimes(expected: number[], actual: number[], tolerance: number): number[] {
  const merged = [
    ...expected.map((time) => ({ time, isExpected: true })),
    ...actual.map((time) => ({ time, isExpected: false })),
  ].sort((a, b) => a.time - b.time)

  const errors: number[] = []
  let expectedStart = 0
  let actualStart = 0
  let expectedEnd = 0
  let actualEnd = 0
  let previous = -Infinity
  const flush = () => {
    if (expectedEnd > expectedStart || actualEnd > actualStart) {
      errors.push(
        ...bestMatching(
          expected.slice(expectedStart, expectedEnd),
          actual.slice(actualStart, actualEnd),
          tolerance
        )
      )
    }
    expectedStart = expectedEnd
    actualStart = actualEnd
  }
  for (const item of merged) {
    if (item.time - previous > 2 * tolerance) flush()
    if (item.isExpected) expectedEnd++
    else actualEnd++
    previous = item.time
  }
  flush()
  return errors
}

const SKIP_EXPECTED = 0
const SKIP_ACTUAL = 1
const PAIR = 2

function bestMatching(expected: number[], actual: number[], tolerance: number): number[] {
  const n = expected.length
  const m = actual.length
  const width = m + 1
  const choice = new Uint8Array((n + 1) * width)
  let prevCount = new Int32Array(width)
  let prevError = new Float64Array(width)
  let curCount = new Int32Array(width)
  let curError = new Float64Array(width)

  for (let i = 1; i <= n; i++) {
    curCount[0] = 0
    curError[0] = 0
    for (let j = 1; j <= m; j++) {
      let count = prevCount[j] ?? 0
      let error = prevError[j] ?? 0
      let kind = SKIP_EXPECTED
      const leftCount = curCount[j - 1] ?? 0
      const leftError = curError[j - 1] ?? 0
      if (leftCount > count || (leftCount === count && leftError < error)) {
        count = leftCount
        error = leftError
        kind = SKIP_ACTUAL
      }
      const gap = Math.abs((expected[i - 1] ?? 0) - (actual[j - 1] ?? 0))
      if (gap <= tolerance) {
        const pairCount = (prevCount[j - 1] ?? 0) + 1
        const pairError = (prevError[j - 1] ?? 0) + gap
        if (pairCount > count || (pairCount === count && pairError < error)) {
          count = pairCount
          error = pairError
          kind = PAIR
        }
      }
      curCount[j] = count
      curError[j] = error
      choice[i * width + j] = kind
    }
    ;[prevCount, curCount] = [curCount, prevCount]
    ;[prevError, curError] = [curError, prevError]
  }

  const errors: number[] = []
  let i = n
  let j = m
  while (i > 0 && j > 0) {
    const kind = choice[i * width + j]
    if (kind === PAIR) {
      errors.push(Math.abs((expected[i - 1] ?? 0) - (actual[j - 1] ?? 0)))
      i--
      j--
    } else if (kind === SKIP_EXPECTED) {
      i--
    } else {
      j--
    }
  }
  return errors
}
