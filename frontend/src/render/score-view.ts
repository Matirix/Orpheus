import type { Song } from '../songs/types'
import { createEngraver } from './verovio'
import type { ScoreEngraver } from './verovio'
import { ScoreCursor } from './score-cursor'
import type { ScoreAnchor } from './score-cursor'

export type ScoreNoteState =
  'pending' | 'provisional' | 'hit' | 'missed' | 'muted'

const DEFAULT_ZOOM = 45
const MIN_ZOOM = 30
const MAX_ZOOM = 80
const USER_SCROLL_PAUSE_MS = 3000
const MIN_MOVE_PX = 0.25
/** The cursor sits this far into the visible width when the view scrolls. */
const CURSOR_VIEW_FRACTION = 0.3
const LOCAL_REF = /^#[\w.-]+$/
const LOCAL_URL = /url\(\s*(['"]?)#[\w.-]+\1\s*\)/gi
const REMOVED_TAGS = new Set([
  'script',
  'foreignobject',
  'animate',
  'animatemotion',
  'animatetransform',
  'animatecolor',
  'set',
  'image',
])
const MOUNT_FIRST = 'Mount the score before loading it.'
const NOT_MATCHED = "The score's notes could not be matched."
const FAILED = 'The score could not be displayed.'

// Colours and the missed dashes are in CSS so they do not depend on layout. Dash and stroke lengths are in the engraver's units, not pixels.
const CSS = `
.score-scroll { position: relative; overflow-x: auto; overflow-y: hidden; }
.score-page { position: relative; width: max-content; }
.score-page svg { display: block; }
.score-cursor { position: absolute; top: 0; bottom: 0; left: 0; width: 2px; background: #2563eb; pointer-events: none; }
.score-page [data-state='provisional'] { opacity: 0.5; }
.score-page [data-state='provisional'], .score-page [data-state='provisional'] * { color: #7c3aed; fill: #7c3aed; stroke: #7c3aed; }
.score-page [data-state='hit'], .score-page [data-state='hit'] * { color: #15803d; fill: #15803d; stroke: #15803d; }
.score-page [data-state='missed'], .score-page [data-state='missed'] * { color: #b91c1c; fill: #b91c1c; stroke: #b91c1c; stroke-width: 40; stroke-dasharray: 90 60; }
.score-page [data-state='muted'], .score-page [data-state='muted'] * { color: #9ca3af; fill: #9ca3af; stroke: #9ca3af; }
`

interface Dom {
  readonly style: HTMLStyleElement
  readonly scroll: HTMLElement
  readonly page: HTMLElement
  readonly cursor: HTMLElement
  readonly observer: ResizeObserver | null
}

/** True if a CSS text could load a resource or run code, apart from a local #id reference. */
function unsafeCss(text: string): boolean {
  return /url|@import|\\|expression/i.test(text.replace(LOCAL_URL, ''))
}

/** Parses engraver output and removes anything that could run, load or leave the page. */
function sanitizeScore(text: string): Element {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
  if (doc.documentElement.localName !== 'svg') throw new Error(FAILED)
  for (const el of Array.from(doc.getElementsByTagName('*'))) {
    if (REMOVED_TAGS.has(el.localName.toLowerCase())) {
      el.remove()
      continue
    }
    if (el.localName === 'style' && unsafeCss(el.textContent ?? '')) {
      el.remove()
      continue
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.localName.toLowerCase()
      if (
        name.startsWith('on') ||
        (name === 'href' && !LOCAL_REF.test(attr.value)) ||
        // Presentation attributes such as fill are also read as CSS, so they can load URLs and use escapes.
        (name === 'style'
          ? unsafeCss(attr.value)
          : /url\(|\\/i.test(attr.value.replace(LOCAL_URL, '')))
      ) {
        el.removeAttributeNode(attr)
      }
    }
  }
  return document.importNode(doc.documentElement, true)
}

function paint(el: Element | undefined, state: ScoreNoteState): void {
  if (!el) return
  const current = el.getAttribute('data-state')
  if (state === 'pending') {
    if (current !== null) el.removeAttribute('data-state')
  } else if (current !== state) {
    el.setAttribute('data-state', state)
  }
}

export class ScoreView {
  private readonly createEngraverFn: typeof createEngraver
  private dom: Dom | null = null
  private engraver: ScoreEngraver | null = null
  private song: Song | null = null
  private svg: Element | null = null
  private cursor: ScoreCursor | null = null
  /** Symbol id -> element, for the loaded score only. */
  private elements = new Map<string, Element>()
  /** Symbol id -> state, kept across zoom so states can be restored. */
  private states = new Map<string, ScoreNoteState>()
  private zoom = DEFAULT_ZOOM
  /** Bumped by each load, clear and unmount, so older work knows it is stale. */
  private generation = 0
  private lastBeat = 0
  private lastX = Number.NaN
  private lastScroll = Number.NaN
  private visibleWidth = 0
  private pausedUntil = Number.NEGATIVE_INFINITY

  constructor(createEngraverFn?: typeof createEngraver) {
    this.createEngraverFn = createEngraverFn ?? createEngraver
  }

  private readonly pauseAutoScroll = (): void => {
    this.pausedUntil = performance.now() + USER_SCROLL_PAUSE_MS
    this.lastScroll = Number.NaN
  }

  mount(container: HTMLElement): void {
    if (this.dom) this.unmount()
    const style = document.createElement('style')
    style.textContent = CSS
    const scroll = document.createElement('div')
    scroll.className = 'score-scroll'
    const page = document.createElement('div')
    page.className = 'score-page'
    const cursor = document.createElement('div')
    cursor.className = 'score-cursor'
    page.append(cursor)
    scroll.append(page)
    container.append(style, scroll)
    scroll.addEventListener('pointerdown', this.pauseAutoScroll)
    scroll.addEventListener('touchstart', this.pauseAutoScroll, {
      passive: true,
    })
    scroll.addEventListener('wheel', this.pauseAutoScroll, { passive: true })
    let observer: ResizeObserver | null = null
    if ('ResizeObserver' in globalThis) {
      observer = new ResizeObserver(() => {
        const wasHidden = this.visibleWidth === 0
        this.visibleWidth = scroll.clientWidth
        // Every position reads as 0 while the score is hidden, so they are read again when it is shown.
        if (wasHidden && this.visibleWidth > 0) this.measure()
      })
      observer.observe(scroll)
    }
    this.dom = { style, scroll, page, cursor, observer }
  }

  unmount(): void {
    const dom = this.dom
    this.generation++
    this.dropScore()
    this.pausedUntil = Number.NEGATIVE_INFINITY
    if (!dom) return
    dom.scroll.removeEventListener('pointerdown', this.pauseAutoScroll)
    dom.scroll.removeEventListener('touchstart', this.pauseAutoScroll)
    dom.scroll.removeEventListener('wheel', this.pauseAutoScroll)
    dom.observer?.disconnect()
    dom.style.remove()
    dom.scroll.remove()
    this.dom = null
  }

  async load(song: Song): Promise<void> {
    const dom = this.dom
    if (!dom) throw new Error(MOUNT_FIRST)
    const gen = ++this.generation
    this.pausedUntil = Number.NEGATIVE_INFINITY
    const notation = song.notation
    if (!notation) {
      this.dropScore()
      return
    }
    let engraver: ScoreEngraver | null = null
    try {
      engraver = await this.createEngraverFn()
      if (gen !== this.generation) return
      const text = engraver.render(notation.xml, this.zoom)
      this.dropScore()
      this.place(dom, text, song)
      this.engraver = engraver
      engraver = null
    } catch (error) {
      if (gen !== this.generation) return
      this.dropScore()
      throw error
    } finally {
      engraver?.destroy()
    }
  }

  clear(): void {
    this.generation++
    this.dropScore()
  }

  /** Safe every frame: no layout and no engraver call. */
  update(beat: number): void {
    this.lastBeat = beat
    const dom = this.dom
    const cursor = this.cursor
    if (!dom || !cursor) return
    const x = cursor.xAt(beat)
    if (x === null) return
    // Only the cursor's transform is skipped for small moves. Scrolling must still run while the beat is still.
    if (!(Math.abs(x - this.lastX) < MIN_MOVE_PX)) {
      this.lastX = x
      dom.cursor.style.transform = `translateX(${x}px)`
    }
    if (performance.now() < this.pausedUntil) return
    const target = Math.max(0, x - this.visibleWidth * CURSOR_VIEW_FRACTION)
    if (Math.abs(target - this.lastScroll) < MIN_MOVE_PX) return
    this.lastScroll = target
    dom.scroll.scrollLeft = target
  }

  setNoteState(symbolIds: readonly string[], state: ScoreNoteState): void {
    for (const id of symbolIds) {
      if (state === 'pending') this.states.delete(id)
      else this.states.set(id, state)
      paint(this.elements.get(id), state)
    }
  }

  resetStates(): void {
    for (const id of this.states.keys()) paint(this.elements.get(id), 'pending')
    this.states.clear()
  }

  async setZoom(percent: number): Promise<void> {
    if (!Number.isFinite(percent)) return
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, percent))
    if (zoom === this.zoom) return
    this.zoom = zoom
    // Without a loaded score, the value is only saved for the next load.
    const song = this.song
    const engraver = this.engraver
    const dom = this.dom
    if (!song || !engraver || !dom || !song.notation) return
    try {
      this.place(dom, engraver.render(song.notation.xml, zoom), song)
    } catch (error) {
      this.dropScore()
      throw error
    }
  }

  /** Draws SVG text in the page, finds its notes and sets the cursor. Keeps note states. */
  private place(dom: Dom, text: string, song: Song): void {
    const svg = sanitizeScore(text)
    this.svg?.remove()
    this.svg = svg
    dom.page.insertBefore(svg, dom.cursor)

    const wanted = new Set<string>()
    let noteCount = 0
    for (const part of song.parts) {
      for (const note of part.notes) {
        noteCount++
        for (const id of note.symbolIds) wanted.add(id)
      }
    }
    const elements = new Map<string, Element>()
    dom.page.querySelectorAll('[id]').forEach((el) => {
      if (wanted.has(el.id)) elements.set(el.id, el)
    })

    // As before: at least one note's first symbol must be on the page.
    const matched = song.parts.some((part) =>
      part.notes.some((n) => n.symbolIds[0] !== undefined && elements.has(n.symbolIds[0]))
    )
    if (noteCount > 0 && !matched) throw new Error(NOT_MATCHED)

    this.elements = elements
    this.song = song
    this.visibleWidth = dom.scroll.clientWidth
    for (const [id, state] of this.states) paint(elements.get(id), state)
    this.measure()
  }

  /** Reads each note's position and places the cursor. Runs on load, on zoom and when the score is shown. */
  private measure(): void {
    const dom = this.dom
    const song = this.song
    if (!dom || !song) return
    const pageLeft = dom.page.getBoundingClientRect().left
    const anchors: ScoreAnchor[] = []
    for (const part of song.parts) {
      for (const note of part.notes) {
        const first = note.symbolIds[0]
        const el = first === undefined ? undefined : this.elements.get(first)
        if (!el) continue
        const rect = el.getBoundingClientRect()
        anchors.push({
          beat: note.startBeat,
          x: rect.left + rect.width / 2 - pageLeft,
        })
      }
    }
    this.cursor = new ScoreCursor(anchors)
    this.lastX = Number.NaN
    this.lastScroll = Number.NaN
    this.update(this.lastBeat)
  }

  /** Removes the score and destroys its engraver. Does not change the generation. */
  private dropScore(): void {
    this.svg?.remove()
    this.svg = null
    this.engraver?.destroy()
    this.engraver = null
    this.song = null
    this.cursor = null
    this.elements = new Map()
    this.states.clear()
    this.lastX = Number.NaN
  }
}
