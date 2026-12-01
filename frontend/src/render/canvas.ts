export interface CanvasSurface {
  readonly context: CanvasRenderingContext2D
  readonly width: number // CSS px
  readonly height: number
}

const MIN_RATIO = 1
// Above 2 the bitmap costs more than an iPad screen can show.
const MAX_RATIO = 2

function cssSize(size: number): number {
  return Number.isFinite(size) && size > 0 ? size : 1
}

/**
 * Sizes a canvas for the screen's pixel density and returns a context that
 * draws in CSS pixels. Returns null when the browser gives no 2D context.
 */
export function prepareCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  dpr = window.devicePixelRatio
): CanvasSurface | null {
  const w = cssSize(width)
  const h = cssSize(height)
  const ratio = Number.isFinite(dpr)
    ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, dpr))
    : MIN_RATIO
  const bitmapWidth = Math.max(1, Math.round(w * ratio))
  const bitmapHeight = Math.max(1, Math.round(h * ratio))
  canvas.width = bitmapWidth
  canvas.height = bitmapHeight
  canvas.style.width = w + 'px'
  canvas.style.height = h + 'px'
  const context = canvas.getContext('2d')
  if (!context) return null
  // Setting the bitmap size resets the transform, so this must come after it.
  if (typeof context.setTransform === 'function') {
    context.setTransform(bitmapWidth / w, 0, 0, bitmapHeight / h, 0, 0)
  }
  return { context, width: w, height: h }
}
