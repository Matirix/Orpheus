import { describe, expect, it } from 'vitest'
import { MAX_MEASURES, normalizeSong } from '../../src/songs/model'
import { decodeMusicXML, ensureNoteIds, parseMusicXML } from '../../src/songs/musicxml'

interface NoteOpts {
  id?: string
  staff?: number
  voice?: number
  chord?: boolean
  tie?: 'start' | 'stop'
  grace?: boolean
  extra?: string
}

/** A note such as 'C4', 'C#4' or 'Db4'. A null pitch is a rest. */
function note(pitch: string | null, duration: number, o: NoteOpts = {}): string {
  const id = o.id === undefined ? '' : ` id="${o.id}"`
  let pitchXml = '<rest/>'
  if (pitch !== null) {
    const m = /^([A-G])(#|b)?(-?\d)$/.exec(pitch)
    if (!m) throw new Error(`bad test pitch ${pitch}`)
    const alter = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0
    pitchXml = `<pitch><step>${m[1]}</step>${alter ? `<alter>${alter}</alter>` : ''}<octave>${m[3]}</octave></pitch>`
  }
  return [
    `<note${id}>`,
    o.grace ? '<grace/>' : '',
    o.chord ? '<chord/>' : '',
    pitchXml,
    `<duration>${duration}</duration>`,
    o.tie ? `<tie type="${o.tie}"/>` : '',
    o.voice === undefined ? '' : `<voice>${o.voice}</voice>`,
    o.staff === undefined ? '' : `<staff>${o.staff}</staff>`,
    o.extra ?? '',
    '</note>',
  ].join('')
}

function timeXml(spec: string): string {
  const [beats, type] = spec.split('/')
  return `<time><beats>${beats}</beats><beat-type>${type}</beat-type></time>`
}

function attributes(opts: { divisions?: number; time?: string; staves?: number }): string {
  return [
    '<attributes>',
    opts.divisions === undefined ? '' : `<divisions>${opts.divisions}</divisions>`,
    opts.staves === undefined ? '' : `<staves>${opts.staves}</staves>`,
    opts.time === undefined ? '' : timeXml(opts.time),
    '</attributes>',
  ].join('')
}

function measure(number: string, body: string, attrs = ''): string {
  return `<measure number="${number}"${attrs}>${body}</measure>`
}

/** A complete partwise score; `parts` holds each part's measures. */
function score(parts: string[], names?: string[]): string {
  const partNames = names ?? parts.map((_, i) => `Part ${i + 1}`)
  const list = partNames
    .map((n, i) => `<score-part id="P${i + 1}"><part-name>${n}</part-name></score-part>`)
    .join('')
  const body = parts.map((m, i) => `<part id="P${i + 1}">${m}</part>`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><part-list>${list}</part-list>${body}</score-partwise>`
}

/** Parses a score and checks that the saved-song check accepts it unchanged. */
function parseChecked(xml: string) {
  const song = parseMusicXML(xml)
  expect(normalizeSong(song)).toEqual(song)
  return song
}

/** A one-part score whose measures are given in order. */
function onePart(...measures: string[]): string {
  return score([measures.join('')])
}

function notationIds(xml: string): string[] {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  return Array.from(doc.getElementsByTagName('*'))
    .map((el) => el.getAttribute('id'))
    .filter((id): id is string => id !== null)
}

function noteIds(xml: string): string[] {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  return Array.from(doc.getElementsByTagName('note')).map((el) => el.getAttribute('id') ?? '')
}

const ONE_PART = score([
  measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 1) + note('D4', 1)),
])

const TIE_AND_REPEAT = score([
  measure(
    '1',
    attributes({ divisions: 1, time: '4/4' }) +
      '<barline location="left"><repeat direction="forward"/></barline>' +
      note('D4', 2) +
      note('C4', 2, { tie: 'start' }),
  ) +
  measure(
    '2',
    '<barline location="right"><repeat direction="backward" times="2"/></barline>' +
      note('C4', 2, { tie: 'stop' }) +
      note('G4', 2),
  ),
])

const ENDINGS = score([
  measure(
    '1',
    attributes({ divisions: 1, time: '4/4' }) +
      '<barline location="left"><repeat direction="forward"/></barline>' +
      note('C4', 4),
  ) +
  measure(
    '2',
    '<barline location="left"><ending number="1" type="start">1.</ending></barline>' +
      note('D4', 4) +
      '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>',
  ) +
  measure(
    '3',
    '<barline location="left"><ending number="2" type="start">2.</ending></barline>' +
      note('E4', 4) +
      '<barline location="right"><ending number="2" type="discontinue"/></barline>',
  ),
])

// Every fixture below must parse, and its result must pass normalizeSong.
const FIXTURES: Record<string, string> = {
  'one part': ONE_PART,
  'ties and a repeat': TIE_AND_REPEAT,
  'endings': ENDINGS,
  'a backup and two staves': score([
    measure(
      '1',
      attributes({ divisions: 1, time: '4/4', staves: 2 }) +
        note('C4', 2, { staff: 1 }) +
        '<backup><duration>2</duration></backup>' +
        note('C3', 2, { staff: 2 }),
    ),
  ]),
}

describe('musicxml notation', () => {
  it('assigns stable unique note ids', () => {
    const xml = score([
      measure(
        '1',
        attributes({ divisions: 1, time: '4/4' }) +
          '<direction id="dup"><direction-type><words>x</words></direction-type></direction>' +
          note('C4', 1, { id: 'n1' }) +
          note('E4', 1) +
          note('G4', 1, { id: '1bad' }) +
          note('D4', 1, { id: 'n1' }) +
          note('C5', 1, { id: 'dup' }),
      ),
    ])

    const song = parseChecked(xml)

    expect(song.parts[0]?.notes.map((n) => n.symbolIds[0])).toEqual([
      'n1',
      'orph-n1',
      'orph-n2',
      'orph-n3',
      'orph-n4',
    ])
    const ids = noteIds(song.notation?.xml ?? '')
    expect(ids).toHaveLength(5)
    expect(new Set(ids).size).toBe(ids.length)
    expect(parseChecked(xml).notation).toEqual(song.notation)

    // A generated id must skip one that the file already uses.
    const generated = parseChecked(
      onePart(measure('1', attributes({ divisions: 1, time: '4/4' }) + '<direction id="orph-n0"/>' + note('C4', 4))),
    )
    expect(generated.parts[0]?.notes[0]?.symbolIds).toEqual(['orph-n1'])
  })

  it('keeps notation and links practice notes to it', () => {
    const xml = score([
      measure(
        '1',
        attributes({ divisions: 2, time: '4/4' }) +
          note('C#4', 2, { id: 'n1', extra: '<accidental>sharp</accidental><beam number="1">begin</beam>' }) +
          note('D4', 2, { id: 'n2', extra: '<beam number="1">end</beam>' }) +
          note(null, 4, { id: 'n3' }) +
          note('E4', 3, { id: 'n4', tie: 'start', extra: '<dot/>' }),
      ) +
      measure(
        '2',
        attributes({}) +
          note('E4', 1, { id: 'n5', tie: 'stop' }) +
          note('F4', 4, { id: 'n6', voice: 2 }),
      ),
    ])

    const song = parseChecked(xml)
    const notation = song.notation?.xml ?? ''

    for (const tag of ['<rest', '<beam', '<dot', '<tie', '<accidental>sharp</accidental>', '<voice>2</voice>']) {
      expect(notation).toContain(tag)
    }
    const ids = notationIds(notation)
    const symbols = song.parts.flatMap((p) => p.notes.flatMap((n) => n.symbolIds))
    for (const symbol of symbols) expect(ids).toContain(symbol)
    expect(song.parts[0]?.notes.find((n) => n.symbolIds.includes('n1'))?.midi).toBe(61)
  })

  it('does not round tuplets', () => {
    const xml = score([
      measure('1', attributes({ divisions: 3, time: '4/4' }) + note('C4', 1) + note('D4', 1) + note('E4', 1)),
    ])

    const starts = parseChecked(xml).parts[0]?.notes.map((n) => n.startBeat) ?? []

    expect(starts[1]).toBeCloseTo(1 / 3, 6)
    expect(starts[2]).toBeCloseTo(2 / 3, 6)
  })

  it('builds measures in quarter-note beats', () => {
    const xml = score([
      measure(
        '1',
        attributes({ divisions: 2, time: '4/4' }) + note('C4', 2),
        ' implicit="yes"',
      ) +
        measure('2', attributes({ time: '3+2/8' }) + note('D4', 5)) +
        measure('3', attributes({ time: '6/8' }) + note('E4', 6)),
      measure('1', attributes({ divisions: 2 }) + note(null, 2)) + measure('2', note('G3', 4)),
    ])

    const song = parseChecked(xml)

    expect(song.meters).toEqual([
      { beat: 0, numerator: 4, denominator: 4 },
      { beat: 1, numerator: 5, denominator: 8 },
      { beat: 3.5, numerator: 6, denominator: 8 },
    ])
    expect(song.measures).toEqual([
      { number: '1', startBeat: 0, beats: 1 },
      { number: '2', startBeat: 1, beats: 2.5 },
      { number: '3', startBeat: 3.5, beats: 3 },
    ])
    expect(song.parts[0]?.notes.map((n) => [n.midi, n.startBeat, n.beats])).toEqual([
      [60, 0, 1],
      [62, 1, 2.5],
      [64, 3.5, 3],
    ])
    expect(song.parts[1]?.notes.map((n) => n.startBeat)).toEqual([1])

    // A first measure numbered "0" with no implicit flag is a pickup.
    const pickup = parseChecked(
      onePart(
        measure('0', attributes({ divisions: 1, time: '4/4' }) + note('C4', 1)),
        measure('1', note('D4', 4)),
      ),
    )
    expect(pickup.measures.map((m) => m.beats)).toEqual([1, 4])
    // Numbered from 1, the same short first measure keeps its full meter length.
    const numbered = parseChecked(
      onePart(
        measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 1)),
        measure('2', note('D4', 4)),
      ),
    )
    expect(numbered.measures.map((m) => m.beats)).toEqual([4, 4])
    // A measure longer than its meter keeps its real length, so the next one starts later.
    const overfull = parseChecked(
      onePart(
        measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 6)),
        measure('2', note('D4', 4)),
      ),
    )
    expect(overfull.measures.map((m) => m.startBeat)).toEqual([0, 6])
  })

  it('joins ties without joining repeated passes', () => {
    const song = parseChecked(TIE_AND_REPEAT)
    const c4 = song.parts[0]?.notes.filter((n) => n.midi === 60) ?? []

    // Each pass gets its own note; the tie inside a pass is one note with both symbols.
    expect(c4.map((n) => n.id)).toEqual(['orph-n1@1', 'orph-n1@2'])
    expect(c4.map((n) => n.beats)).toEqual([4, 4])
    expect(c4.map((n) => n.symbolIds)).toEqual([
      ['orph-n1', 'orph-n2'],
      ['orph-n1', 'orph-n2'],
    ])
    expect(c4.map((n) => n.startBeat)).toEqual([2, 10])

    // The jump breaks the tie: the start in measure 2 never meets its stop in measure 3.
    const jumped = parseChecked(
      onePart(
        measure('1', attributes({ divisions: 1, time: '4/4' }) + '<barline location="left"><repeat direction="forward"/></barline>' + note('E4', 4)),
        measure(
          '2',
          '<barline location="left"><ending number="1" type="start">1.</ending></barline>' +
            note('C4', 4, { tie: 'start' }) +
            '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>',
        ),
        measure(
          '3',
          '<barline location="left"><ending number="2" type="start">2.</ending></barline>' +
            note('C4', 4, { tie: 'stop' }) +
            '<barline location="right"><ending number="2" type="discontinue"/></barline>',
        ),
      ),
    )
    const jumpedC4 = jumped.parts[0]?.notes.filter((n) => n.midi === 60).map((n) => [n.startBeat, n.beats])
    expect(jumpedC4).toEqual([[4, 4], [12, 4]])

    // Ties written only as <notations><tied>, with no <tie> element.
    const tiedInNotations = parseChecked(
      onePart(
        measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 4, { extra: '<notations><tied type="start"/></notations>' })),
        measure('2', note('C4', 4, { extra: '<notations><tied type="stop"/></notations>' })),
      ),
    )
    expect(tiedInNotations.parts[0]?.notes.map((n) => n.beats)).toEqual([8])
  })

  it('merges unisons only within one hand', () => {
    const xml = score([
      measure(
        '1',
        attributes({ divisions: 1, time: '4/4', staves: 2 }) +
          note('C4', 4, { id: 'u1', staff: 1, voice: 1 }) +
          '<backup><duration>4</duration></backup>' +
          note('C4', 2, { id: 'u2', staff: 1, voice: 2 }) +
          '<backup><duration>2</duration></backup>' +
          note('C4', 4, { id: 'l1', staff: 2, voice: 5 }),
      ),
    ])

    const c4 = parseChecked(xml).parts[0]?.notes.filter((n) => n.midi === 60) ?? []

    expect(c4.length).toBe(2)
    const right = c4.find((n) => n.hand === 'right')
    const left = c4.find((n) => n.hand === 'left')
    expect(right?.symbolIds).toEqual(['u1', 'u2'])
    expect(right?.beats).toBe(4)
    expect(left?.symbolIds).toEqual(['l1'])
  })

  it('assigns hands from staves or part names', () => {
    const staves = measure(
      '1',
      attributes({ divisions: 1, time: '4/4', staves: 2 }) +
        note('C4', 1, { staff: 1 }) +
        '<backup><duration>1</duration></backup>' +
        note('D4', 1, { staff: 2 }),
    )
    const single = (body: string) => measure('1', attributes({ divisions: 1 }) + note(body, 1))
    const xml = score(
      [staves, single('C3'), single('D3'), single('E4')],
      ['Piano', 'Piano LH', 'Piano R.H.', 'Melody']
    )

    const parts = parseChecked(xml).parts

    expect(parts[0]?.notes.map((n) => n.hand)).toEqual(['right', 'left'])
    expect(parts[1]?.notes[0]?.hand).toBe('left')
    expect(parts[2]?.notes[0]?.hand).toBe('right')
    expect(parts[3]?.notes[0]?.hand).toBeNull()
  })

  it('reads sound and metronome tempos', () => {
    const soundXml = score([
      measure(
        '1',
        attributes({ divisions: 1, time: '4/4' }) +
          '<sound tempo="90"/>' +
          note('C4', 2) +
          '<direction><sound tempo="120"/></direction>' +
          note('D4', 2),
      ),
    ])
    const sound = parseChecked(soundXml)
    expect(sound.bpm).toBe(90)
    expect(sound.bpmTrusted).toBe(true)
    expect(sound.tempos).toEqual([
      { beat: 0, bpm: 90 },
      { beat: 2, bpm: 120 },
    ])

    const metronome = (unit: string, perMinute: number, dots = '') =>
      score([
        measure(
          '1',
          attributes({ divisions: 1, time: '4/4' }) +
            `<direction><direction-type><metronome><beat-unit>${unit}</beat-unit>${dots}<per-minute>${perMinute}</per-minute></metronome></direction-type></direction>` +
            note('C4', 4),
        ),
      ])
    expect(parseChecked(metronome('quarter', 60, '<beat-unit-dot/>')).bpm).toBe(90)
    expect(parseChecked(metronome('eighth', 120)).bpm).toBe(60)
    expect(parseChecked(metronome('half', 50)).bpm).toBe(100)
    expect(parseChecked(metronome('quarter', 60, '<beat-unit-dot/><beat-unit-dot/>')).bpm).toBeCloseTo(105, 6)

    const plain = parseChecked(
      score([measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 4))])
    )
    expect(plain.bpm).toBe(100)
    expect(plain.bpmTrusted).toBe(false)
    expect(plain.tempos).toEqual([{ beat: 0, bpm: 100 }])

    const late = parseChecked(
      score([measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 2) + '<sound tempo="120"/>' + note('D4', 2))])
    )
    expect(late.tempos).toEqual([
      { beat: 0, bpm: 120 },
      { beat: 2, bpm: 120 },
    ])

    // A sound tempo in the same direction wins over a metronome mark.
    const both = parseChecked(
      onePart(
        measure(
          '1',
          attributes({ divisions: 1, time: '4/4' }) +
            '<direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>60</per-minute></metronome></direction-type><sound tempo="100"/></direction>' +
            note('C4', 4),
        ),
      ),
    )
    expect(both.tempos).toEqual([{ beat: 0, bpm: 100 }])
  })

  it('reports unsupported notation once', () => {
    const xml = score(
      [
        measure(
          '1',
          attributes({ divisions: 1, time: '4/4' }) +
            note('C4', 2) +
            note('C9', 1) +
            '<note><duration>1</duration></note>' +
            '<direction><sound dacapo="yes"/></direction>' +
            '<attributes><time><beats>3</beats><beat-type>4</beat-type></time></attributes>',
        ) + measure('2', '<sound dacapo="yes"/>' + note('C4', 4)),
        measure(
          '1',
          attributes({ divisions: 1 }) +
            // A second part with several beat groups (2/4 then 3/8) and an unreadable meter.
            '<attributes><time><beats>2</beats><beat-type>4</beat-type><beats>3</beats><beat-type>8</beat-type></time></attributes>' +
            '<attributes><time><beats>x</beats><beat-type>4</beat-type></time></attributes>' +
            note('E4', 4),
        ),
      ],
      ['Piano', 'Other']
    )

    const warnings = parseChecked(xml).warnings

    expect(warnings.filter((w) => w.startsWith('Da capo'))).toHaveLength(1)
    expect(warnings.filter((w) => w.startsWith('Some notes'))).toHaveLength(1)
    expect(warnings.filter((w) => w.startsWith('A time signature changes'))).toHaveLength(1)
    expect(warnings.filter((w) => w.startsWith('The parts give'))).toHaveLength(1)
    expect(warnings.filter((w) => w.startsWith('A time signature with several'))).toHaveLength(1)
    expect(warnings.filter((w) => w.startsWith('A time signature could not'))).toHaveLength(1)
    expect(new Set(warnings).size).toBe(warnings.length)

    // Each repeat warning appears once, from a score that causes it.
    const repeatsDiffer = parseChecked(
      score(
        [
          measure('1', attributes({ divisions: 1, time: '4/4' }) + '<barline location="right"><repeat direction="backward"/></barline>' + note('C4', 4)),
          measure('1', attributes({ divisions: 1, time: '4/4' }) + note('D4', 4)),
        ],
        ['Piano', 'Other'],
      ),
    )
    expect(repeatsDiffer.warnings.filter((w) => w.startsWith('The parts have different repeat'))).toHaveLength(1)
    const longRepeats = parseChecked(
      score([
        Array.from({ length: 501 }, (_, i) =>
          measure(
            String(i + 1),
            (i === 0 ? attributes({ divisions: 1, time: '4/4' }) : '') +
              '<barline location="right"><repeat direction="backward" times="10"/></barline>' +
              note('C4', 4),
          ),
        ).join(''),
      ]),
    )
    expect(longRepeats.warnings.filter((w) => w.startsWith('The repeats make'))).toHaveLength(1)
  })

  it('rejects unsafe or unplayable files', () => {
    const plainScore = score([measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 4))])

    // Each case: the file, and the message it must fail with.
    const rejected: [string, string, string][] = [
      [
        'an entity definition',
        `<?xml version="1.0"?><!DOCTYPE score-partwise [<!ENTITY x "y">]>${plainScore.slice(plainScore.indexOf('<score-partwise'))}`,
        "That doesn't look like valid MusicXML.",
      ],
      ['invalid XML', '<score-partwise><part-list></score-partwise', "That doesn't look like valid MusicXML."],
      [
        'a timewise file',
        '<score-timewise><measure number="1"></measure></score-timewise>',
        'Only score-partwise MusicXML is supported.',
      ],
      [
        'a backup before beat 0',
        score([measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 1) + '<backup><duration>2</duration></backup>')]),
        'moves back before the start of measure 1',
      ],
      [
        'a file with no notes to play',
        score([measure('1', attributes({ divisions: 1, time: '4/4' }) + note(null, 4))]),
        'No playable piano notes were found.',
      ],
      [
        'a measure too long to play',
        score([measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 20004))]),
        'That score could not be read as a song.',
      ],
      [
        'an unsupported meter',
        score([measure('1', attributes({ divisions: 1, time: '33/4' }) + note('C4', 4))]),
        'Meter 33/4 is not supported',
      ],
      [
        'too many measures',
        score([
          Array.from({ length: MAX_MEASURES + 1 }, (_, i) =>
            measure(String(i + 1), note('C4', 1))
          ).join(''),
        ]),
        `A song can have at most ${MAX_MEASURES} measures`,
      ],
    ]
    for (const [name, xml, message] of rejected) {
      expect(() => parseMusicXML(xml), name).toThrow(message)
    }
    // A comment before the root may mention an entity: it is only a comment (C-05b).
    const commented = score([
      measure('1', attributes({ divisions: 1, time: '4/4' }) + note('C4', 4)),
    ]).replace('<score-partwise', '<!-- <!ENTITY x "y"> -->\n<score-partwise')
    expect(parseChecked(commented).parts[0]?.notes.length).toBe(1)
  })

  it('skips grace and cue notes without moving the position', () => {
    const xml = onePart(
      measure(
        '1',
        attributes({ divisions: 1, time: '4/4' }) +
          '<note><grace/><pitch><step>C</step><octave>4</octave></pitch></note>' +
          '<note><cue/><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration></note>' +
          note('D4', 4),
      ),
    )
    const notes = parseChecked(xml).parts[0]?.notes.map((n) => [n.midi, n.startBeat])
    expect(notes).toEqual([[62, 0]])
  })

  it('plays the first and second endings in order', () => {
    const song = parseChecked(ENDINGS)
    expect(song.measures.map((m) => m.number)).toEqual(['1', '2', '1', '3'])
  })

  it('reads repeats and endings on either barline', () => {
    const plain = attributes({ divisions: 1, time: '4/4' })
    // A stop on the left of measure 3 closes ending 1, so measures 3 and 4 play once.
    const closedOnLeft = onePart(
      measure('1', plain + note('C4', 4)),
      measure(
        '2',
        '<barline location="left"><ending number="1" type="start">1.</ending></barline>' +
          note('D4', 4) +
          '<barline location="right"><repeat direction="backward"/></barline>',
      ),
      measure('3', '<barline location="left"><ending number="1" type="stop"/></barline>' + note('E4', 4)),
      measure('4', note('F4', 4)),
    )
    expect(parseChecked(closedOnLeft).measures.map((m) => m.number)).toEqual(['1', '2', '1', '3', '4'])

    // A forward repeat on the right of measure 1 starts measure 2, not measure 1.
    const forwardOnRight = onePart(
      measure('1', plain + '<barline location="right"><repeat direction="forward"/></barline>' + note('C4', 4)),
      measure('2', note('D4', 4) + '<barline location="right"><repeat direction="backward"/></barline>'),
      measure('3', note('E4', 4)),
    )
    expect(parseChecked(forwardOnRight).measures.map((m) => m.number)).toEqual(['1', '2', '2', '3'])

    // A forward repeat on the left of measure 2 still starts measure 2.
    const forwardOnLeft = onePart(
      measure('1', plain + note('C4', 4)),
      measure(
        '2',
        '<barline location="left"><repeat direction="forward"/></barline>' +
          note('D4', 4) +
          '<barline location="right"><repeat direction="backward"/></barline>',
      ),
      measure('3', note('E4', 4)),
    )
    expect(parseChecked(forwardOnLeft).measures.map((m) => m.number)).toEqual(['1', '2', '2', '3'])
  })

  it('round-trips every fixture through normalizeSong', () => {
    for (const [name, xml] of Object.entries(FIXTURES)) {
      const song = parseMusicXML(xml)
      expect(normalizeSong(song), name).toEqual(song)
    }
  })

  it('rejects a backup that moves before beat 0', () => {
    expect(() =>
      parseMusicXML(
        score([measure('1', attributes({ divisions: 1, time: '4/4' }) + '<backup><duration>1</duration></backup>' + note('C4', 1))])
      )
    ).toThrow('moves back before the start of measure 1')
  })

  it('reads a UTF-8 or UTF-16 file with a byte-order mark', () => {
    const text = FIXTURES['one part'] ?? ''
    const utf16le = new Uint8Array([0xff, 0xfe, ...Array.from(text).flatMap((ch) => {
      const c = ch.charCodeAt(0)
      return [c & 0xff, c >> 8]
    })])
    expect(decodeMusicXML(utf16le.buffer)).toBe(text)
    expect(decodeMusicXML(new TextEncoder().encode(text).buffer)).toBe(text)
    expect(() => decodeMusicXML(new Uint8Array([0xff, 0xfe, 0x00]).buffer)).toThrow('not text')
  })

  it('gives every note element a unique id', () => {
    const doc = new DOMParser().parseFromString(
      score([measure('1', note('C4', 1, { id: 'a' }) + note('C4', 1, { id: 'a' }) + note('D4', 1))]),
      'application/xml'
    )
    ensureNoteIds(doc)
    const ids = Array.from(doc.getElementsByTagName('note')).map((n) => n.getAttribute('id'))
    expect(new Set(ids).size).toBe(3)
    expect(ids[0]).toBe('a')
  })
})
