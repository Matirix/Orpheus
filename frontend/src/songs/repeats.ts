/** Repeat signs and endings, expanded into the order a score is played in. */

export interface RepeatMark {
  readonly forward: boolean
  readonly backwardTimes: number // 0 if no backward repeat; normally 2
  readonly endings: readonly number[]
}
export interface RepeatOrder {
  readonly order: readonly number[] // measure indexes as played
  readonly truncated: boolean
}

export const MAX_PERFORMED_MEASURES = 5000

/** For each measure, the highest ending number of the run of endings it belongs to. */
function endingGroupMax(marks: readonly RepeatMark[]): number[] {
  const out = marks.map(() => 0)
  let i = 0
  while (i < marks.length) {
    if (marks[i]?.endings.length === 0) {
      i++
      continue
    }
    let end = i
    let top = 0
    while (end < marks.length && (marks[end]?.endings.length ?? 0) > 0) {
      top = Math.max(top, ...(marks[end]?.endings ?? []))
      end++
    }
    for (let k = i; k < end; k++) out[k] = top
    i = end
  }
  return out
}

export function performedOrder(marks: readonly RepeatMark[]): RepeatOrder {
  const groupMax = endingGroupMax(marks)
  const order: number[] = []
  let i = 0
  let start = 0
  let pass = 1
  let inEnding = false
  while (i < marks.length) {
    if (order.length >= MAX_PERFORMED_MEASURES) return { order, truncated: true }
    const mark = marks[i]
    if (!mark) break
    if (mark.endings.length === 0 && inEnding) {
      start = i
      pass = 1
      inEnding = false
    }
    if (mark.forward && i !== start) {
      start = i
      pass = 1
    }
    if (mark.endings.length > 0) {
      inEnding = true // also true when this ending is skipped
      if (!mark.endings.includes(pass)) {
        i++
        continue
      }
    }

    order.push(i)

    let plays = mark.backwardTimes // 0 means no backward repeat
    if (plays > 0 && mark.endings.length > 0) {
      const next = Math.max(...mark.endings) + 1
      if (next <= (groupMax[i] ?? 0)) plays = Math.max(plays, next)
    }
    if (pass < plays) {
      pass++
      i = start
      inEnding = false
      continue
    }
    if (plays > 0) {
      start = i + 1
      pass = 1
      inEnding = false
    }
    i++
  }
  return { order, truncated: false }
}
