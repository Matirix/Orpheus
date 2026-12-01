import type { NoteOnEvent } from '../audio/events'
import { classifyExtra, type PlayedPitch } from './classify-extra'
import {
  HIT_WINDOW_S,
  ON_TIME_S,
  pushGap,
  touchesGap,
  type Gap,
  type Judge,
  type JudgedNote,
  type NoteState,
  type VerdictEntry,
} from './judge'

interface Pending {
  readonly id: string
  readonly midi: number
  readonly startBeat: number
  expectedTime: number
  state: NoteState
}

/** Judges each strike by its played time against the note's expected time. */
export class TimedJudge implements Judge {
  private notes: Pending[]
  private readonly byId = new Map<string, Pending>()
  private readonly gaps: Gap[] = []
  private pendingCount: number
  private readonly lap: number
  /** Matched notes from the last second, for the harmonic check. */
  private recent: PlayedPitch[] = []
  private newest = -Infinity
  /** Index in `notes` before which every note is settled. Notes are sorted by expected time. */
  private cursor = 0

  constructor(notes: readonly JudgedNote[], lap: number) {
    this.lap = lap
    this.notes = notes.map((n) => ({
      id: n.id,
      midi: n.midi,
      startBeat: n.startBeat,
      expectedTime: n.expectedTime,
      state: 0 as NoteState,
    }))
    for (const n of this.notes) this.byId.set(n.id, n)
    this.sort()
    this.pendingCount = this.notes.length
  }

  /** Move notes that are still pending after a speed change. */
  retime(timeOf: (beat: number) => number): void {
    for (const n of this.notes) {
      if (n.state === 0) n.expectedTime = timeOf(n.startBeat)
    }
    this.sort()
    this.cursor = 0
  }

  onEvent(event: NoteOnEvent, beat: number): VerdictEntry[] {
    if (event.provisional) return []
    this.newest = Math.max(this.newest, event.time)
    this.recent = this.recent.filter((r) => r.time >= this.newest - 1)
    let best: Pending | null = null
    let bestGap = Infinity
    for (const n of this.notes) {
      if (n.state !== 0 || n.midi !== event.midi) continue
      const gap = Math.abs(event.time - n.expectedTime)
      if (gap > HIT_WINDOW_S + 1e-9) continue
      // notes are sorted by expected time, then id, so the first closest one wins ties
      if (best === null || gap < bestGap - 1e-9) {
        best = n
        bestGap = gap
      }
    }
    if (best === null) {
      const verdict = classifyExtra(event, this.recent)
      return [{ verdict, midi: event.midi, beat, noteId: null, offsetMs: null, lap: this.lap }]
    }
    const offset = event.time - best.expectedTime
    const verdict =
      offset < -ON_TIME_S - 1e-9 ? 'early' : offset > ON_TIME_S + 1e-9 ? 'late' : 'hit'
    // A piano has one key per pitch: copies that start together (both hands, two parts) are one target.
    const copies = this.notes.filter(
      (n) =>
        n.state === 0 &&
        n.midi === best.midi &&
        Math.abs(n.expectedTime - best.expectedTime) <= ON_TIME_S + 1e-9
    )
    this.recent.push({ midi: best.midi, time: event.time })
    return copies.map((n) => {
      this.settle(n, 1)
      return {
        verdict,
        midi: n.midi,
        beat: n.startBeat,
        noteId: n.id,
        offsetMs: Math.round(offset * 1000) || 0,
        lap: this.lap,
      }
    })
  }

  advance(finalizedUntil: number): VerdictEntry[] {
    const out: VerdictEntry[] = []
    // Sorted by expected time, so the scan stops at the first note whose window is still open.
    for (let i = this.cursor; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (!n || finalizedUntil <= n.expectedTime + HIT_WINDOW_S) break
      if (n.state !== 0) continue
      const unknown = touchesGap(
        this.gaps,
        n.expectedTime - HIT_WINDOW_S,
        n.expectedTime + HIT_WINDOW_S
      )
      this.settle(n, 2)
      out.push({
        verdict: unknown ? 'unknown' : 'missed',
        midi: n.midi,
        beat: n.startBeat,
        noteId: n.id,
        offsetMs: null,
        lap: this.lap,
      })
    }
    while (this.cursor < this.notes.length && this.notes[this.cursor]?.state !== 0) this.cursor++
    return out
  }

  addGap(from: number, to: number): void {
    pushGap(this.gaps, from, to)
  }

  stateOf(noteId: string): NoteState {
    return this.byId.get(noteId)?.state ?? 0
  }

  expectedMidis(now: number): number[] {
    const midis = new Set<number>()
    // Binary search to the first note that can be in the window, then stop after the last one.
    for (let i = this.firstExpectedFrom(now - HIT_WINDOW_S); i < this.notes.length; i++) {
      const n = this.notes[i]
      if (!n || n.expectedTime > now + 0.4) break
      if (n.state === 0) midis.add(n.midi)
    }
    return [...midis].sort((a, b) => a - b)
  }

  /** The index of the first note whose expected time is at least `time`. */
  private firstExpectedFrom(time: number): number {
    let lo = 0
    let hi = this.notes.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((this.notes[mid]?.expectedTime ?? Infinity) < time) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  get done(): boolean {
    return this.pendingCount === 0
  }

  private settle(n: Pending, state: NoteState): void {
    if (n.state === 0) this.pendingCount--
    n.state = state
  }

  private sort(): void {
    this.notes.sort((a, b) => a.expectedTime - b.expectedTime || cmpId(a.id, b.id))
  }
}

function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
