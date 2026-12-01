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
  vi.unstubAllGlobals()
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
      <use id="ext-xlink" xlink:href="https://evil.example/z"/>
      <set id="el-set" attributeName="fill"/>
      <animateMotion id="el-motion" path="M0 0"/>
      <animateTransform id="el-transform" attributeName="transform"/>
      <animateColor id="el-color" attributeName="fill"/>
      <path id="style-local" d="M0 0" style="fill: url(#glyph)"/>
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
    expect(page?.querySelector('#ext-xlink')?.hasAttribute('xlink:href')).toBe(
      false
    )
    for (const id of ['el-set', 'el-motion', 'el-transform', 'el-color']) {
      expect(page?.querySelector(`#${id}`)).toBeNull()
    }
    expect(page?.querySelector('#style-local')?.getAttribute('style')).toBe(
      'fill: url(#glyph)'
    )
  })

  it('updates without layout or engraving', async () => {
    const engraver = engraverFor()
    // Repeated passes are placed by their first symbol, and every pass gets an anchor.
    layout({ a1: 100, a2: 300, a3: 900 })
    const passes = new ScoreView(() => Promise.resolve(engraverFor()))
    const passHost = mountView(passes)
    await passes.load(
      songOf('a1,a2,a3', [
        noteAt(0, ['a1']),
        noteAt(2, ['a2', 'a3']),
        noteAt(4, ['a1']),
        noteAt(6, ['a2', 'a3']),
      ])
    )
    for (const [beat, x] of [
      [2, 305],
      [3, 305],
      [4, 105],
      [5, 205],
    ] as const) {
      passes.update(beat)
      expect(cursorOf(passHost).style.transform).toBe(`translateX(${x}px)`)
    }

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

    // A zoom redraws the score, and a reset must have cleared the states it would restore.
    await view.setZoom(60)
    expect(container.querySelectorAll('[data-state]').length).toBe(0)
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

    // A zoom before the first load is used by that load. Zoom calls in a row end at the last value, with one page.
    layout({ a1: 100, a2: 300 })
    const first = engraverFor()
    const second = engraverFor()
    const zoomView = new ScoreView(
      vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    )
    const zoomHost = mountView(zoomView)
    await zoomView.setZoom(50)
    await zoomView.load(songOf('a1,a2', [noteAt(0, ['a1']), noteAt(2, ['a2'])]))
    expect(first.render).toHaveBeenLastCalledWith('a1,a2', 50)
    zoomView.update(1)
    expect(cursorOf(zoomHost).style.transform).toBe('translateX(205px)')
    layout({ a1: 200, a2: 600 })
    await Promise.all([
      zoomView.setZoom(55),
      zoomView.setZoom(60),
      zoomView.setZoom(70),
    ])
    expect(first.render).toHaveBeenLastCalledWith('a1,a2', 70)
    expect(zoomHost.querySelectorAll('.score-page > svg').length).toBe(1)
    expect(cursorOf(zoomHost).style.transform).toBe('translateX(405px)')

    // A failed zoom clears the page and destroys the engraver. The next load uses the zoom that was set.
    first.render.mockImplementation(() => {
      throw new Error('boom')
    })
    await expect(zoomView.setZoom(40)).rejects.toThrow('boom')
    expect(zoomHost.querySelector('svg')).toBeNull()
    expect(first.destroy).toHaveBeenCalledOnce()
    await zoomView.load(songOf('a1,a2', [noteAt(0, ['a1']), noteAt(2, ['a2'])]))
    expect(second.render).toHaveBeenLastCalledWith('a1,a2', 40)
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

    // Malformed SVG, notes that cannot be matched, and a song with no notation each leave the page clean.
    const malformed = engraverFor(
      () => '<svg xmlns="http://www.w3.org/2000/svg"><g id="n1">'
    )
    const badSvg = new ScoreView(() => Promise.resolve(malformed))
    const badHost = mountView(badSvg)
    await expect(
      badSvg.load(songOf('n1', [noteAt(0, ['n1'])]))
    ).rejects.toThrow('The score could not be displayed.')
    expect(malformed.destroy).toHaveBeenCalledOnce()
    expect(badHost.querySelector('svg')).toBeNull()

    const unmatched = engraverFor(() => svgFor(['z']))
    const noMatch = new ScoreView(() => Promise.resolve(unmatched))
    const noMatchHost = mountView(noMatch)
    await expect(
      noMatch.load(songOf('n1', [noteAt(0, ['n1'])]))
    ).rejects.toThrow("The score's notes could not be matched.")
    expect(unmatched.destroy).toHaveBeenCalledOnce()
    expect(noMatchHost.querySelector('svg')).toBeNull()

    const plain = engraverFor()
    const withoutNotation = new ScoreView(() => Promise.resolve(plain))
    const plainHost = mountView(withoutNotation)
    await withoutNotation.load(songOf('a1', [noteAt(0, ['a1'])]))
    expect(plainHost.querySelector('svg')).not.toBeNull()
    await withoutNotation.load(songOf(null, [noteAt(0, ['a1'])]))
    expect(plainHost.querySelector('svg')).toBeNull()

    // A 200 px view puts the cursor at 30% of the width. Resizing changes the target, and unmount removes everything.
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(200)
    let resizeCallback: () => void = () => {}
    const disconnectSpy = vi.fn()
    class FakeResizeObserver {
      constructor(callback: () => void) {
        resizeCallback = callback
      }
      observe(): void {}
      disconnect(): void {
        disconnectSpy()
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const addSpy = vi.spyOn(HTMLElement.prototype, 'addEventListener')
    layout({ a1: 10, a2: 500 })
    const sized = engraverFor()
    const sizedView = new ScoreView(() => Promise.resolve(sized))
    const sizedHost = mountView(sizedView)
    const sizedScroll = scrollOf(sizedHost)
    const scrollWrites = recordScroll(sizedScroll)
    const removeSpy = vi.spyOn(sizedScroll, 'removeEventListener')
    await sizedView.load(
      songOf('a1,a2', [noteAt(0, ['a1']), noteAt(4, ['a2'])])
    )
    expect(scrollWrites).toEqual([0])
    sizedView.update(4)
    expect(scrollWrites).toEqual([0, 445])
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(400)
    resizeCallback()
    sizedView.update(4)
    expect(scrollWrites.at(-1)).toBe(385)

    sizedView.unmount()
    expect(disconnectSpy).toHaveBeenCalledOnce()
    expect(sized.destroy).toHaveBeenCalledOnce()
    const added = addSpy.mock.calls.filter(([type]) =>
      ['pointerdown', 'touchstart', 'wheel'].includes(type)
    )
    expect(removeSpy.mock.calls.map(([type]) => type).sort()).toEqual([
      'pointerdown',
      'touchstart',
      'wheel',
    ])
    for (const [type, listener] of removeSpy.mock.calls) {
      expect(listener).toBe(added.find(([t]) => t === type)?.[1])
    }
  })

  it('reads note positions again when a hidden score is shown', async () => {
    let resize: () => void = () => {}
    class FakeResizeObserver {
      constructor(callback: () => void) {
        resize = callback
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    // A hidden score has no width, and every position reads as 0.
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(0)
    const view = new ScoreView(() => Promise.resolve(engraverFor()))
    const host = mountView(view)
    await view.load(songOf('a1,a2', [noteAt(0, ['a1']), noteAt(4, ['a2'])]))

    layout({ a1: 10, a2: 500 })
    width.mockReturnValue(200)
    resize()
    view.update(4)
    expect(cursorOf(host).style.transform).toBe('translateX(505px)')
    vi.unstubAllGlobals()
    width.mockRestore()
  })

})

