import type { SongClock } from './clock'

export interface PlayableNote {
  readonly m: number
  readonly s: number
  readonly d: number
  /** Identifies the note across a reset, so a note already sent is not sent again. */
  readonly key?: string
}

/** How far ahead of `now` notes are handed to the synth. */
export const SCHEDULE_AHEAD_S = 0.25
const MIN_DURATION_S = 0.12
// Beats are floats; a note that starts within this of fromBeat still counts as at it.
const BEAT_EPSILON = 1e-9

export class NoteScheduler {
  private readonly play: (midi: number, time: number, duration: number) => void
  private notes: readonly PlayableNote[] = []
  private next = 0
  /** Keys to leave out after a reset: notes already sent in the window before it. */
  private skip: ReadonlySet<string> = new Set()
  /** Keys and start times of notes sent, for the window before a reset. */
  private sent: { key: string; time: number }[] = []

  constructor(play: (midi: number, time: number, duration: number) => void) {
    this.play = play
  }

  /**
   * Notes must be sorted by start. Skips notes that start before `fromBeat`, and
   * the keys in `alreadyScheduled`.
   */
  reset(
    notes: readonly PlayableNote[],
    fromBeat: number,
    alreadyScheduled: ReadonlySet<string> = new Set()
  ): void {
    let lo = 0
    let hi = notes.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (notes[mid]!.s < fromBeat - BEAT_EPSILON) lo = mid + 1
      else hi = mid
    }
    this.notes = notes
    this.next = lo
    this.skip = alreadyScheduled
  }

  /** Keys of notes sent to start within [now, until]: the ones a reset must not send again. */
  keysWithin(now: number, until: number): Set<string> {
    this.sent = this.sent.filter((e) => e.time >= now)
    return new Set(this.sent.filter((e) => e.time <= until).map((e) => e.key))
  }

  /** `endBeat` is exclusive; note lengths stop there. */
  tick(now: number, clock: SongClock, endBeat: number): void {
    const horizon = now + SCHEDULE_AHEAD_S
    const endTime = clock.timeOf(endBeat)
    while (this.next < this.notes.length) {
      const note = this.notes[this.next]!
      const s = note.s
      if (s >= endBeat) return
      const startTime = clock.timeOf(s)
      if (startTime >= horizon) return
      this.next++
      if (note.key !== undefined && this.skip.has(note.key)) continue
      // A late note is played now rather than dropped; its length still counts from its song start.
      const start = Math.max(startTime, now)
      const end = clock.timeOf(Math.min(s + note.d, endBeat))
      // The floor never extends a note past endBeat.
      const duration = Math.max(
        0,
        Math.min(Math.max(end - startTime, MIN_DURATION_S), endTime - start)
      )
      if (note.key !== undefined) this.sent.push({ key: note.key, time: start })
      try {
        this.play(note.m, start, duration)
      } catch (err) {
        console.warn('Could not schedule a note', err)
      }
    }
  }
}
