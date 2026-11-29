// @vitest-environment node
import { describe, it, expect } from 'vitest'
import createVerovioModule from 'verovio/wasm'
import { VerovioToolkit } from 'verovio/esm'
import { createEngraver } from '../../src/render/verovio'

// Two staves in one part. n1 has an <alter> and an <accidental>, n1-n2 is a tie,
// n3 is a dotted beamed note, n5 is a rest, and n6 is in staff 2.
const SCORE = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>
      <note id="n1"><pitch><step>C</step><alter>1</alter><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><accidental>sharp</accidental><staff>1</staff><notations><tied type="start"/></notations></note>
      <note id="n2"><pitch><step>C</step><alter>1</alter><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff><notations><tied type="stop"/></notations></note>
      <note id="n3"><pitch><step>D</step><octave>4</octave></pitch><duration>3</duration><voice>1</voice><type>eighth</type><dot/><staff>1</staff><beam number="1">begin</beam></note>
      <note id="n4"><pitch><step>E</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>eighth</type><staff>1</staff><beam number="1">end</beam></note>
      <backup><duration>8</duration></backup>
      <note id="n5"><rest/><duration>4</duration><voice>2</voice><type>quarter</type><staff>2</staff></note>
      <note id="n6"><pitch><step>C</step><octave>3</octave></pitch><duration>8</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>`

describe('real Verovio engine', () => {
  it('renders MusicXML ids and notation with the real engine', async () => {
    const module = await createVerovioModule()
    const toolkit = new VerovioToolkit(module)
    try {
      // The engine returns 1, not true, although its types say boolean.
      expect(
        toolkit.setOptions({
          breaks: 'none',
          adjustPageWidth: true,
          adjustPageHeight: true,
          header: 'none',
          footer: 'none',
          svgViewBox: false,
          scale: 45,
        })
      ).toBeTruthy()
      expect(toolkit.loadData(SCORE)).toBeTruthy()
      expect(toolkit.getPageCount()).toBe(1)
      const svg = toolkit.renderToSVG(1)

      for (const id of ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']) {
        expect(svg).toContain(`id="${id}"`)
      }
      expect(svg).toMatch(/class="accid"[\s\S]*?<use/)
      expect(svg).toContain('class="beam"')
      expect(svg).toContain('class="tie"')
      expect(svg).toContain('class="dots"')
      expect(svg).toContain('class="rest"')
    } finally {
      toolkit.destroy()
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
})
