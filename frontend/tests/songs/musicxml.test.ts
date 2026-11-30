import { describe, it, expect } from 'vitest'
import { normalizeSong } from '../../src/songs/model'
import { parseMusicXML } from '../../src/songs/musicxml'

/** Parses a score and checks that the saved-song check accepts it unchanged. */
function parseChecked(xml: string) {
  const song = parseMusicXML(xml)
  expect(normalizeSong(song)).toEqual(song)
  return song
}

describe('musicxml parser', () => {
  it('parses partwise musicxml with chords', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise>
  <part-list><score-part id="P1"><part-name>Test</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
      <note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration></note>
    </measure>
  </part>
</score-partwise>`
    const song = parseChecked(xml)
    expect(song.parts.length).toBe(1)
    expect(song.parts[0]?.notes.length).toBeGreaterThan(1)
  })

  it('handles backup and forward', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise>
  <part-list><score-part id="P1"><part-name>Test</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
      <backup><duration>4</duration></backup>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>2</duration></note>
    </measure>
  </part>
</score-partwise>`
    const song = parseChecked(xml)
    expect(song.parts.length).toBe(1)
    expect(song.parts[0]?.notes.length).toBeGreaterThan(0)
  })

  it('merges tied notes', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise>
  <part-list><score-part id="P1"><part-name>Test</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><tie type="start"/></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><tie type="stop"/></note>
    </measure>
  </part>
</score-partwise>`
    const song = parseChecked(xml)
    expect(song.parts[0]?.notes.length).toBe(1)
    expect(song.parts[0]?.notes[0]?.beats).toBeGreaterThanOrEqual(0.25) // combined
  })

  it('handles accidentals via alter', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise>
  <part-list><score-part id="P1"><part-name>Test</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <note><pitch><step>C</step><octave>4</octave><alter>1</alter></pitch><duration>4</duration></note>
    </measure>
  </part>
</score-partwise>`
    const song = parseChecked(xml)
    expect(song.parts[0]?.notes[0]?.midi).toBe(61) // C#4
  })

  it('keeps the numerator and denominator', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise>
  <part-list><score-part id="P1"><part-name>Test</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>6</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>3</duration></note>
    </measure>
  </part>
</score-partwise>`
    const song = parseChecked(xml)
    expect(song.meters).toEqual([{ beat: 0, numerator: 6, denominator: 8 }])
    expect(song.source).toBe('musicxml')
  })

  it('trusts only a tempo the score states', () => {
    const body = `<score-partwise>
  <part-list><score-part id="P1"><part-name>Test</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
    </measure>
  </part>
</score-partwise>`
    const unstated = parseChecked(`<?xml version="1.0"?>\n${body}`)
    expect(unstated.bpm).toBe(100)
    expect(unstated.bpmTrusted).toBe(false)

    const stated = parseChecked(
      `<?xml version="1.0"?>\n${body.replace('<measure number="1">', '<measure number="1"><direction><sound tempo="66"/></direction>')}`
    )
    expect(stated.bpm).toBe(66)
    expect(stated.bpmTrusted).toBe(true)
  })
})

const INVALID = "That doesn't look like valid MusicXML."
const BODY = `<score-partwise>
  <part-list><score-part id="P1"><part-name>Test</part-name></score-part></part-list>
  <part id="P1"><measure number="1"><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
</score-partwise>`

describe('musicxml entity check', () => {
  it.each([
    ['an internal DTD subset', `<!DOCTYPE score-partwise [ ]>\n${BODY}`],
    ['an entity declared in the DTD subset', `<!DOCTYPE score-partwise [<!ENTITY a "b">]>\n${BODY}`],
    ['a subset hidden behind a CDATA-like literal', `<!DOCTYPE score-partwise SYSTEM "<![CDATA[" [<!ENTITY a "b">]>\n${BODY}`],
    ['a subset after a quoted ">"', `<!DOCTYPE score-partwise SYSTEM ">" [ ]>\n${BODY}`],
    ['a subset hidden behind a quoted comment start', `<!DOCTYPE score-partwise SYSTEM "<!--" [ <!----> ]>\n${BODY}`],
    ['an entity after a processing instruction in the prolog', `<?pi ?><!DOCTYPE score-partwise [<!ENTITY a "b">]>\n${BODY}`],
  ])('rejects %s', (_, xml) => {
    expect(() => parseMusicXML(xml)).toThrow(INVALID)
  })

  it.each([
    ['a comment before the DOCTYPE that mentions an entity', `<!-- <!ENTITY a "b"> -->\n<!DOCTYPE score-partwise SYSTEM "x.dtd">\n${BODY}`],
    ['a comment before the root that mentions an entity', `<!-- <!ENTITY a "b"> -->\n${BODY}`],
    ['entity text inside a CDATA section', BODY.replace('<part-name>Test</part-name>', '<part-name><![CDATA[<!ENTITY a "b">]]></part-name>')],
    ['a normal PUBLIC header', `<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n${BODY}`],
    ['a SYSTEM literal containing ">" and "["', `<!DOCTYPE score-partwise SYSTEM "a>[b">\n${BODY}`],
    ['a SYSTEM literal containing "<![CDATA["', `<!DOCTYPE score-partwise SYSTEM "<![CDATA[">\n${BODY}`],
  ])('accepts %s', (_, xml) => {
    parseChecked(xml)
  })
})
