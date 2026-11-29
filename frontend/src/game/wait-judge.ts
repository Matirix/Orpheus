import type { NoteOnEvent } from '../audio/events'
import type { Judge, JudgedNote, NoteState, VerdictEntry } from './judge'

export const GROUP_EPSILON_BEATS = 1e-3

interface Pending {
  readonly id: string
  readonly midi: number
  readonly startBeat: number
  state: NoteState
}

/**
 * Waits for the player: the earliest pending notes must be played before the
 * next ones count. Simple version: any pitch of the group is accepted once.
 */
export class WaitJudge implements Judge {
  private readonly notes: Pending[]
  private readonly lap: number
  private pendingCount: number

  constructor(notes: readonly JudgedNote[], lap: number) {
    this.lap = lap
    this.notes = notes
      .map((n) => ({ id: n.id, midi: n.midi, startBeat: n.startBeat, state: 0 as NoteState }))
      .sort((a, b) => a.startBeat - b.startBeat || a.midi - b.midi || cmpId(a.id, b.id))
    this.pendingCount = this.notes.length
  }

  onEvent(event: NoteOnEvent, beat: number): VerdictEntry[] {
    if (event.provisional) return []
    const hit = this.group().find((n) => n.midi === event.midi)
    if (hit) {
      hit.state = 1
      this.pendingCount--
      return [
        { verdict: 'hit', midi: hit.midi, beat: hit.startBeat, noteId: hit.id, offsetMs: null, lap: this.lap },
      ]
    }
    if (this.group().length === 0) return []
    return [{ verdict: 'extra', midi: event.midi, beat, noteId: null, offsetMs: null, lap: this.lap }]
  }

  /** Wait mode never misses a note. */
  advance(): VerdictEntry[] {
    return []
  }

  addGap(): void {}

  stateOf(noteId: string): NoteState {
    return this.notes.find((n) => n.id === noteId)?.state ?? 0
  }

  expectedMidis(): number[] {
    return [...new Set(this.group().map((n) => n.midi))].sort((a, b) => a - b)
  }

  get done(): boolean {
    return this.pendingCount === 0
  }

  /** Pending notes that start with the earliest pending note. */
  private group(): Pending[] {
    const first = this.notes.find((n) => n.state === 0)
    if (!first) return []
    return this.notes.filter(
      (n) => n.state === 0 && n.startBeat - first.startBeat <= GROUP_EPSILON_BEATS
    )
  }
}

function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
