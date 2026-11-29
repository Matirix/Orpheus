// @vitest-environment node
import { afterEach, describe, it, expect, vi } from 'vitest'
import createVerovioModule from 'verovio/wasm'
import { VerovioToolkit } from 'verovio/esm'
import { createEngraver } from '../../src/render/verovio'

// One part, two staves, 3/4, 4 divisions per quarter. Staff 1 is n1-n4 and
// staff 2 is n5-n6. n1 has an <accidental>, n1-n2 is a tie, n3 is a dotted
// eighth with a beam, n4 is a 16th with a beam, n5 is a quarter rest, and n6
// is a half note in staff 2.
const SCORE = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>4</divisions><key><fifths>0</fifths></key><time><beats>3</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>
      <note id="n1"><pitch><step>C</step><alter>1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type><accidental>sharp</accidental><staff>1</staff><notations><tied type="start"/></notations></note>
      <note id="n2"><pitch><step>C</step><alter>1</alter><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type><staff>1</staff><notations><tied type="stop"/></notations></note>
      <note id="n3"><pitch><step>D</step><octave>4</octave></pitch><duration>3</duration><voice>1</voice><type>eighth</type><dot/><staff>1</staff><beam number="1">begin</beam></note>
      <note id="n4"><pitch><step>E</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type><staff>1</staff><beam number="1">end</beam></note>
      <backup><duration>12</duration></backup>
      <note id="n5"><rest/><duration>4</duration><voice>2</voice><type>quarter</type><staff>2</staff></note>
      <note id="n6"><pitch><step>C</step><octave>3</octave></pitch><duration>8</duration><voice>2</voice><type>half</type><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>`

// Each symbol, the pattern that must match it, and the one change that must remove it.
const SYMBOLS: [
  name: string,
  pattern: RegExp,
  change: (xml: string) => string,
][] = [
  [
    'accidental',
    /class="accid"[^>]*>\s*<use/,
    (xml) => xml.replace('<accidental>sharp</accidental>', ''),
  ],
  [
    'beam',
    /class="beam"[^>]*>\s*<polygon/,
    (xml) => xml.replace(/<beam number="1">(begin|end)<\/beam>/g, ''),
  ],
  [
    'tie',
    /class="tie"[^>]*>\s*<path/,
    (xml) =>
      xml.replace(/<notations><tied type="(start|stop)"\/><\/notations>/g, ''),
  ],
  ['dots', /class="dots"[^>]*>\s*<ellipse/, (xml) => xml.replace('<dot/>', '')],
  [
    'rest',
    /class="rest"[^>]*>\s*<use/,
    (xml) =>
      xml.replace(
        /<note id="n5">[\s\S]*?<\/note>/,
        '<forward><duration>4</duration></forward>'
      ),
  ],
]

async function renderOnce(xml: string): Promise<string> {
  const module = await createVerovioModule()
  const toolkit = new VerovioToolkit(module)
  try {
    // The engine returns 1, not true, although its types say boolean.
    toolkit.setOptions({
      breaks: 'none',
      adjustPageWidth: true,
      adjustPageHeight: true,
      header: 'none',
      footer: 'none',
      svgViewBox: false,
      scale: 45,
    })
    expect(toolkit.loadData(xml)).toBeTruthy()
    expect(toolkit.getPageCount()).toBe(1)
    return toolkit.renderToSVG(1)
  } finally {
    toolkit.destroy()
  }
}

afterEach(() => {
  vi.doUnmock('verovio/wasm')
  vi.doUnmock('verovio/esm')
  vi.resetModules()
})

describe('real Verovio engine', () => {
  it('renders MusicXML ids and notation with the real engine', async () => {
    const svg = await renderOnce(SCORE)

    for (const id of ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']) {
      expect(svg).toContain(`id="${id}"`)
    }
    for (const [name, pattern] of SYMBOLS) {
      expect(svg, name).toMatch(pattern)
    }

    // Removing a symbol's source must remove that symbol.
    for (const [name, pattern, change] of SYMBOLS) {
      const without = await renderOnce(change(SCORE))
      expect(without, `${name} without its source`).not.toMatch(pattern)
    }
  })

  it('createEngraver renders one page and can be destroyed twice', async () => {
    const engraver = await createEngraver()
    const svg = engraver.render(SCORE, 45)
    expect(svg).toContain('id="n1"')
    expect(() => engraver.render('<not-music/>', 45)).toThrow(
      'The score could not be displayed.'
    )
    engraver.destroy()
    engraver.destroy()
    expect(() => engraver.render(SCORE, 45)).toThrow(
      'The score could not be displayed.'
    )
  })

  it('retries a failed load and shares the loaded module', async () => {
    vi.resetModules()
    let loads = 0
    const createModule = vi.fn(async () => {
      loads++
      if (loads === 1) throw new Error('network')
      return {}
    })
    // A fake toolkit with two pages, so a single-page render must fail.
    class FakeToolkit {
      setOptions(): void {}
      loadData(): number {
        return 1
      }
      getPageCount(): number {
        return 2
      }
      renderToSVG(): string {
        return '<svg/>'
      }
      destroy(): void {}
    }
    vi.doMock('verovio/wasm', () => ({ default: createModule }))
    vi.doMock('verovio/esm', () => ({ VerovioToolkit: FakeToolkit }))
    const fresh = await import('../../src/render/verovio')

    await expect(fresh.createEngraver()).rejects.toThrow(
      'The score could not be displayed.'
    )
    const first = await fresh.createEngraver()
    const second = await fresh.createEngraver()
    expect(createModule).toHaveBeenCalledTimes(2)
    expect(() => first.render(SCORE, 45)).toThrow(
      'The score could not be displayed.'
    )
    second.destroy()
  })
})
