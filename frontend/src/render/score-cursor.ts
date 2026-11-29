export interface ScoreAnchor {
  readonly beat: number
  readonly x: number
}

const SAME_BEAT = 1e-6

export class ScoreCursor {
  private readonly beats: number[] = []
  private readonly xs: number[] = []

  constructor(anchors: readonly ScoreAnchor[]) {
    const sorted = anchors
      .filter((a) => Number.isFinite(a.beat) && Number.isFinite(a.x))
      .sort((a, b) => a.beat - b.beat)
    for (const a of sorted) {
      const last = this.beats.length - 1
      if (last >= 0 && a.beat - (this.beats[last] ?? 0) <= SAME_BEAT) {
        this.xs[last] = Math.min(this.xs[last] ?? a.x, a.x)
      } else {
        this.beats.push(a.beat)
        this.xs.push(a.x)
      }
    }
  }

  xAt(beat: number): number | null {
    const n = this.beats.length
    if (n === 0) return null
    if (beat <= (this.beats[0] ?? 0)) return this.xs[0] ?? null
    if (beat >= (this.beats[n - 1] ?? 0)) return this.xs[n - 1] ?? null
    // Find the last anchor at or before beat.
    let lo = 0
    let hi = n - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if ((this.beats[mid] ?? 0) <= beat) lo = mid
      else hi = mid
    }
    const b0 = this.beats[lo] ?? 0
    const b1 = this.beats[hi] ?? 0
    const x0 = this.xs[lo] ?? 0
    const x1 = this.xs[hi] ?? 0
    // A jump back (a repeat) waits at the old position until the next anchor.
    if (x1 < x0) return x0
    return x0 + ((x1 - x0) * (beat - b0)) / (b1 - b0)
  }
}
