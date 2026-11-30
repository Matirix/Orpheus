import { meterAt, meterBeats, pulseBeats } from '../songs/model'
import type { Measure, Song } from '../songs/types'
import type { SongClock } from './clock'

export type MetronomeMode = 'off' | 'visual' | 'click'

export const CLICK_AHEAD_S = 0.1
export const LAMP_ON_S = 0.1
export const MAX_COUNT_IN_S = 6

const EPS = 1e-6
// A click later than this is dropped, so a stall does not play every missed click at once.
const LATE_S = 0.05

export interface Pulse { readonly beat: number; readonly accent: boolean }

interface Shown { readonly time: number; readonly beat: number; readonly accent: boolean }

/** Pulses where from <= beat < to. */
export function pulsesBetween(
  song: Song,
  startBeat: number,
  countInBeats: number,
  from: number,
  to: number
): Pulse[] {
  const out: Pulse[] = []
  const inRange = (beat: number): boolean => beat >= from - EPS && beat < to - EPS

  // Count-in pulses count back from the lap start, so they always line up with it.
  const lead = pulseBeats(meterAt(song, startBeat))
  const leadCount = Math.floor((countInBeats + EPS) / lead)
  for (let k = leadCount; k >= 1; k--) {
    const beat = startBeat - k * lead
    if (inRange(beat)) out.push({ beat, accent: k === leadCount })
  }

  const measures = song.measures
  for (let i = firstMeasureEndingAfter(measures, Math.max(from, startBeat)); i < measures.length; i++) {
    const m = measures[i]
    if (!m || m.startBeat >= to - EPS) break
    const meter = meterAt(song, m.startBeat)
    const pulse = pulseBeats(meter)
    const isPickup = i === 0 && m.beats < meterBeats(meter) - EPS
    if (isPickup) {
      // A pickup has its beats counted back from its end, so the last one lands before the bar line.
      const count = Math.floor((m.beats + EPS) / pulse)
      for (let j = count; j >= 1; j--) {
        const beat = m.startBeat + m.beats - j * pulse
        if (beat >= startBeat - EPS && inRange(beat)) out.push({ beat, accent: false })
      }
    } else {
      // Integer k avoids the drift that repeated addition would build up.
      for (let k = 0; k * pulse < m.beats - EPS; k++) {
        const beat = m.startBeat + k * pulse
        if (beat >= startBeat - EPS && inRange(beat)) out.push({ beat, accent: k === 0 })
      }
    }
  }
  return out
}

/** Length in quarter-note beats. */
export function countInLength(song: Song, startBeat: number, bps: number): number {
  const meter = meterAt(song, startBeat)
  const bar = meterBeats(meter)
  // A bar of exactly the limit is not over it: the tolerance stops float rounding from cutting it.
  if (bar / bps <= MAX_COUNT_IN_S + EPS) return bar
  const pulse = pulseBeats(meter)
  if ((2 * pulse) / bps <= MAX_COUNT_IN_S + EPS) return 2 * pulse
  return pulse
}

export class MetronomeScheduler {
  private readonly click: (time: number, accent: boolean) => void
  private next = 0
  private shown: Shown[] = []

  constructor(click: (time: number, accent: boolean) => void) {
    this.click = click
  }

  /** `sameLap` keeps the recent pulses, so none of them is sent again. */
  reset(fromBeat: number, sameLap = false): void {
    if (!sameLap) this.shown = []
    this.next = fromBeat
    for (const s of this.shown) this.next = Math.max(this.next, s.beat + 2 * EPS)
  }

  tick(
    now: number,
    clock: SongClock,
    song: Song,
    startBeat: number,
    countInBeats: number,
    endBeat: number,
    audible: boolean
  ): void {
    const limit = now + CLICK_AHEAD_S
    // Beats after this one play later than `limit`, so the search need not go further.
    const to = Math.min(endBeat, clock.beatAt(limit) + EPS)
    this.prune(now)
    for (const p of pulsesBetween(song, startBeat, countInBeats, this.next, to)) {
      const time = clock.timeOf(p.beat)
      if (time >= limit) break
      // Just past this beat, so the tolerance in pulsesBetween does not return it again.
      this.next = p.beat + 2 * EPS
      this.shown.push({ time, beat: p.beat, accent: p.accent })
      if (audible && now - time <= LATE_S) this.click(Math.max(time, now), p.accent)
    }
  }

  /** Latest pulse at or before `now`, if it started less than LAMP_ON_S ago. */
  lamp(now: number): Pulse | null {
    this.prune(now)
    let latest: Shown | null = null
    for (const s of this.shown) {
      if (s.time <= now && (latest === null || s.time >= latest.time)) latest = s
    }
    return latest ? { beat: latest.beat, accent: latest.accent } : null
  }

  private prune(now: number): void {
    this.shown = this.shown.filter((s) => now - s.time < LAMP_ON_S)
  }
}

/** Index of the first measure that ends after `beat`, found by binary search. */
function firstMeasureEndingAfter(measures: readonly Measure[], beat: number): number {
  let lo = 0
  let hi = measures.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const m = measures[mid]
    if (m && m.startBeat + m.beats > beat - EPS) hi = mid
    else lo = mid + 1
  }
  return lo
}
