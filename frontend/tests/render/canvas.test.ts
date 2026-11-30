import { describe, it, expect, vi, afterEach } from 'vitest'
import { prepareCanvas } from '../../src/render/canvas'

function fakeContext(withTransform = true) {
  const setTransform = vi.fn()
  const context = (withTransform ? { setTransform } : {}) as unknown as CanvasRenderingContext2D
  return { context, setTransform }
}

function canvasReturning(context: CanvasRenderingContext2D | null): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(context)
  return canvas
}

describe('prepareCanvas', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    { dpr: 1, ratio: 1 },
    { dpr: 1.5, ratio: 1.5 },
    { dpr: 2, ratio: 2 },
    { dpr: 3, ratio: 2 },
    { dpr: NaN, ratio: 1 },
    { dpr: 0, ratio: 1 },
    { dpr: -1, ratio: 1 },
  ])('draws in CSS pixels at screen resolution at dpr $dpr', ({ dpr, ratio }) => {
    const { context, setTransform } = fakeContext()
    const canvas = canvasReturning(context)
    const surface = prepareCanvas(canvas, 300, 200, dpr)
    expect(canvas.width).toBe(Math.round(300 * ratio))
    expect(canvas.height).toBe(Math.round(200 * ratio))
    expect(canvas.style.width).toBe('300px')
    expect(canvas.style.height).toBe('200px')
    expect(setTransform).toHaveBeenCalledWith(canvas.width / 300, 0, 0, canvas.height / 200, 0, 0)
    expect(surface).toEqual({ context, width: 300, height: 200 })
  })

  it('reads window.devicePixelRatio when no ratio is given, still capped at 2', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    Object.defineProperty(window, 'devicePixelRatio', { value: 3, configurable: true })
    try {
      const canvas = canvasReturning(fakeContext().context)
      prepareCanvas(canvas, 300, 200)
      expect(canvas.width).toBe(600)
      expect(canvas.height).toBe(400)
    } finally {
      if (original) Object.defineProperty(window, 'devicePixelRatio', original)
    }
  })

  it('rounds fractional sizes in the bitmap and keeps the CSS size exact', () => {
    const { context, setTransform } = fakeContext()
    const canvas = canvasReturning(context)
    const surface = prepareCanvas(canvas, 100.4, 50.6, 1)
    expect(canvas.width).toBe(100)
    expect(canvas.height).toBe(51)
    expect(canvas.style.width).toBe('100.4px')
    expect(canvas.style.height).toBe('50.6px')
    expect(setTransform).toHaveBeenCalledWith(100 / 100.4, 0, 0, 51 / 50.6, 0, 0)
    expect(surface?.width).toBe(100.4)
    expect(surface?.height).toBe(50.6)
  })

  it('uses 1 for an invalid or non-positive width or height', () => {
    const { context } = fakeContext()
    const canvas = canvasReturning(context)
    const surface = prepareCanvas(canvas, NaN, -5, 1)
    expect(canvas.width).toBe(1)
    expect(canvas.height).toBe(1)
    expect(canvas.style.width).toBe('1px')
    expect(canvas.style.height).toBe('1px')
    expect(surface).toEqual({ context, width: 1, height: 1 })

    prepareCanvas(canvas, 0, 40, 1)
    expect(canvas.width).toBe(1)
    expect(canvas.height).toBe(40)
  })

  it('sets the sizes but returns null when there is no 2D context', () => {
    const canvas = canvasReturning(null)
    const surface = prepareCanvas(canvas, 300, 200, 2)
    expect(surface).toBeNull()
    expect(canvas.width).toBe(600)
    expect(canvas.height).toBe(400)
    expect(canvas.style.width).toBe('300px')
  })

  it('skips setTransform when the context does not have it', () => {
    const { context } = fakeContext(false)
    const canvas = canvasReturning(context)
    expect(() => prepareCanvas(canvas, 300, 200, 2)).not.toThrow()
    expect(prepareCanvas(canvas, 300, 200, 2)?.context).toBe(context)
  })
})
