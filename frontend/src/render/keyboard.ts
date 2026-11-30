import {
  BLACK_KEY_RATIO,
  FULL_RANGE,
  countWhiteKeys,
  noteName,
  whiteKeyWidth,
  isBlackKey,
} from './layout'
import type { KeyRange } from './layout'

export interface KeyGeom {
  x: number
  w: number
  black: boolean
}

type IosKeyStyle = CSSStyleDeclaration & { webkitTouchCallout: string }

/** The pointer id of a pointer event, or undefined for a plain Event. */
function pointerIdOf(e: Event): number | undefined {
  const id = (e as Partial<PointerEvent>).pointerId
  return typeof id === 'number' ? id : undefined
}

export class KeyboardRenderer {
  readonly geom: Record<number, KeyGeom> = {}
  readonly keyEls: Record<number, HTMLElement> = {}
  readonly manual = new Set<number>()
  /** Called once when a key goes from not pressed to pressed. */
  onPress: ((midi: number) => void) | null = null
  private container: HTMLElement | null = null
  private whiteCount = 0
  private whiteWidth = 0
  private teardown: (() => void) | null = null
  /** The keys last written as lit, so setActive() writes only the changes. */
  private lit = new Set<number>()
  /** Stands in for a pointer id when an event has none. */
  private anonymous = 0

  mount(container: HTMLElement, viewportWidth: number, range: KeyRange = FULL_RANGE): void {
    this.unmount()
    this.container = container
    container.textContent = ''
    this.whiteWidth = whiteKeyWidth(viewportWidth, countWhiteKeys(range))

    const disposers: (() => void)[] = []
    for (let m = range.low; m <= range.high; m++) {
      const black = isBlackKey(m)
      const el = document.createElement('div')
      el.className = 'key ' + (black ? 'black' : 'white')
      el.dataset.midi = String(m)
      // Without these, a touch on a key scrolls the page or selects its label.
      el.style.touchAction = 'none'
      el.style.userSelect = 'none'
      const iosStyle = el.style as IosKeyStyle
      iosStyle.webkitTouchCallout = 'none'
      const blackWidth = Math.round(this.whiteWidth * BLACK_KEY_RATIO)
      const w = black ? blackWidth : this.whiteWidth
      const x = black
        ? this.whiteCount * this.whiteWidth - blackWidth / 2
        : this.whiteCount * this.whiteWidth
      el.style.left = x + 'px'
      el.style.width = w + 'px'
      el.title = noteName(m)
      container.appendChild(el)
      this.keyEls[m] = el
      this.geom[m] = { x, w, black }
      this.bindKey(el, m, disposers)
      if (!black) this.whiteCount++
    }
    this.teardown = () => disposers.forEach((d) => d())
    container.style.width = Math.round(this.width) + 'px'
  }

  /** Total pixel width of the mounted keyboard, derived from its own geometry. */
  get width(): number {
    return this.whiteCount * this.whiteWidth
  }

  unmount(): void {
    this.teardown?.()
    this.teardown = null
    if (this.container) this.container.textContent = ''
    this.container = null
    this.whiteCount = 0
    this.whiteWidth = 0
    this.manual.clear()
    this.lit.clear()
    for (const key of Object.keys(this.keyEls)) delete this.keyEls[Number(key)]
    for (const key of Object.keys(this.geom)) delete this.geom[Number(key)]
  }

  private bindKey(el: HTMLElement, midi: number, disposers: (() => void)[]): void {
    // Each pointer that is on this key. The key stays held while any remain.
    const pointers = new Set<number>()
    // Idempotent: a second call finds the pointer already gone.
    const release = (id?: number): void => {
      if (id === undefined) pointers.clear()
      else pointers.delete(id)
      if (pointers.size === 0) this.manual.delete(midi)
    }
    const listen = (type: string, handler: (e: Event) => void): void => {
      el.addEventListener(type, handler)
      disposers.push(() => el.removeEventListener(type, handler))
    }

    listen('pointerdown', (e) => {
      const native = pointerIdOf(e)
      const id = native ?? ++this.anonymous
      if (pointers.has(id)) return
      pointers.add(id)
      if (native !== undefined && typeof el.setPointerCapture === 'function') {
        try {
          el.setPointerCapture(native)
        } catch {
          // The pointer ended before capture; its release event still arrives.
        }
      }
      if (pointers.size === 1) {
        this.manual.add(midi)
        this.onPress?.(midi)
      }
    })
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'pointerleave']) {
      listen(type, (e) => release(pointerIdOf(e)))
    }
  }

  /** Changes only the keys whose state differs from the last call. The set is copied, so callers may reuse it. */
  setActive(active: Set<number>): void {
    for (const m of this.lit) {
      if (!active.has(m)) {
        this.lit.delete(m)
        this.keyEls[m]?.classList.toggle('on', false)
      }
    }
    for (const m of active) {
      if (!this.lit.has(m)) {
        this.lit.add(m)
        this.keyEls[m]?.classList.toggle('on', true)
      }
    }
  }
}
