import { firstIndex } from './layout'

/**
 * Finds the notes still sounding at a time, for notes sorted by start. A running
 * maximum of the ends would not work: one long note would stop the search from
 * skipping the notes after it. So this is a max tree over the ends, and the
 * search only enters branches that reach the window.
 */
export class SoundingIndex {
  private starts: number[] = []
  private leaves = 1
  private ends: number[] = [-Infinity, -Infinity]
  private hits: number[] = []

  build(notes: readonly { readonly s: number; readonly d: number }[]): void {
    let leaves = 1
    while (leaves < notes.length) leaves *= 2
    const tree = new Array<number>(2 * leaves).fill(-Infinity)
    this.starts = notes.map((n) => n.s)
    notes.forEach((n, i) => {
      tree[leaves + i] = n.s + n.d
    })
    for (let i = leaves - 1; i >= 1; i--) {
      const left = tree[2 * i] ?? -Infinity
      const right = tree[2 * i + 1] ?? -Infinity
      tree[i] = Math.max(left, right)
    }
    this.leaves = leaves
    this.ends = tree
  }

  /** Indices, in order, of notes that start by `last` and end at or after `from`. */
  visible(from: number, last: number): readonly number[] {
    this.hits.length = 0
    this.collect(1, 0, this.leaves, from, firstIndex(this.starts, last, true))
    return this.hits
  }

  private collect(node: number, lo: number, hi: number, from: number, count: number): void {
    if (lo >= count || (this.ends[node] ?? -Infinity) < from) return
    if (hi - lo === 1) {
      this.hits.push(lo)
      return
    }
    const mid = (lo + hi) >>> 1
    this.collect(2 * node, lo, mid, from, count)
    this.collect(2 * node + 1, mid, hi, from, count)
  }
}
