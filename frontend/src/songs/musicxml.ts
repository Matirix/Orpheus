import { MAX_MEASURES, isSupportedMeter, meterBeats, normalizeSong } from './model'
import { performedOrder, type RepeatMark } from './repeats'
import type { Hand, Measure, MeterChange, Note, Part, Song, TempoChange } from './types'

const INVALID_FILE = "That doesn't look like valid MusicXML."
const NOT_PARTWISE = 'Only score-partwise MusicXML is supported.'
const NO_NOTES = 'No playable piano notes were found.'
const UNREADABLE = 'That score could not be read as a song.'

/** Two note starts closer than this are the same moment; ties and unisons use it too. */
const TIME_TOLERANCE = 1e-4
const BACKUP_TOLERANCE = 1e-9
const MAX_ENDING = 99
const JUMP_ATTRIBUTES = ['dacapo', 'dalsegno', 'tocoda', 'fine'] as const

const STEP_SEMITONES: ReadonlyMap<string, number> = new Map([
  ['C', 0],
  ['D', 2],
  ['E', 4],
  ['F', 5],
  ['G', 7],
  ['A', 9],
  ['B', 11],
])
const BEAT_UNITS: ReadonlyMap<string, number> = new Map([
  ['whole', 4],
  ['half', 2],
  ['quarter', 1],
  ['eighth', 0.5],
  ['16th', 0.25],
])

type WarningCode =
  | 'conflicting-meters'
  | 'mid-measure-meter'
  | 'complex-meter'
  | 'invalid-meter'
  | 'conflicting-repeats'
  | 'repeats-truncated'
  | 'jumps-ignored'
  | 'unsupported-pitches'

const WARNING_TEXT: Readonly<Record<WarningCode, string>> = {
  'conflicting-meters': "The parts give different time signatures. The first part's are used.",
  'mid-measure-meter': 'A time signature changes inside a measure. It starts with the next measure.',
  'complex-meter': 'A time signature with several beat groups is read from its first group only.',
  'invalid-meter': 'A time signature could not be read, so the previous one is kept.',
  'conflicting-repeats': "The parts have different repeat signs. The first part's are used.",
  'repeats-truncated': 'The repeats make the score too long, so the rest of it is not played.',
  'jumps-ignored': 'Da capo and coda jumps are not played.',
  'unsupported-pitches':
    'Some notes are outside the piano range or have an unsupported pitch, so they are left out.',
}

interface Meter {
  numerator: number
  denominator: number
}

interface Item {
  start: number // beats from the start of the measure
  beats: number
  midi: number
  staff: number
  voice: string
  symbolId: string
  tieStart: boolean
  tieStop: boolean
}

interface Tempo {
  pos: number
  bpm: number
  fromSound: boolean
}

interface MeasureScan {
  number: string | null
  implicit: boolean
  used: number // furthest position reached in the measure, in beats
  hasNote: boolean
  items: Item[]
  tempos: Tempo[]
  startMeter: Meter | null
  midMeter: Meter | null // applies to the next measure
}

interface PartScan {
  name: string
  staffCount: number
  measures: MeasureScan[]
  measureEls: Element[]
}

interface PartState {
  divisions: number
  staffCount: number
}

interface RawNote {
  seq: number
  id: string
  part: number
  midi: number
  start: number // absolute played beat
  beats: number
  hand: Hand | null
  ids: string[]
}

interface TempoEntry {
  beat: number
  bpm: number
  part: number
  seq: number
  fromSound: boolean
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

function kids(el: Element | null | undefined, tag: string): Element[] {
  return el ? Array.from(el.children).filter((child) => child.tagName === tag) : []
}

function kid(el: Element | null | undefined, tag: string): Element | undefined {
  return kids(el, tag)[0]
}

function textOf(el: Element | undefined): string | null {
  return el?.textContent?.trim() ?? null
}

/** A duration in divisions, or 0 when it is missing, negative or not a number. */
function durationOf(el: Element | undefined): number {
  const value = Number(textOf(el))
  return Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Gives every note an id that no other element uses. Ids that are already
 * valid and unused are kept. Note ids are the links Verovio draws from.
 */
export function ensureNoteIds(doc: Document): void {
  const elements = Array.from(doc.getElementsByTagName('*'))
  const taken = new Set<string>()
  for (const el of elements) {
    const id = el.getAttribute('id')
    if (id !== null) taken.add(id)
  }
  const seen = new Set<string>()
  let index = 0
  for (const el of elements) {
    const id = el.getAttribute('id')
    if (el.tagName !== 'note') {
      if (id !== null) seen.add(id)
      continue
    }
    if (id === null || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(id) || seen.has(id)) {
      let n = index
      while (taken.has(`orph-n${n}`)) n++
      const fresh = `orph-n${n}`
      taken.add(fresh)
      el.setAttribute('id', fresh)
      seen.add(fresh)
    } else {
      seen.add(id)
    }
    index++
  }
}

/** Decodes UTF-8, or UTF-16 that starts with a byte-order mark. Throws for other text. */
export function decodeMusicXML(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2))
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2))
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('That file is not text. Save it as UTF-8 or UTF-16 MusicXML.')
  }
}

function partNames(root: Element): Map<string, string> {
  const names = new Map<string, string>()
  for (const sp of kids(kid(root, 'part-list'), 'score-part')) {
    const id = sp.getAttribute('id')
    if (id) names.set(id, textOf(kid(sp, 'part-name')) || 'Part')
  }
  return names
}

function beatsSum(text: string | null): number | null {
  if (!text) return null
  const groups = text.split('+').map((s) => s.trim())
  if (!groups.every((s) => /^\d+$/.test(s))) return null
  const total = groups.reduce((sum, s) => sum + Number(s), 0)
  return total > 0 ? total : null
}

/** Reads one <time>. Unreadable values are a warning; values the player cannot use are an error. */
function readMeter(time: Element, warnings: Set<WarningCode>): Meter | null {
  const beats = kids(time, 'beats')
  const types = kids(time, 'beat-type')
  const numerator = beatsSum(textOf(beats[0]))
  const denominator = Number(textOf(types[0]))
  if (numerator === null || beats.length === 0 || types.length === 0 || !Number.isInteger(denominator)) {
    warnings.add('invalid-meter')
    return null
  }
  if (beats.length > 1 || types.length > 1) warnings.add('complex-meter')
  if (!isSupportedMeter({ numerator, denominator })) {
    throw new Error(
      `Meter ${numerator}/${denominator} is not supported: use a numerator from 1 to 32 and a denominator of 1, 2, 4, 8, 16 or 32.`
    )
  }
  return { numerator, denominator }
}

function staffOf(el: Element): number {
  const staff = Number(textOf(kid(el, 'staff')))
  return Number.isInteger(staff) && staff >= 1 ? staff : 1
}

function pitchOf(pitch: Element | undefined): number | null {
  if (!pitch) return null
  const step = textOf(kid(pitch, 'step')) ?? ''
  const octave = textOf(kid(pitch, 'octave')) ?? ''
  const semitones = STEP_SEMITONES.get(step)
  const alter = Number(textOf(kid(pitch, 'alter')) || '0')
  if (semitones === undefined || !/^-?\d+$/.test(octave) || !Number.isInteger(alter)) return null
  const midi = 12 * (Number(octave) + 1) + semitones + alter
  return midi >= 21 && midi <= 108 ? midi : null
}

function tieFlags(el: Element): { start: boolean; stop: boolean } {
  const types = [
    ...kids(el, 'tie'),
    ...kids(el, 'notations').flatMap((n) => kids(n, 'tied')),
  ].map((t) => t.getAttribute('type'))
  return { start: types.includes('start'), stop: types.includes('stop') }
}

function metronomeBpm(met: Element): number | null {
  const unit = BEAT_UNITS.get(textOf(kid(met, 'beat-unit')) ?? '')
  const perMinute = Number(textOf(kid(met, 'per-minute')))
  if (unit === undefined || !Number.isFinite(perMinute) || perMinute <= 0) return null
  const dots = kids(met, 'beat-unit-dot').length
  return perMinute * unit * (2 - 2 ** -dots)
}

function readSound(sound: Element, pos: number, scan: MeasureScan, warnings: Set<WarningCode>): void {
  const bpm = Number(sound.getAttribute('tempo'))
  if (Number.isFinite(bpm) && bpm > 0) scan.tempos.push({ pos, bpm, fromSound: true })
  for (const name of JUMP_ATTRIBUTES) {
    const value = sound.getAttribute(name)
    if (value !== null && value !== 'no') warnings.add('jumps-ignored')
  }
}

function scanMeasure(m: Element, state: PartState, warnings: Set<WarningCode>): MeasureScan {
  const scan: MeasureScan = {
    number: m.getAttribute('number'),
    implicit: m.getAttribute('implicit') === 'yes',
    used: 0,
    hasNote: false,
    items: [],
    tempos: [],
    startMeter: null,
    midMeter: null,
  }
  let pos = 0
  let lastStart: number | null = null // start of the last non-chord note in this measure

  for (const el of Array.from(m.children)) {
    switch (el.tagName) {
      case 'attributes': {
        const divisions = Number(textOf(kid(el, 'divisions')))
        if (Number.isFinite(divisions) && divisions > 0) state.divisions = divisions
        const staves = Number(textOf(kid(el, 'staves')))
        if (Number.isInteger(staves) && staves > state.staffCount) state.staffCount = staves
        for (const time of kids(el, 'time')) {
          const meter = readMeter(time, warnings)
          if (!meter) continue
          if (pos > 0) {
            scan.midMeter = meter
            warnings.add('mid-measure-meter')
          } else {
            scan.startMeter = meter
          }
        }
        break
      }
      case 'backup': {
        pos -= durationOf(kid(el, 'duration')) / state.divisions
        if (pos < -BACKUP_TOLERANCE) {
          throw new Error(
            `The score moves back before the start of measure ${m.getAttribute('number') ?? ''}, so its notes cannot be placed.`
          )
        }
        pos = Math.max(0, pos)
        break
      }
      case 'forward': {
        pos += durationOf(kid(el, 'duration')) / state.divisions
        scan.used = Math.max(scan.used, pos)
        break
      }
      case 'note': {
        scan.hasNote = true
        state.staffCount = Math.max(state.staffCount, staffOf(el))
        if (kid(el, 'grace') || kid(el, 'cue')) break

        const beats = durationOf(kid(el, 'duration')) / state.divisions
        const continuesChord: boolean = kid(el, 'chord') !== undefined && lastStart !== null
        const start: number = continuesChord ? (lastStart ?? pos) : pos
        if (!continuesChord) {
          lastStart = start
          pos += beats
        }
        scan.used = Math.max(scan.used, start + beats)

        if (kid(el, 'rest') || kid(el, 'unpitched')) break
        const midi = pitchOf(kid(el, 'pitch'))
        if (midi === null) {
          warnings.add('unsupported-pitches')
          break
        }
        if (beats <= 0) break
        const tie = tieFlags(el)
        scan.items.push({
          start,
          beats,
          midi,
          staff: staffOf(el),
          voice: textOf(kid(el, 'voice')) || '1',
          symbolId: el.getAttribute('id') ?? '',
          tieStart: tie.start,
          tieStop: tie.stop,
        })
        break
      }
      case 'direction': {
        for (const sound of kids(el, 'sound')) readSound(sound, pos, scan, warnings)
        for (const type of kids(el, 'direction-type')) {
          for (const met of kids(type, 'metronome')) {
            const bpm = metronomeBpm(met)
            if (bpm !== null) scan.tempos.push({ pos, bpm, fromSound: false })
          }
        }
        break
      }
      case 'sound':
        readSound(el, pos, scan, warnings)
        break
    }
  }
  return scan
}

function scanPart(el: Element, name: string, warnings: Set<WarningCode>): PartScan {
  const measureEls = kids(el, 'measure')
  const state: PartState = { divisions: 1, staffCount: 1 }
  const measures = measureEls.map((m) => scanMeasure(m, state, warnings))
  return { name, staffCount: state.staffCount, measures, measureEls }
}

function handFromName(name: string): Hand | null {
  const left = /(?:^|[^a-z])(?:left hand|left|lh|l\.h\.)(?![a-z])/i.test(name)
  const right = /(?:^|[^a-z])(?:right hand|right|rh|r\.h\.)(?![a-z])/i.test(name)
  if (left === right) return null
  return left ? 'left' : 'right'
}

function handOf(part: PartScan, staff: number): Hand | null {
  if (part.staffCount >= 2) return staff === 1 ? 'right' : staff === 2 ? 'left' : null
  return handFromName(part.name)
}

function endingNumbers(text: string): number[] {
  const found = new Set<number>()
  for (const token of text.split(/[\s,]+/)) {
    const t = token.replace(/\.$/, '')
    const range = /^(\d+)-(\d+)$/.exec(t)
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (from >= 1 && to <= MAX_ENDING && from <= to) {
        for (let n = from; n <= to; n++) found.add(n)
      }
      continue
    }
    const n = Number(t)
    if (/^\d+$/.test(t) && n >= 1 && n <= MAX_ENDING) found.add(n)
  }
  return [...found].sort((a, b) => a - b)
}

function sideOf(bar: Element): 'left' | 'right' {
  return bar.getAttribute('location') === 'left' ? 'left' : 'right'
}

function repeatTimes(text: string | null): number {
  const times = Number(text)
  return Number.isInteger(times) && times >= 2 && times <= 10 ? times : 2
}

/** Repeat signs and endings for each measure, with the endings carried across measures. */
function repeatMarks(els: readonly Element[], count: number): RepeatMark[] {
  const marks: RepeatMark[] = []
  let open: number[] | null = null
  let forwardNext = false
  const endingOf = (bar: Element): { type: string; numbers: number[] } | null => {
    const ending = kid(bar, 'ending')
    if (!ending) return null
    return {
      type: ending.getAttribute('type') ?? '',
      numbers: endingNumbers(ending.getAttribute('number') ?? ''),
    }
  }

  for (let k = 0; k < count; k++) {
    const bars = kids(els[k], 'barline')
    const left = bars.filter((bar) => sideOf(bar) === 'left').map(endingOf)
    // A stop on the left barline closes the ending before this measure.
    if (left.some((ending) => ending?.type === 'stop')) open = null
    for (const ending of left) if (ending?.type === 'start') open = ending.numbers
    const endings = open ?? []
    if (left.some((ending) => ending?.type === 'discontinue')) open = null

    let forward = forwardNext
    forwardNext = false
    let backwardTimes = 0
    for (const bar of bars) {
      const repeat = kid(bar, 'repeat')
      if (repeat?.getAttribute('direction') === 'forward') {
        // On the right barline, the repeat starts with the next measure.
        if (bar.getAttribute('location') === 'right') forwardNext = true
        else forward = true
      }
      if (repeat?.getAttribute('direction') === 'backward') {
        backwardTimes = repeatTimes(repeat.getAttribute('times'))
      }
    }
    marks.push({ forward, backwardTimes, endings })

    for (const bar of bars) {
      const ending = sideOf(bar) === 'right' ? endingOf(bar) : null
      if (ending?.type === 'start') open = ending.numbers
      else if (ending?.type === 'stop' || ending?.type === 'discontinue') open = null
    }
  }
  return marks
}

function sameMarks(a: readonly RepeatMark[], b: readonly RepeatMark[]): boolean {
  return a.every((mark, k) => {
    const other = b[k]
    return (
      other !== undefined &&
      mark.forward === other.forward &&
      mark.backwardTimes === other.backwardTimes &&
      mark.endings.length === other.endings.length &&
      mark.endings.every((n, i) => n === other.endings[i])
    )
  })
}

/** The meter in force at the start of each written measure, using the first part that gives one. */
function resolveMeters(parts: readonly PartScan[], count: number, warnings: Set<WarningCode>): Meter[] {
  const meters: Meter[] = []
  let current: Meter = { numerator: 4, denominator: 4 }
  for (let k = 0; k < count; k++) {
    let chosen: Meter | null = null
    for (const part of parts) {
      const given = part.measures[k]?.startMeter ?? (k > 0 ? part.measures[k - 1]?.midMeter : null) ?? null
      if (!given) continue
      if (!chosen) chosen = given
      else if (given.numerator !== chosen.numerator || given.denominator !== chosen.denominator) {
        warnings.add('conflicting-meters')
      }
    }
    if (chosen) current = chosen
    meters.push(current)
  }
  return meters
}

/** Number and length (in beats) of each written measure. */
function measureInfo(parts: readonly PartScan[], meters: readonly Meter[]): { number: string; length: number }[] {
  return meters.map((meter, k) => {
    let used = 0
    let implicit = false
    let hasNote = false
    let number: string | null = null
    for (const part of parts) {
      const ms = part.measures[k]
      if (!ms) continue
      used = Math.max(used, ms.used)
      implicit = implicit || ms.implicit
      hasNote = hasNote || ms.hasNote
      if (number === null) number = ms.number
    }
    const written = meterBeats(meter)
    // A first measure marked "0" is a pickup even without the implicit flag.
    if (k === 0 && !implicit && used < written && hasNote && number === '0') implicit = true
    const length = implicit && used > 0 ? used : Math.max(written, used)
    return { number: number ?? String(k + 1), length: round6(length) }
  })
}

function compareForMerge(a: RawNote, b: RawNote): number {
  const rank = (hand: Hand | null) => (hand === null ? 0 : hand === 'left' ? 1 : 2)
  return a.midi - b.midi || rank(a.hand) - rank(b.hand) || a.start - b.start || a.seq - b.seq
}

/** Joins notes with the same pitch and hand that start together. Keeps the first id and every symbol. */
function mergeUnisons(list: RawNote[]): RawNote[] {
  const out: RawNote[] = []
  let lead: RawNote | undefined
  for (const note of [...list].sort(compareForMerge)) {
    if (
      lead &&
      lead.midi === note.midi &&
      lead.hand === note.hand &&
      note.start - lead.start <= TIME_TOLERANCE
    ) {
      lead.beats = Math.max(lead.beats, note.beats)
      if (note.seq < lead.seq) {
        lead.seq = note.seq
        lead.id = note.id
      }
      lead.ids.push(...note.ids)
    } else {
      lead = note
      out.push(note)
    }
  }
  return out
}

/**
 * Plays the score in played order. Ties join across barlines and never across
 * a repeat that breaks them. Each time a measure is played it makes its own notes.
 */
function playScore(
  parts: readonly PartScan[],
  order: readonly number[],
  playedStart: readonly number[],
  count: number
): { notes: RawNote[][]; tempos: TempoEntry[] } {
  const notes: RawNote[][] = parts.map(() => [])
  const tempos: TempoEntry[] = []
  const open = new Map<string, RawNote>()
  const plays: number[] = Array.from({ length: count }, () => 0)
  let seq = 0

  order.forEach((k, j) => {
    const pass = (plays[k] ?? 0) + 1
    plays[k] = pass
    const base = playedStart[j] ?? 0
    parts.forEach((part, p) => {
      const scan = part.measures[k]
      if (!scan) return
      for (const item of scan.items) {
        const key = `${p}|${item.staff}|${item.voice}|${item.midi}`
        const start = base + item.start
        let tied = open.get(key)
        if (tied && !(item.tieStop && Math.abs(tied.start + tied.beats - start) <= TIME_TOLERANCE)) {
          open.delete(key)
          tied = undefined
        }
        if (tied) {
          tied.beats += item.beats
          tied.ids.push(item.symbolId)
          if (!item.tieStart) open.delete(key)
          continue
        }
        const note: RawNote = {
          seq: seq++,
          id: `${item.symbolId}@${pass}`,
          part: p,
          midi: item.midi,
          start,
          beats: item.beats,
          hand: handOf(part, item.staff),
          ids: [item.symbolId],
        }
        notes[p]?.push(note)
        if (item.tieStart) open.set(key, note)
      }
      for (const tempo of scan.tempos) {
        tempos.push({
          beat: round6(base + tempo.pos),
          bpm: tempo.bpm,
          part: p,
          seq: seq++,
          fromSound: tempo.fromSound,
        })
      }
    })
  })
  return { notes, tempos }
}

/** One tempo per beat: the first part that gives one wins, and its last mark at that beat. */
function onePerBeat(entries: readonly TempoEntry[]): TempoChange[] {
  const sorted = [...entries].sort(
    (a, b) => a.beat - b.beat || a.part - b.part || a.seq - b.seq
  )
  const out: TempoChange[] = []
  let i = 0
  while (i < sorted.length) {
    const first = sorted[i]
    if (!first) break
    let winner = first
    let j = i
    while (j < sorted.length && sorted[j]?.beat === first.beat) {
      const entry = sorted[j]
      if (entry && entry.part === first.part) winner = entry
      j++
    }
    out.push({ beat: first.beat, bpm: winner.bpm })
    i = j
  }
  return out
}

function compareNotes(a: Note, b: Note): number {
  if (a.startBeat !== b.startBeat) return a.startBeat - b.startBeat
  if (a.midi !== b.midi) return a.midi - b.midi
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Whether the prolog declares an internal DTD subset, which can declare entities. Follows the XML
 * grammar: whitespace, processing instructions and comments are skipped, and a quoted literal in a
 * DOCTYPE is opaque. The first other markup is the root element, and the scan stops there.
 */
function declaresEntities(source: string): boolean {
  let pos = 0
  for (;;) {
    while (pos < source.length && ' \t\r\n'.includes(source.charAt(pos))) pos++
    if (source.startsWith('<?', pos)) {
      const end = source.indexOf('?>', pos + 2)
      if (end < 0) return false
      pos = end + 2
    } else if (source.startsWith('<!--', pos)) {
      const end = source.indexOf('-->', pos + 4)
      if (end < 0) return false
      pos = end + 3
    } else if (source.startsWith('<!DOCTYPE', pos)) {
      const doctype = skipDoctype(source, pos + '<!DOCTYPE'.length)
      if (doctype === null) return false
      if (doctype.subset) return true
      pos = doctype.end
    } else {
      return false
    }
  }
}

/** Reads a DOCTYPE to its `>`. `subset` is true at a `[` outside any quoted literal; null if unterminated. */
function skipDoctype(source: string, start: number): { subset: boolean; end: number } | null {
  let i = start
  while (i < source.length) {
    const c = source.charAt(i)
    if (c === '"' || c === "'") {
      const close = source.indexOf(c, i + 1)
      if (close < 0) return null
      i = close + 1
    } else if (c === '[') {
      return { subset: true, end: i }
    } else if (c === '>') {
      return { subset: false, end: i + 1 }
    } else {
      i++
    }
  }
  return null
}

export function parseMusicXML(text: string): Song {
  const source = text.replace(/^\uFEFF/, '')
  if (declaresEntities(source)) throw new Error(INVALID_FILE)

  const doc = new DOMParser().parseFromString(source, 'application/xml')
  if (doc.querySelector('parsererror')) throw new Error(INVALID_FILE)
  const root = doc.documentElement
  if (root.tagName !== 'score-partwise') throw new Error(NOT_PARTWISE)

  // Checked before any work on the notes, so a file that is too long is refused quickly.
  const partEls = kids(root, 'part')
  const longest = Math.max(0, ...partEls.map((el) => kids(el, 'measure').length))
  if (longest > MAX_MEASURES) {
    throw new Error(`A song can have at most ${MAX_MEASURES} measures, and this one needs more than that.`)
  }

  ensureNoteIds(doc)
  const names = partNames(root)
  const warnings = new Set<WarningCode>()
  const parts = partEls.map((el) =>
    scanPart(el, names.get(el.getAttribute('id') ?? '') ?? 'Part', warnings)
  )
  const count = longest

  const meters = resolveMeters(parts, count, warnings)
  const info = measureInfo(parts, meters)

  const marks = parts.map((p) => repeatMarks(p.measureEls, count))
  const firstMarks = marks[0] ?? []
  for (const other of marks.slice(1)) {
    if (!sameMarks(firstMarks, other)) warnings.add('conflicting-repeats')
  }
  const { order, truncated } = performedOrder(firstMarks)
  if (truncated) warnings.add('repeats-truncated')

  const playedStart: number[] = []
  let at = 0
  for (const k of order) {
    playedStart.push(at)
    at += info[k]?.length ?? 0
  }

  const meterChanges: MeterChange[] = []
  order.forEach((k, j) => {
    const meter = meters[k]
    if (!meter) return
    const last = meterChanges[meterChanges.length - 1]
    if (!last || last.numerator !== meter.numerator || last.denominator !== meter.denominator) {
      meterChanges.push({
        beat: round6(playedStart[j] ?? 0),
        numerator: meter.numerator,
        denominator: meter.denominator,
      })
    }
  })

  const played = playScore(parts, order, playedStart, count)

  const partsOut: Part[] = []
  parts.forEach((part, p) => {
    const notes: Note[] = mergeUnisons(played.notes[p] ?? []).flatMap((raw) => {
      const beats = round6(raw.beats)
      if (beats <= 0) return []
      return [
        {
          id: raw.id,
          midi: raw.midi,
          startBeat: round6(raw.start),
          beats,
          hand: raw.hand,
          symbolIds: raw.ids,
        },
      ]
    })
    if (notes.length > 0) partsOut.push({ name: part.name, notes: notes.sort(compareNotes) })
  })
  if (partsOut.length === 0) throw new Error(NO_NOTES)

  const useSound = played.tempos.some((t) => t.fromSound)
  const picked = onePerBeat(played.tempos.filter((t) => t.fromSound === useSound))
  const head = picked[0]
  const tempos: TempoChange[] = !head
    ? [{ beat: 0, bpm: 100 }]
    : head.beat > 0
      ? [{ beat: 0, bpm: head.bpm }, ...picked]
      : picked

  const measures: Measure[] = order.map((k, j) => ({
    number: info[k]?.number ?? String(k + 1),
    startBeat: round6(playedStart[j] ?? 0),
    beats: info[k]?.length ?? 0,
  }))

  const xml = new XMLSerializer().serializeToString(doc)
  const song: Song = {
    version: 2,
    source: 'musicxml',
    draft: false,
    bpm: tempos[0]?.bpm ?? 100,
    bpmTrusted: head !== undefined,
    meters: meterChanges,
    tempos,
    measures,
    parts: partsOut,
    notation: { xml },
    warnings: [...warnings].map((code) => WARNING_TEXT[code]),
  }
  // Every parsed song must pass the same check the saved songs pass when they are read back.
  if (normalizeSong(song) === null) throw new Error(UNREADABLE)
  return song
}
