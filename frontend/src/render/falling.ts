import {
  CANVAS,
  LOW,
  HIGH,
  FALLING_HEIGHT,
  PIXELS_PER_BEAT,
  FALLING_NOTE_COLORS,
  noteName,
} from './layout'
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

export class FallingRenderer {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null

  mount(canvas: HTMLCanvasElement, width: number, height = FALLING_HEIGHT): void {
    this.canvas = canvas
    canvas.width = width
    canvas.height = height
    this.ctx = canvas.getContext('2d')
  }

  unmount(): void {
    this.canvas = null
    this.ctx = null
  }

  draw(notes: FallingNote[], t: number, geom: Record<number, KeyGeom>, showCountdown: boolean): void {
    const g = this.ctx
    if (!g) return
    const W = this.canvas?.width ?? 0
    const H = this.canvas?.height ?? FALLING_HEIGHT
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
    for (const n of notes) {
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