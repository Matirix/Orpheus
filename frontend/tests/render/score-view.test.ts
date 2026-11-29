import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScoreView } from '../../src/render/score-view'
import type { ScoreEngraver } from '../../src/render/verovio'
import type { Note, Song } from '../../src/songs/types'

// Fake engraver: the "xml" is a comma list of symbol ids, drawn as one <g> each.
function svgFor(ids: readonly string[]): string {
  const groups = ids.map(
    (id) => `<g id="${id}" class="note"><path d="M0 0"/></g>`
  )
  return `<svg xmlns="http://www.w3.org/2000/svg">${groups.join('')}</svg>`
}

function engraverFor(
  render: (xml: string, zoom: number) => string = (xml) =>
    svgFor(xml.split(','))
) {
  return { render: vi.fn(render), destroy: vi.fn() }
}

function noteAt(startBeat: number, symbolIds: string[]): Note {
  return {
    id: symbolIds[0] ?? 'none',
    midi: 60,
    startBeat,
    beats: 1,
    hand: 'right',
    symbolIds,
  }
}

function songOf(xml: string | null, notes: Note[]): Song {
  return {
    version: 2,
    source: 'musicxml',
    draft: false,
    bpm: 120,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 4, denominator: 4 }],
    tempos: [{ beat: 0, bpm: 120 }],
    measures: [],
    parts: [{ name: 'Piano', notes }],
    notation: xml === null ? null : { xml },
    warnings: [],
  }
}

/** Symbol id -> left edge in the page. Each symbol is 10 px wide, so its centre is left + 5. */
function layout(positions: Record<string, number>): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: Element) {
      const left = positions[this.id] ?? 0
      return {
        left,
        top: 0,
        right: left + 10,
        bottom: 10,
        width: 10,
        height: 10,
        x: left,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    }
  )
}

function mountView(view: ScoreView): HTMLElement {
  const container = document.createElement('div')
  document.body.append(container)
  view.mount(container)
  return container
}

function cursorOf(container: HTMLElement): HTMLElement {
  const cursor = container.querySelector<HTMLElement>('.score-cursor')
  if (!cursor) throw new Error('no cursor')
  return cursor
}

function scrollOf(container: HTMLElement): HTMLElement {
  const scroll = container.querySelector<HTMLElement>('.score-scroll')
  if (!scroll) throw new Error('no scroll element')
  return scroll
}

/** Records every write to scrollLeft, because jsdom does not scroll. */
function recordScroll(scroll: HTMLElement): number[] {
  const writes: number[] = []
  let value = 0
  Object.defineProperty(scroll, 'scrollLeft', {
    configurable: true,
    get: () => value,
    set: (v: number) => {
      writes.push(v)
      value = v
    },
  })
  return writes
}

beforeEach(() => {
  layout({})
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('ScoreView', () => {
  it('lets only the latest load change the page', async () => {
    let resolveA!: (engraver: ScoreEngraver) => void
    let resolveB!: (engraver: ScoreEngraver) => void
    let resolveC!: (engraver: ScoreEngraver) => void
    let rejectD!: (error: Error) => void
    const create = vi
      .fn<() => Promise<ScoreEngraver>>()
      .mockImplementationOnce(() => new Promise((r) => (resolveA = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveB = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveC = r)))
      .mockImplementationOnce(
        () => new Promise((_, reject) => (rejectD = reject))
      )
    const view = new ScoreView(create)
    const container = mountView(view)
    const engraverA = engraverFor()
    const engraverB = engraverFor()
    const engraverC = engraverFor()

    const first = view.load(
      songOf('a1,a2', [noteAt(0, ['a1']), noteAt(2, ['a2'])])
    )
    const second = view.load(songOf('b1', [noteAt(0, ['b1'])]))
    resolveB(engraverB)
    await second
    resolveA(engraverA)
    await first

    expect(container.querySelector('#b1')).not.toBeNull()
    expect(container.querySelector('#a1')).toBeNull()
    expect(engraverA.render).not.toHaveBeenCalled()
    expect(engraverA.destroy).toHaveBeenCalledOnce()

    // A load that is still running when clear() is called must not draw later.
    const third = view.load(songOf('c1', [noteAt(0, ['c1'])]))
    view.clear()
    resolveC(engraverC)
    await third
    expect(container.querySelector('svg')).toBeNull()
    expect(engraverC.render).not.toHaveBeenCalled()

    // A cancelled load that then fails resolves quietly instead of rejecting.
    const fourth = view.load(songOf('d1', [noteAt(0, ['d1'])]))
    view.unmount()
    rejectD(new Error('late failure'))
    await expect(fourth).resolves.toBeUndefined()
  })

  it('sanitises generated SVG', async () => {
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">
      <script>alert(2)</script>
      <foreignObject><div>x</div></foreignObject>
      <animate attributeName="fill"/>
      <image href="http://evil.example/x.png"/>
      <style>.bad { background: url(http://evil.example/x.png) }</style>
      <style>@import "http://evil.example/x.css";</style>
      <style>.ok { fill: #000 } .local { fill: url(#glyph) }</style>
      <g id="n1" class="note" style="fill: url(https://evil.example/x)" onclick="alert(3)">
        <use xlink:href="#glyph" href="https://evil.example/y"/>
        <a href="javascript:alert(4)"><path d="M0 0"/></a>
      </g>
      <g id="glyph"><path d="M0 0"/></g>
      <path id="pres-url" d="M0 0" fill="url(https://evil.example/f)"/>
      <path id="pres-escape" d="M0 0" fill="\\75rl(https://evil.example/g)"/>
      <path id="pres-local" d="M0 0" fill="url(#glyph)"/>
      <path id="curl1" d="M0 0"/>
    </svg>`
    const view = new ScoreView(() =>
      Promise.resolve(engraverFor(() => hostile))
    )
    const container = mountView(view)
    await view.load(songOf('x', [noteAt(0, ['n1'])]))

    const page = container.querySelector('.score-page')
    expect(page?.querySelector('script')).toBeNull()
    expect(page?.querySelector('foreignObject')).toBeNull()
    expect(page?.querySelector('animate')).toBeNull()
    expect(page?.querySelector('image')).toBeNull()
    expect(page?.querySelector('svg')?.hasAttribute('onload')).toBe(false)

    const styles = [...(page?.querySelectorAll('style') ?? [])].map(
      (s) => s.textContent
    )
    expect(styles.some((s) => s?.includes('evil.example'))).toBe(false)
    expect(styles.some((s) => s?.includes('@import'))).toBe(false)
    expect(styles.some((s) => s?.includes('.ok'))).toBe(true)

    const note = page?.querySelector('#n1')
    expect(note?.hasAttribute('onclick')).toBe(false)
    expect(note?.hasAttribute('style')).toBe(false)
    const use = note?.querySelector('use')
    expect(use?.getAttribute('xlink:href')).toBe('#glyph')
    expect(use?.hasAttribute('href')).toBe(false)
    expect(note?.querySelector('a')?.hasAttribute('href')).toBe(false)
    expect(page?.querySelector('#glyph')).not.toBeNull()
    // Presentation attributes are read as CSS, so a url() there is removed too.
    expect(page?.querySelector('#pres-url')?.hasAttribute('fill')).toBe(false)
    expect(page?.querySelector('#pres-escape')?.hasAttribute('fill')).toBe(
      false
    )
    expect(page?.querySelector('#pres-local')?.getAttribute('fill')).toBe(
      'url(#glyph)'
    )
    expect(page?.querySelector('#curl1')).not.toBeNull()
  })

  it('updates without layout or engraving', async () => {
    const engraver = engraverFor()
    layout({ a1: 100, a2: 300 })
    const view = new ScoreView(() => Promise.resolve(engraver))
    const container = mountView(view)
    await view.load(songOf('a1,a2', [noteAt(0, ['a1']), noteAt(2, ['a2'])]))
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    const widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get')
    const renderCalls = engraver.render.mock.calls.length
    rectSpy.mockClear()
    widthSpy.mockClear()

    for (let i = 0; i < 600; i++) view.update((i % 200) / 50)

    expect(engraver.render).toHaveBeenCalledTimes(renderCalls)
    expect(rectSpy).not.toHaveBeenCalled()
    expect(widthSpy).not.toHaveBeenCalled()
    expect(cursorOf(container).style.transform).not.toBe('')
  })

  it('does not fight user scrolling', async () => {
    // Centres at x 105 (beat 0) and 505 (beat 4): 100 px per beat.
    layout({ a1: 100, a2: 500 })
    const view = new ScoreView(() => Promise.resolve(engraverFor()))
    const container = mountView(view)
    const scroll = scrollOf(container)
    const writes = recordScroll(scroll)
    await view.load(songOf('a1,a2', [noteAt(0, ['a1']), noteAt(4, ['a2'])]))
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)

    view.update(0)
    expect(writes).toEqual([105])

    now = 1100
    scroll.dispatchEvent(new Event('pointerdown'))
    view.update(1)
    view.update(2)
    expect(writes).toEqual([105])
    expect(cursorOf(container).style.transform).toBe('translateX(305px)')

    now = 3999 // still inside the three-second pause
    view.update(3)
    expect(writes).toEqual([105])
    expect(cursorOf(container).style.transform).toBe('translateX(405px)')

    now = 4100 // the pause has ended
    view.update(3.5)
    expect(writes).toEqual([105, 455])

    // The beat is still, as in Wait mode: each input pauses scrolling for three seconds, then the view returns.
    for (const [index, type] of [
      'pointerdown',
      'touchstart',
      'wheel',
    ].entries()) {
      const t = 10000 + index * 10000
      now = t
      const before = writes.length
      scroll.dispatchEvent(new Event(type))
      view.update(3.5)
      now = t + 2999
      view.update(3.5)
      expect(writes.length).toBe(before)
      now = t + 3000
      view.update(3.5)
      expect(writes.slice(before)).toEqual([455])
    }

    // A new load resets the pause, so the score follows the cursor again at once.
    scroll.dispatchEvent(new Event('pointerdown'))
    const before = writes.length
    await view.load(songOf('a1,a2', [noteAt(0, ['a1']), noteAt(4, ['a2'])]))
    expect(writes.length).toBeGreaterThan(before)
  })

  it('updates only changed note states', async () => {
    const view = new ScoreView(() => Promise.resolve(engraverFor()))
    const container = mountView(view)
    // Missed notes need dashes that show at any zoom, not only colour (lengths are engraver units).
    expect(container.querySelector('style')?.textContent).toContain(
      'stroke-width: 40; stroke-dasharray: 90 60'
    )
    await view.load(
      songOf('a1,a2,b1,c1', [
        noteAt(0, ['a1', 'a2']),
        noteAt(1, ['b1']),
        noteAt(2, ['c1']),
      ])
    )
    const setSpy = vi.spyOn(Element.prototype, 'setAttribute')
    const removeSpy = vi.spyOn(Element.prototype, 'removeAttribute')
    const stateOf = (id: string): string | null =>
      container.querySelector(`#${id}`)?.getAttribute('data-state') ?? null

    view.setNoteState(['a1', 'a2'], 'hit')
    expect(stateOf('a1')).toBe('hit')
    expect(stateOf('a2')).toBe('hit')
    expect(stateOf('b1')).toBeNull()
    expect(setSpy).toHaveBeenCalledTimes(2)

    setSpy.mockClear()
    view.setNoteState(['a1'], 'hit') // already hit: no DOM write
    expect(setSpy).not.toHaveBeenCalled()

    view.setNoteState(['b1'], 'missed')
    view.setNoteState(['a1'], 'pending')
    expect(stateOf('a1')).toBeNull()
    expect(stateOf('b1')).toBe('missed')

    removeSpy.mockClear()
    view.resetStates()
    expect(stateOf('b1')).toBeNull()
    expect(stateOf('a2')).toBeNull()
    expect(container.querySelectorAll('[data-state]').length).toBe(0)
    // Only symbols that had a state are touched: a2 and b1 here, not c1.
    expect(removeSpy).toHaveBeenCalledTimes(2)
    expect(stateOf('c1')).toBeNull()
  })

  it('keeps position and note states when zooming', async () => {
    const engraver = engraverFor()
    layout({ a1: 100, a2: 300 })
    const view = new ScoreView(() => Promise.resolve(engraver))
    const container = mountView(view)
    await view.load(songOf('a1,a2', [noteAt(0, ['a1']), noteAt(2, ['a2'])]))
    view.setNoteState(['a1'], 'hit')
    view.update(1) // cursor at x 205 (between 105 and 305)
    expect(cursorOf(container).style.transform).toBe('translateX(205px)')

    await view.setZoom(60)
    expect(engraver.render).toHaveBeenLastCalledWith('a1,a2', 60)
    expect(container.querySelector('#a1')?.getAttribute('data-state')).toBe(
      'hit'
    )
    expect(cursorOf(container).style.transform).toBe('translateX(205px)')

    const calls = engraver.render.mock.calls.length
    await view.setZoom(60) // same value: no redraw
    expect(engraver.render.mock.calls.length).toBe(calls)

    await view.setZoom(10)
    expect(engraver.render).toHaveBeenLastCalledWith('a1,a2', 30)
    await view.setZoom(200)
    expect(engraver.render).toHaveBeenLastCalledWith('a1,a2', 80)
  })

  it('cleans up failed and unmounted scores', async () => {
    const good = engraverFor()
    let fail = false
    const bad = engraverFor(() => {
      if (fail) throw new Error('boom')
      return svgFor(['b1'])
    })
    const engravers = [good, bad]
    const view = new ScoreView(() =>
      Promise.resolve(engravers.shift() as ScoreEngraver)
    )
    const container = mountView(view)
    await view.load(songOf('a1', [noteAt(0, ['a1'])]))
    expect(container.querySelector('#a1')).not.toBeNull()

    fail = true
    await expect(view.load(songOf('b1', [noteAt(0, ['b1'])]))).rejects.toThrow(
      'boom'
    )
    expect(container.querySelector('svg')).toBeNull()
    expect(good.destroy).toHaveBeenCalledOnce()
    expect(bad.destroy).toHaveBeenCalledOnce()

    view.unmount()
    expect(container.children.length).toBe(0)

    await expect(view.load(songOf('a1', [noteAt(0, ['a1'])]))).rejects.toThrow(
      'Mount the score before loading it.'
    )
  })
})
