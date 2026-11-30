import type { NoteOnEvent } from '../audio/events'
import { classifyExtra, type PlayedPitch } from './classify-extra'
import type { Judge, JudgedNote, NoteState, VerdictEntry } from './judge'

export const CHORD_ROLL_S = 3
export const REPEAT_GUARD_S = 0.08 // [tune] 0.06..0.1
export const GROUP_EPSILON_BEATS = 1e-3
/** A strike of a pitch the group just completed, this soon after, is a replay of that key. */
export const REPLAY_GUARD_S = 0.15

interface Pending {
  readonly id: string
  readonly midi: number
  readonly startBeat: number
  readonly group: number
}

interface Group {
  readonly start: number
  readonly notes: Pending[]
  readonly pitches: number[] // distinct, sorted
}

/**
 * Waits for the player: a group of notes starting together is complete when
 * every pitch in it has been played. Notes are only ever pending or hit.
 */
/** A completed group: when its newest strike was, and its pitches. */
export interface CompletedGroup {
  readonly time: number
  readonly pitches: readonly number[]
}

export class WaitJudge implements Judge {
  private readonly groups: Group[] = []
  private readonly byId = new Map<string, Pending>()
  private readonly lap: number
  private readonly rollS: number
  private current = 0
  /** Pitches of the current group that have been played, with their played times. */
  private saved = new Map<number, number>()
  /** Played times of every accepted strike, for the repeat guard. */
  private readonly accepted: { midi: number; time: number }[] = []
  /** Accepted chord pitches from the last second, for the harmonic check. */
  private recent: PlayedPitch[] = []
  private newest = -Infinity
  /** The last completed group. A new lap starts with the one before it, so a replay is still ignored. */
  private completed: CompletedGroup | null

  constructor(
    notes: readonly JudgedNote[],
    lap: number,
    chordRollSeconds: number = CHORD_ROLL_S,
    previous: CompletedGroup | null = null
  ) {
    this.completed = previous
    this.lap = lap
    this.rollS = chordRollSeconds
    const sorted = [...notes].sort(
      (a, b) => a.startBeat - b.startBeat || a.midi - b.midi || cmpId(a.id, b.id)
    )
    for (const n of sorted) {
      let group = this.groups[this.groups.length - 1]
      if (!group || n.startBeat - group.start > GROUP_EPSILON_BEATS) {
        group = { start: n.startBeat, notes: [], pitches: [] }
        this.groups.push(group)
      }
      const pending: Pending = {
        id: n.id,
        midi: n.midi,
        startBeat: n.startBeat,
        group: this.groups.length - 1,
      }
      group.notes.push(pending)
      this.byId.set(n.id, pending)
      if (!group.pitches.includes(n.midi)) group.pitches.push(n.midi)
    }
    for (const g of this.groups) g.pitches.sort((a, b) => a - b)
  }

  /** The last group this judge completed, or null if none has been. */
  get lastCompleted(): CompletedGroup | null {
    return this.completed
  }

  /** Start beat of the current group; null when done. */
  get targetBeat(): number | null {
    return this.done ? null : (this.groups[this.current]?.start ?? null)
  }

  onEvent(event: NoteOnEvent, beat: number): VerdictEntry[] {
    if (event.provisional || this.done) return []
    this.newest = Math.max(this.newest, event.time)
    this.recent = this.recent.filter((r) => r.time >= this.newest - 1)
    // a key that is still sounding from the group just completed is not the next note
    if (
      this.completed &&
      Math.abs(event.time - this.completed.time) < REPLAY_GUARD_S - 1e-9 &&
      this.completed.pitches.includes(event.midi)
    ) {
      return []
    }
    // a double detection of one strike must not play the next repeated note
    if (this.accepted.some((a) => a.midi === event.midi && Math.abs(a.time - event.time) < REPEAT_GUARD_S - 1e-9)) {
      return []
    }
    const group = this.groups[this.current]
    if (!group) return []
    if (group.pitches.includes(event.midi)) {
      const earlier = this.saved.get(event.midi)
      // a pitch already played in this group only moves its time forward
      if (earlier !== undefined) {
        this.saved.set(event.midi, Math.max(earlier, event.time))
        this.rollCheck()
        // a repeat still counts for the repeat guard and the harmonic check
        this.accepted.push({ midi: event.midi, time: event.time })
        this.recent.push({ midi: event.midi, time: event.time })
        return []
      }
      this.saved.set(event.midi, event.time)
      this.rollCheck()
      if (!this.saved.has(event.midi)) return []
      this.accepted.push({ midi: event.midi, time: event.time })
      this.recent.push({ midi: event.midi, time: event.time })
      if (this.saved.size < group.pitches.length) return []
      this.current++
      // The newest strike of the group, even when an older chord event arrives last.
      const time = Math.max(...this.saved.values())
      this.saved = new Map()
      this.completed = { time, pitches: group.pitches }
      return group.notes.map((n) => ({
        verdict: 'hit',
        midi: n.midi,
        beat: n.startBeat,
        noteId: n.id,
        offsetMs: null,
        lap: this.lap,
      }))
    }
    const verdict = classifyExtra(event, this.recent)
    return [{ verdict, midi: event.midi, beat, noteId: null, offsetMs: null, lap: this.lap }]
  }

  /** Wait mode never misses a note. */
  advance(): VerdictEntry[] {
    return []
  }

  /** Wait mode never misses a note, so a gap changes nothing. */
  addGap(): void {}

  stateOf(noteId: string): NoteState {
    const n = this.byId.get(noteId)
    if (!n) return 0
    if (n.group < this.current) return 1
    return n.group === this.current && this.saved.has(n.midi) ? 1 : 0
  }

  expectedMidis(): number[] {
    const group = this.groups[this.current]
    if (!group) return []
    return group.pitches.filter((p) => !this.saved.has(p))
  }

  get done(): boolean {
    return this.current >= this.groups.length
  }

  /** A pitch played more than the roll window before the newest one is pending again. */
  private rollCheck(): void {
    let newest = -Infinity
    for (const t of this.saved.values()) newest = Math.max(newest, t)
    for (const [midi, t] of this.saved) {
      if (newest - t > this.rollS + 1e-9) this.saved.delete(midi)
    }
  }
}

function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
