import { CANVAS, NOTE_COLORS, firstIndex } from './layout'
import { prepareCanvas } from './canvas'
import type { CanvasSurface } from './canvas'

export interface StaffNote {
  m: number
  s: number
  d: number
  state: number
}

const LINE_SPACING = 10
const NOW_X = 110
const CLIP_X = 78 // the scrolling part starts here, right of the clefs
const PIXELS_PER_BEAT = 90
const STAFF_HEIGHT = 210
const STAFF = {
  treble: { bot: 90, base: 30, mid: 34 },
  bass: { bot: 150, base: 18, mid: 22 },
}
const LETTER = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6]
const SHARP = [1, 3, 6, 8, 10]

/** Diatonic step: E4 = 30, G2 = 18. */
export function midiToDiatonicStep(midi: number): number {
  return (Math.floor(midi / 12) - 1) * 7 + (LETTER[midi % 12] ?? 0)
}

export const dia = midiToDiatonicStep

export function getStaffType(midi: number): 'treble' | 'bass' {
  return midi >= 60 ? 'treble' : 'bass'
}

export function getNoteY(
  midi: number,
  staffBot: number,
  staffBase: number,
  lineSpacing: number
): number {
  return staffBot - (midiToDiatonicStep(midi) - staffBase) * (lineSpacing / 2)
}

export function isSharp(midi: number): boolean {
  return SHARP.includes(midi % 12)
}

function colorFor(state: number): string {
  return NOTE_COLORS[state] ?? NOTE_COLORS[0] ?? '#2f2a24'
}

export class StaffRenderer {
  private surface: CanvasSurface | null = null
  private notes: readonly StaffNote[] = []
  /** Note starts, for the same sorted search the falling well uses. */
  private starts: number[] = []
  /** Start beats of the song's measures, ascending. */
  private bars: number[] = []

  mount(canvas: HTMLCanvasElement, width: number, height = STAFF_HEIGHT): void {
    this.surface = prepareCanvas(canvas, width, height)
  }

  unmount(): void {
    this.surface = null
    this.notes = []
    this.starts = []
    this.bars = []
  }

  /** Notes sorted by start. Note states may change later without another call. */
  setNotes(notes: readonly StaffNote[]): void {
    this.notes = notes
    this.starts = notes.map((n) => n.s)
  }

  setMeasures(measures: readonly { readonly startBeat: number }[]): void {
    this.bars = measures.map((m) => m.startBeat)
  }

  draw(t: number): void {
    const surface = this.surface
    if (!surface) return
    const g = surface.context
    const SW = surface.width
    const SH = surface.height
    g.clearRect(0, 0, SW, SH)
    g.strokeStyle = CANVAS.staffLine
    g.fillStyle = CANVAS.staffInk
    g.lineWidth = 1
    for (const st of [STAFF.treble, STAFF.bass]) {
      for (let i = 0; i < 5; i++) {
        const y = st.bot - i * LINE_SPACING + 0.5
        g.beginPath()
        g.moveTo(10, y)
        g.lineTo(SW - 10, y)
        g.stroke()
      }
    }
    g.beginPath()
    g.moveTo(10.5, STAFF.treble.bot - 4 * LINE_SPACING)
    g.lineTo(10.5, STAFF.bass.bot)
    g.stroke()
    g.textAlign = 'left'
    g.font = '58px serif'
    g.fillText('\u{1D11E}', 18, STAFF.treble.bot + 6)
    g.font = '40px serif'
    g.fillText('\u{1D122}', 20, STAFF.bass.bot - 12)

    g.save()
    g.beginPath()
    g.rect(CLIP_X, 0, SW - CLIP_X, SH)
    g.clip()
    g.strokeStyle = CANVAS.playhead
    g.lineWidth = 2
    g.beginPath()
    g.moveTo(NOW_X, 30)
    g.lineTo(NOW_X, SH - 20)
    g.stroke()
    g.strokeStyle = CANVAS.staffLine
    g.lineWidth = 1
    // The first measure has no barline. Each barline sits 0.4 beats early, as it always has.
    const barFrom = firstIndex(this.bars, t + 0.4 + (CLIP_X - NOW_X) / PIXELS_PER_BEAT)
    const barTo = firstIndex(this.bars, t + 0.4 + (SW - NOW_X) / PIXELS_PER_BEAT, true)
    for (let i = Math.max(1, barFrom); i < barTo; i++) {
      const beat = this.bars[i]
      if (beat === undefined) continue
      const x = NOW_X + (beat - 0.4 - t) * PIXELS_PER_BEAT
      g.beginPath()
      g.moveTo(x, STAFF.treble.bot - 4 * LINE_SPACING)
      g.lineTo(x, STAFF.bass.bot)
      g.stroke()
    }
    // Only a note's head is drawn, so a note that starts left of the window is never drawn.
    const noteFrom = firstIndex(this.starts, t + (60 - NOW_X) / PIXELS_PER_BEAT, true)
    const noteTo = firstIndex(this.starts, t + (SW + 20 - NOW_X) / PIXELS_PER_BEAT, true)
    for (let i = noteFrom; i < noteTo; i++) {
      const n = this.notes[i]
      if (!n) continue
      const x = NOW_X + (n.s - t) * PIXELS_PER_BEAT
      if (x > 60 && x < SW + 20) this.drawNote(g, n, x)
    }
    g.restore()
  }

  private drawNote(g: CanvasRenderingContext2D, n: StaffNote, x: number): void {
    const st = n.m >= 60 ? STAFF.treble : STAFF.bass
    const d = dia(n.m)
    const yOf = (l: number) => st.bot - (l - st.base) * (LINE_SPACING / 2)
    const y = yOf(d)
    if (y < 4 || y > STAFF_HEIGHT - 4) return
    const col = colorFor(n.state)

    g.strokeStyle = CANVAS.staffLine
    g.lineWidth = 1.2
    const ledger = (l: number) => {
      g.beginPath()
      g.moveTo(x - 11, yOf(l))
      g.lineTo(x + 11, yOf(l))
      g.stroke()
    }
    for (let l = st.base - 2; l >= d; l -= 2) ledger(l)
    for (let l = st.base + 10; l <= d; l += 2) ledger(l)

    g.save()
    g.translate(x, y)
    g.rotate(-0.35)
    g.beginPath()
    g.ellipse(0, 0, 6.5, 4.6, 0, 0, Math.PI * 2)
    if (n.d >= 2) {
      g.strokeStyle = col
      g.lineWidth = 2
      g.stroke()
    } else {
      g.fillStyle = col
      g.fill()
    }
    g.restore()

    if (n.d < 4) {
      const up = d < st.mid
      const sx = up ? x + 6 : x - 6
      const ey = up ? y - 35 : y + 35
      g.strokeStyle = col
      g.lineWidth = 1.5
      g.beginPath()
      g.moveTo(sx, y)
      g.lineTo(sx, ey)
      if (n.d < 1)
        g.quadraticCurveTo(sx + 12, up ? ey + 8 : ey - 8, sx + 8, up ? ey + 20 : ey - 20)
      g.stroke()
    }
    if (n.d === 1.5 || n.d === 3) {
      g.fillStyle = col
      g.beginPath()
      g.arc(x + 12, (d - st.base) % 2 === 0 ? y - 5 : y, 2, 0, Math.PI * 2)
      g.fill()
    }
    if (SHARP.includes(n.m % 12)) {
      g.fillStyle = col
      g.font = '20px serif'
      g.textAlign = 'right'
      g.fillText('\u266F', x - 9, y + 7)
    }
  }
}