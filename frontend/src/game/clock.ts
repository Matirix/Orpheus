interface Segment {
  readonly time: number // audio time the segment starts
  readonly beat: number // song beat at that time
  readonly bps: number // quarter-note beats per second
}

/** Maps audio time to song beats across speed changes. */
export class SongClock {
  private segments: Segment[] = []

  /** Start a timeline. bps is quarter-note beats per second and must be > 0. */
  reset(time: number, beat: number, bps: number): void {
    checkValues(time, bps)
    if (!Number.isFinite(beat)) throw new RangeError('beat must be finite')
    this.segments = [{ time, beat, bps }]
  }

  /** Keep the current beat and change speed from `time`. */
  setRate(time: number, bps: number): void {
    checkValues(time, bps)
    const last = this.segments[this.segments.length - 1]
    if (!last) throw new Error('The song clock has not started.')
    if (time < last.time) throw new RangeError('The song clock cannot go backwards.')
    const segment = { time, beat: this.beatAt(time), bps }
    if (time === last.time) this.segments[this.segments.length - 1] = segment
    else this.segments.push(segment)
  }

  /** Moves the whole timeline later, after a pause. */
  shift(seconds: number): void {
    this.segments = this.segments.map((s) => ({ ...s, time: s.time + seconds }))
  }

  /** Before the first segment, continue its line backwards. */
  beatAt(time: number): number {
    let seg = this.segments[0]
    if (!seg) return 0
    for (const s of this.segments) {
      if (s.time <= time) seg = s
    }
    return seg.beat + (time - seg.time) * seg.bps
  }

  /** Audio time when this beat is played, after all speed changes so far. */
  timeOf(beat: number): number {
    let seg = this.segments[0]
    if (!seg) return 0
    for (let i = this.segments.length - 1; i >= 0; i--) {
      const s = this.segments[i]
      if (s && s.beat <= beat) {
        seg = s
        break
      }
    }
    return seg ? seg.time + (beat - seg.beat) / seg.bps : 0
  }
}

function checkValues(time: number, bps: number): void {
  if (!Number.isFinite(time)) throw new RangeError('time must be finite')
  if (!Number.isFinite(bps) || bps <= 0) throw new RangeError('bps must be a positive number')
}
