import { describe, it, expect, beforeEach, vi } from 'vitest'
import { FallingRenderer } from '../../src/render/falling'
import type { FallingNote } from '../../src/render/falling'
import { StaffRenderer } from '../../src/render/staff'
import type { StaffNote } from '../../src/render/staff'
import { CANVAS, noteName, PIXELS_PER_BEAT } from '../../src/render/layout'
import type { KeyGeom } from '../../src/render/keyboard'

/** Minimal recording 2D context so we can assert on real draw calls. */
type Recorder = Record<string, unknown[][]>

function mockContext() {
  const calls: Recorder = {
    fillRect: [],
    clearRect: [],
    moveTo: [],
    lineTo: [],
    stroke: [],
    fill: [],
    roundRect: [],
    fillText: [],
    beginPath: [],
    save: [],
    restore: [],
    ellipse: [],
    translate: [],
  }
  const ctx: Record<string, unknown> = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: '',
  }
  for (const name of Object.keys(calls)) {
    ctx[name] = (...args: unknown[]) => {
      calls[name]!.push(args)
    }
  }
  ctx.rotate = () => {}
  ctx.arc = () => {}
  ctx.quadraticCurveTo = () => {}
  ctx.clip = () => {}
  ctx.closePath = () => {}
  ctx.rect = () => {}
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls }
}

type MockCtx = ReturnType<typeof mockContext>

function canvasWithContext(ctx: CanvasRenderingContext2D) {
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx)
  return canvas
}

/** Counts every property read on a note, so a test can see which notes draw() touches. */
function countReads<T extends object>(note: T, counter: { count: number }): T {
  for (const key of Object.keys(note) as (keyof T)[]) {
    const value = note[key]
    Object.defineProperty(note, key, {
      configurable: true,
      enumerable: true,
      get() {
        counter.count++
        return value
      },
    })
  }
  return note
}

/** The x positions of the barlines: vertical strokes from the top of the staff, not the brace. */
function barlineXs(calls: Recorder): number[] {
  return calls.moveTo!
    .filter((c) => c[1] === 50 && c[0] !== 10.5)
    .map((c) => c[0] as number)
}

const GEOM: Record<number, KeyGeom> = {
  60: { x: 100, w: 20, black: false },
  61: { x: 110, w: 12, black: true },
}

describe('FallingRenderer', () => {
  let renderer: FallingRenderer
  let calls: Recorder
  let mock: MockCtx

  beforeEach(() => {
    renderer = new FallingRenderer()
    mock = mockContext()
    calls = mock.calls
    renderer.mount(canvasWithContext(mock.ctx), 400, 280)
  })

  it('draws a note rect for each in-range note', () => {
    calls.roundRect!.length = 0
    renderer.setNotes([
      { m: 60, s: 1, d: 1, state: 0 },
      { m: 61, s: 2, d: 1, state: 0 },
    ])
    renderer.draw(0, GEOM, false)
    expect(calls.roundRect!).toHaveLength(2)
  })

  it('positions a note so its bottom sits on the hit line at its start beat', () => {
    calls.roundRect!.length = 0
    // bottom = H - (s - t) * PPB ; for s === t the bottom is exactly H
    renderer.setNotes([{ m: 60, s: 2, d: 1, state: 0 }])
    renderer.draw(2, GEOM, false)
    const [, top, , height] = calls.roundRect![0] as number[]
    expect(height).toBeCloseTo(PIXELS_PER_BEAT - 2, 5)
    // note is drawn 1px inside its box
    expect(top).toBeCloseTo(280 - PIXELS_PER_BEAT + 1, 5)
  })

  it('skips notes whose pitch has no key geometry', () => {
    calls.roundRect!.length = 0
    renderer.setNotes([{ m: 99, s: 1, d: 1, state: 0 }])
    renderer.draw(0, GEOM, false)
    expect(calls.roundRect!).toHaveLength(0)
  })

  it('culls notes that are still off screen', () => {
    calls.roundRect!.length = 0
    renderer.setNotes([{ m: 60, s: 100, d: 1, state: 0 }])
    renderer.draw(0, GEOM, false)
    expect(calls.roundRect!).toHaveLength(0)
  })

  it('always paints the hit line and clears the previous frame', () => {
    calls.fillRect!.length = 0
    calls.clearRect!.length = 0
    renderer.setNotes([])
    renderer.draw(0, GEOM, false)
    expect(calls.clearRect!).toHaveLength(1)
    // the hit line is the final fillRect of the frame
    const [, y] = calls.fillRect![calls.fillRect!.length - 1] as number[]
    expect(y).toBe(278)
  })

  it('shows the countdown only while song time is negative', () => {
    renderer.setNotes([])
    calls.fillText!.length = 0
    renderer.draw(-1, GEOM, true)
    expect(calls.fillText!.map((c) => c[0])).toContain('Get ready...')

    calls.fillText!.length = 0
    renderer.draw(1, GEOM, true)
    expect(calls.fillText!.map((c) => c[0])).not.toContain('Get ready...')
  })

  it('styles practice notes without changing others', () => {
    // record the state each paint call sees, since the mock only counts calls
    const ctx = mock.ctx as unknown as Record<string, unknown>
    type Paint = {
      op: string
      alpha: unknown
      style: unknown
      width: unknown
      text?: unknown
    }
    const trace: Paint[] = []
    for (const op of ['roundRect', 'stroke', 'fillText']) {
      const base = ctx[op] as (...args: unknown[]) => void
      ctx[op] = (...args: unknown[]) => {
        trace.push({
          op,
          alpha: ctx.globalAlpha,
          style: ctx.strokeStyle,
          width: ctx.lineWidth,
          text: args[0],
        })
        base(...args)
      }
    }
    renderer.setNotes([
      { m: 60, s: 1, d: 1, state: 0, scored: false },
      { m: 60, s: 2, d: 1, state: 0, provisional: true },
      { m: 60, s: 3, d: 1, state: 0 },
    ])
    renderer.draw(0, GEOM, false)
    const rects = trace.filter((e) => e.op === 'roundRect')
    expect(rects.map((e) => e.alpha)).toEqual([0.3, 1, 1])

    const outlines = trace.filter((e) => e.op === 'stroke' && e.width === 2)
    expect(outlines).toHaveLength(1)
    expect(outlines[0]!.style).toBe(CANVAS.wellInk)
    const outlineAt = trace.indexOf(outlines[0]!)
    expect(outlineAt).toBeGreaterThan(trace.indexOf(rects[1]!))
    expect(outlineAt).toBeLessThan(trace.indexOf(rects[2]!))

    // the unscored note has no label; the other two keep theirs at full alpha
    const labels = trace.filter(
      (e) => e.op === 'fillText' && e.text === noteName(60)
    )
    expect(labels).toHaveLength(2)
    expect(labels.every((e) => e.alpha === 1)).toBe(true)
    expect(trace.indexOf(labels[0]!)).toBeGreaterThan(trace.indexOf(rects[1]!))
  })

  it('draws the same notes as a full scan would', () => {
    // a fixed pseudo-random song, so the test is deterministic
    let seed = 7
    const random = () => {
      seed = (seed * 16807) % 2147483647
      return seed / 2147483647
    }
    const notes: FallingNote[] = []
    let s = 0
    for (let i = 0; i < 2000; i++) {
      s += random() * 0.8
      notes.push({ m: 60, s, d: random() * 6, state: 0 })
    }
    renderer.setNotes(notes)
    for (const t of [0, 3.3, 50, 120, 400]) {
      calls.roundRect!.length = 0
      renderer.draw(t, GEOM, false)
      const expected = notes.filter((n) => {
        const bottom = 280 - (n.s - t) * PIXELS_PER_BEAT
        const top = bottom - n.d * PIXELS_PER_BEAT
        return bottom >= 0 && top <= 280
      })
      expect(calls.roundRect!).toHaveLength(expected.length)
    }
  })

  it('draws only nearby notes without dropping long notes', () => {
    const counter = { count: 0 }
    // one note started at beat 0 and still sounds at beat 1000
    const notes: FallingNote[] = [countReads({ m: 60, s: 0, d: 2000, state: 0 }, counter)]
    for (let i = 1; i < 5000; i++) {
      notes.push(countReads({ m: 60, s: i * 0.5, d: 0.5, state: 0 }, counter))
    }
    renderer.setNotes(notes)
    counter.count = 0
    calls.roundRect!.length = 0
    renderer.draw(1000, GEOM, false)
    expect(counter.count).toBeLessThan(200)
    // the long note runs off both ends of the well, so its rect is taller than the well
    expect(calls.roundRect!.some((c) => (c[3] as number) > 280)).toBe(true)
  })
})

describe('StaffRenderer', () => {
  let renderer: StaffRenderer
  let calls: Recorder
  let mock: MockCtx

  beforeEach(() => {
    renderer = new StaffRenderer()
    mock = mockContext()
    calls = mock.calls
    renderer.mount(canvasWithContext(mock.ctx), 600, 210)
  })

  it('draws both staves as five lines each', () => {
    calls.stroke!.length = 0
    renderer.draw(0)
    // 10 staff lines + the brace + the now-line + any barlines
    expect(calls.stroke!.length).toBeGreaterThanOrEqual(11)
  })

  it('draws clefs', () => {
    calls.fillText!.length = 0
    renderer.draw(0)
    const glyphs = calls.fillText!.map((c) => c[0])
    expect(glyphs).toContain('\u{1D11E}')
    expect(glyphs).toContain('\u{1D122}')
  })

  it('draws a note that started before the window while it still sounds there', () => {
    // The staff's window starts at beat t - 0.356 (clip edge at x = 78, NOW_X = 110, 90 px a beat).
    const t = 10
    const edge = t + (78 - 110) / 90
    renderer.setNotes([{ m: 60, s: edge - 2, d: 4, state: 0 }])
    calls.ellipse!.length = 0
    renderer.draw(t)
    expect(calls.ellipse!).toHaveLength(1)

    // A quarter note that ended before the window is not drawn.
    renderer.setNotes([{ m: 60, s: edge - 2, d: 1, state: 0 }])
    calls.ellipse!.length = 0
    renderer.draw(t)
    expect(calls.ellipse!).toHaveLength(0)
  })

  it('draws one note head per visible note', () => {
    calls.ellipse!.length = 0
    renderer.setNotes([{ m: 60, s: 0, d: 1, state: 0 }])
    renderer.draw(0)
    expect(calls.ellipse!).toHaveLength(1)
  })

  it('places a treble note for midi >= 60 and a bass note below', () => {
    const yFor = (m: number) => {
      calls.translate!.length = 0
      renderer.setNotes([{ m, s: 0, d: 1, state: 0 }])
      renderer.draw(0)
      const [, y] = calls.translate!.find((c) => c[1] !== 0) as number[]
      return y
    }
    // treble notes sit higher on the canvas than bass notes
    expect(yFor(72)).toBeLessThan(yFor(48))
  })

  it('draws barlines only for measures after the first, inside the window', () => {
    renderer.setMeasures([0, 4, 8, 12, 16].map((startBeat) => ({ startBeat })))
    calls.moveTo!.length = 0
    renderer.draw(0)
    // beat 4 sits at x = NOW_X + (4 - 0.4 - 0) * 90 = 434; beats 8 and up are past the right edge
    const xs = barlineXs(calls)
    expect(xs).toHaveLength(1)
    expect(xs[0]).toBeCloseTo(434)
  })

  it('adds a sharp glyph for black-key notes', () => {
    calls.fillText!.length = 0
    renderer.setNotes([{ m: 61, s: 0, d: 1, state: 0 }])
    renderer.draw(0)
    expect(calls.fillText!.map((c) => c[0])).toContain('♯')

    calls.fillText!.length = 0
    renderer.setNotes([{ m: 60, s: 0, d: 1, state: 0 }])
    renderer.draw(0)
    expect(calls.fillText!.map((c) => c[0])).not.toContain('♯')
  })

  it('uses an open head for whole and half notes', () => {
    const stemFor = (d: number) => {
      calls.lineTo!.length = 0
      renderer.setNotes([{ m: 60, s: 0, d, state: 0 }])
      renderer.draw(0)
      return calls.lineTo!.length
    }
    // a whole note has no stem, a quarter note does
    expect(stemFor(4)).toBeLessThan(stemFor(1))

    const filledFor = (d: number) => {
      calls.fill!.length = 0
      renderer.setNotes([{ m: 60, s: 0, d, state: 0 }])
      renderer.draw(0)
      return calls.fill!.length
    }
    // an open (half/whole) head is stroked, a quarter head is filled
    expect(filledFor(4)).toBeLessThan(filledFor(1))
  })

  it('uses song measures for visible barlines', () => {
    // wide enough that a 3-beat bar after the 4/4 bars shows
    const wide = mockContext()
    const staff = new StaffRenderer()
    staff.mount(canvasWithContext(wide.ctx), 1000, 210)
    staff.setMeasures([0, 4, 8, 11, 15, 19].map((startBeat) => ({ startBeat })))

    staff.draw(4)
    // beats 8 and 11 are on screen; 4 is left of the clip and 15 is past the right edge
    const xs = barlineXs(wide.calls)
    expect(xs).toHaveLength(2)
    expect(xs[0]).toBeCloseTo(434)
    expect(xs[1]).toBeCloseTo(704)
    // the staff puts a beat at 90 px, so a 3-beat bar is 270 px
    expect(xs[1]! - xs[0]!).toBeCloseTo(3 * 90)

    // at the start, the first measure has no barline; 4 and 8 are on screen
    wide.calls.moveTo!.length = 0
    staff.draw(-0.4)
    expect(barlineXs(wide.calls).map((x) => Math.round(x))).toEqual([470, 830])
  })

  it('draws no barlines without song measures', () => {
    calls.moveTo!.length = 0
    renderer.draw(4)
    expect(barlineXs(calls)).toEqual([])
  })

  it('draws only nearby notes without dropping long notes', () => {
    const counter = { count: 0 }
    const notes: StaffNote[] = []
    for (let i = 0; i < 5000; i++) {
      notes.push(countReads({ m: 60, s: i * 0.5, d: 0.5, state: 0 }, counter))
    }
    // a note whose head is just left of the visible start, still sounding; the staff draws heads only
    notes.push(countReads({ m: 72, s: 999.7, d: 40, state: 0 }, counter))
    notes.sort((a, b) => a.s - b.s)
    renderer.setNotes(notes)
    counter.count = 0
    calls.translate!.length = 0
    renderer.draw(1000)
    expect(counter.count).toBeLessThan(200)
    // the long note's head is drawn at x = NOW_X + (999.7 - 1000) * 90 = 83
    expect(calls.translate!.some((c) => Math.abs((c[0] as number) - 83) < 1e-6)).toBe(true)
  })
})
