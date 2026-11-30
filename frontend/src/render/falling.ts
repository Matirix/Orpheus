import {
  CANVAS,
  LOW,
  HIGH,
  FALLING_HEIGHT,
  PIXELS_PER_BEAT,
  FALLING_NOTE_COLORS,
  firstIndex,
  noteName,
} from './layout'
import { prepareCanvas } from './canvas'
import type { CanvasSurface } from './canvas'
import type { KeyGeom } from './keyboard'

export interface FallingNote {
  m: number
  s: number
  d: number
  state: number
  scored?: boolean // false for notes outside the practice selection
  provisional?: boolean // outlined: the judge has not settled this note yet
}

function colorFor(state: number): string {
  return FALLING_NOTE_COLORS[state] ?? FALLING_NOTE_COLORS[0] ?? '#c9963f'
}

/**
 * Finds the notes still sounding at a time, for notes sorted by start. A running
 * maximum of the ends would not work: one long note would stop the search from
 * skipping the notes after it. So this is a max tree over the ends, and the
 * search only enters branches that reach the window.
 */
class SoundingIndex {
  private starts: number[] = []
  private leaves = 1
  private ends: number[] = [-Infinity, -Infinity]
  private hits: number[] = []

  build(notes: readonly FallingNote[]): void {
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

export class FallingRenderer {
  private surface: CanvasSurface | null = null
  private notes: readonly FallingNote[] = []
  private sounding = new SoundingIndex()

  mount(canvas: HTMLCanvasElement, width: number, height = FALLING_HEIGHT): void {
    this.surface = prepareCanvas(canvas, width, height)
  }

  unmount(): void {
    this.surface = null
    this.notes = []
    this.sounding.build([])
  }

  /** Notes sorted by start. Note states may change later without another call. */
  setNotes(notes: readonly FallingNote[]): void {
    this.notes = notes
    this.sounding.build(notes)
  }

  draw(t: number, geom: Record<number, KeyGeom>, showCountdown: boolean): void {
    const surface = this.surface
    if (!surface) return
    const g = surface.context
    const W = surface.width
    const H = surface.height
    g.clearRect(0, 0, W, H)
    g.strokeStyle = CANVAS.lane
    g.lineWidth = 1
    for (let m = LOW; m <= HIGH; m++) {
      const lane = m % 12 === 0 ? geom[m] : undefined
      if (lane) {
        g.beginPath()
        g.moveTo(lane.x + 0.5, 0)
        g.lineTo(lane.x + 0.5, H)
        g.stroke()
      }
    }
    // A note past the bottom edge is culled below, so only starts up to that edge are searched.
    for (const i of this.sounding.visible(t, t + H / PIXELS_PER_BEAT)) {
      const n = this.notes[i]
      if (!n) continue
      const k = geom[n.m]
      if (!k) continue
      const bottom = H - (n.s - t) * PIXELS_PER_BEAT
      const top = bottom - n.d * PIXELS_PER_BEAT
      if (bottom < 0 || top > H) continue
      if (n.scored === false) g.globalAlpha = 0.3
      g.fillStyle = colorFor(n.state)
      g.beginPath()
      g.roundRect(k.x + 1, top + 1, k.w - 2, Math.max(bottom - top - 2, 4), 4)
      g.fill()
      if (n.provisional === true) {
        g.strokeStyle = CANVAS.wellInk
        g.lineWidth = 2
        g.stroke()
      }
      if (n.scored !== false && k.w >= 16) {
        g.fillStyle = CANVAS.labelInk
        g.font = "600 10px 'Archivo Variable', system-ui, sans-serif"
        g.textAlign = 'center'
        g.fillText(noteName(n.m), k.x + k.w / 2, bottom - 7)
      }
      g.globalAlpha = 1
    }
    g.fillStyle = CANVAS.strike
    g.fillRect(0, H - 2, W, 2)
    if (showCountdown && t < 0) {
      g.fillStyle = CANVAS.wellInk
      g.font = "400 40px 'Bodoni Moda Variable', Georgia, serif"
      g.textAlign = 'center'
      g.fillText('Get ready...', W / 2, 72)
    }
  }
}
