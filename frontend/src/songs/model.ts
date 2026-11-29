import type {
  Measure,
  MeterChange,
  Note,
  Part,
  Song,
  SongSource,
  TempoChange,
} from './types'

const EPS = 1e-6
/** A song longer than this many measures is refused, so a bad file cannot freeze the page. */
export const MAX_MEASURES = 5000
const SUPPORTED_DENOMINATORS: readonly number[] = [1, 2, 4, 8, 16, 32]
const FOUR_FOUR: MeterChange = { beat: 0, numerator: 4, denominator: 4 }
const SOURCES: readonly string[] = ['builtin', 'midi', 'musicxml', 'transcription']

export function meterBeats(m: Pick<MeterChange, 'numerator' | 'denominator'>): number {
  return (m.numerator * 4) / m.denominator
}

/** The felt beat: 6/8 is two beats of three eighths, so this is 1.5 quarter notes. */
export function pulseBeats(m: Pick<MeterChange, 'numerator' | 'denominator'>): number {
  if (m.denominator === 8 && m.numerator > 3 && m.numerator % 3 === 0) return 1.5
  return 4 / m.denominator
}

function meterIn(meters: readonly MeterChange[], beat: number): MeterChange | undefined {
  let found: MeterChange | undefined = meters[0]
  for (const m of meters) if (m.beat <= beat + EPS) found = m
  return found
}

export function meterAt(song: Song, beat: number): MeterChange {
  return meterIn(song.meters, beat) ?? FOUR_FOUR
}

function endBeatOf(parts: readonly { notes: readonly { startBeat: number; beats: number }[] }[]): number {
  let end = 0
  for (const part of parts) {
    for (const note of part.notes) end = Math.max(end, note.startBeat + note.beats)
  }
  return end
}

export function songEndBeat(parts: readonly Part[]): number {
  return endBeatOf(parts)
}

/** Whether a meter is one the player supports: numerator 1 to 32, denominator 1 to 32 in powers of two. */
export function isSupportedMeter(m: Pick<MeterChange, 'numerator' | 'denominator'>): boolean {
  return (
    Number.isInteger(m.numerator) &&
    m.numerator >= 1 &&
    m.numerator <= 32 &&
    SUPPORTED_DENOMINATORS.includes(m.denominator)
  )
}

/** The length of the measure that starts at `start`, in quarter-note beats. */
function measureLength(meters: readonly MeterChange[], start: number): number {
  const meter = meterIn(meters, start) ?? FOUR_FOUR
  let beats = meterBeats(meter)
  // A meter change partway through ends this measure at the change.
  const change = meters.find((m) => m.beat > start + EPS)
  if (change && change.beat < start + beats - EPS) beats = change.beat - start
  return beats
}

/**
 * How many measures a song needs. It stops counting once the count passes
 * MAX_MEASURES, so a bad file cannot make this loop long. Allocates nothing.
 */
export function measureCount(meters: readonly MeterChange[], endBeat: number): number {
  let count = 0
  let start = 0
  while (endBeat > 0 && start < endBeat - EPS) {
    count += 1
    if (count > MAX_MEASURES) return count
    start += measureLength(meters, start)
  }
  return count
}

/** Throws if the song would need more than MAX_MEASURES measures. The count is checked before any measure is built. */
export function buildMeasures(meters: readonly MeterChange[], endBeat: number): Measure[] {
  const count = measureCount(meters, endBeat)
  if (count > MAX_MEASURES) {
    throw new Error(
      `A song can have at most ${MAX_MEASURES} measures, and this one needs more than that.`
    )
  }
  const measures: Measure[] = []
  let start = 0
  while (endBeat > 0 && start < endBeat - EPS) {
    const beats = measureLength(meters, start)
    measures.push({ number: String(measures.length + 1), startBeat: start, beats })
    start += beats
  }
  return measures
}

/** A note as a parser or a builtin song writes it, before it has an id. */
export interface SimpleNote {
  midi: number
  startBeat: number
  beats: number
  hand?: Note['hand']
}

export function createSong(input: {
  source: SongSource
  bpm: number
  bpmTrusted: boolean
  meters?: MeterChange[]
  tempos?: TempoChange[]
  parts: { name: string; notes: SimpleNote[] }[]
}): Song {
  const meters = input.meters?.length
    ? input.meters.map((m) => ({ ...m }))
    : [{ ...FOUR_FOUR }]
  for (const m of meters) {
    if (!isSupportedMeter(m)) {
      throw new Error(
        `Meter ${m.numerator}/${m.denominator} is not supported: use a numerator from 1 to 32 and a denominator of 1, 2, 4, 8, 16 or 32.`
      )
    }
  }
  const tempos = input.tempos?.length
    ? input.tempos.map((t) => ({ ...t }))
    : [{ beat: 0, bpm: input.bpm }]
  const parts: Part[] = input.parts.map((part, p) => ({
    name: part.name,
    notes: part.notes.map((n, i) => ({
      id: `p${p}n${i}`,
      midi: n.midi,
      startBeat: n.startBeat,
      beats: n.beats,
      hand: n.hand ?? null,
      symbolIds: [],
    })),
  }))
  return {
    version: 2,
    source: input.source,
    draft: false,
    bpm: input.bpm,
    bpmTrusted: input.bpmTrusted,
    meters,
    tempos,
    measures: buildMeasures(meters, songEndBeat(parts)),
    parts,
    notation: null,
    warnings: [],
  }
}

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPositive(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0
}

function isPitch(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 21 && value <= 108
}

function isNoteSpan(note: Json): note is Json & { midi: number; startBeat: number; beats: number } {
  const { midi, startBeat, beats } = note
  return isPitch(midi) && isFiniteNumber(startBeat) && startBeat >= 0 && isPositive(beats)
}

/** Beats start at 0 and each one is strictly after the one before it. */
function startsAtZeroAndAscends(beats: number[]): boolean {
  if (beats[0] !== 0) return false
  for (let i = 1; i < beats.length; i++) {
    if (!((beats[i] ?? NaN) > (beats[i - 1] ?? NaN))) return false
  }
  return true
}

function barToMeter(bar: number): MeterChange {
  if (Number.isInteger(bar)) return { beat: 0, numerator: bar, denominator: 4 }
  if (Number.isInteger(bar * 2)) return { beat: 0, numerator: bar * 2, denominator: 8 }
  return { ...FOUR_FOUR }
}

function simpleParts(list: unknown[]): { name: string; notes: SimpleNote[] }[] | null {
  const parts: { name: string; notes: SimpleNote[] }[] = []
  for (const part of list) {
    if (!isRecord(part)) return null
    const { name, notes } = part
    if (typeof name !== 'string' || !Array.isArray(notes)) return null
    const simple: SimpleNote[] = []
    for (const note of notes) {
      if (!isRecord(note) || !isNoteSpan(note)) return null
      simple.push({ midi: note.midi, startBeat: note.startBeat, beats: note.beats })
    }
    parts.push({ name, notes: simple })
  }
  return parts
}

function isMeterList(list: unknown): boolean {
  if (!Array.isArray(list) || list.length === 0) return false
  const beats: number[] = []
  for (const m of list) {
    if (!isRecord(m)) return false
    const { beat, numerator, denominator } = m
    if (!isFiniteNumber(beat) || typeof numerator !== 'number' || typeof denominator !== 'number') {
      return false
    }
    if (!isSupportedMeter({ numerator, denominator })) return false
    beats.push(beat)
  }
  return startsAtZeroAndAscends(beats)
}

function isTempoList(list: unknown): boolean {
  if (!Array.isArray(list) || list.length === 0) return false
  const beats: number[] = []
  for (const t of list) {
    if (!isRecord(t)) return false
    const { beat, bpm } = t
    if (!isFiniteNumber(beat) || !isPositive(bpm)) return false
    beats.push(beat)
  }
  return startsAtZeroAndAscends(beats)
}

function isMeasureList(list: unknown): boolean {
  return (
    Array.isArray(list) &&
    list.length <= MAX_MEASURES &&
    list.every((m: unknown) => {
      if (!isRecord(m)) return false
      const { number, startBeat, beats } = m
      return typeof number === 'string' && isFiniteNumber(startBeat) && isFiniteNumber(beats)
    })
  )
}

function isPartListV2(list: unknown): boolean {
  if (!Array.isArray(list)) return false
  const ids = new Set<string>()
  const isNoteV2 = (note: unknown): boolean => {
    if (!isRecord(note) || !isNoteSpan(note)) return false
    const { id, hand, symbolIds } = note
    if (typeof id !== 'string' || id === '' || ids.has(id)) return false
    ids.add(id)
    return (
      (hand === null || hand === 'left' || hand === 'right') &&
      Array.isArray(symbolIds) &&
      symbolIds.every((s: unknown) => typeof s === 'string')
    )
  }
  return list.every((part: unknown) => {
    if (!isRecord(part)) return false
    const { name, notes } = part
    return typeof name === 'string' && Array.isArray(notes) && notes.every(isNoteV2)
  })
}

function isSongV2(value: unknown): value is Song {
  if (!isRecord(value)) return false
  const { source, draft, bpm, bpmTrusted, meters, tempos, measures, parts, notation, warnings } =
    value
  return (
    typeof source === 'string' &&
    SOURCES.includes(source) &&
    typeof draft === 'boolean' &&
    isPositive(bpm) &&
    typeof bpmTrusted === 'boolean' &&
    isMeterList(meters) &&
    isTempoList(tempos) &&
    isMeasureList(measures) &&
    isPartListV2(parts) &&
    (notation === null || (isRecord(notation) && typeof notation['xml'] === 'string')) &&
    Array.isArray(warnings) &&
    warnings.every((w: unknown) => typeof w === 'string')
  )
}

/** Accepts saved v1 or v2 data. Returns null if it cannot be used. */
export function normalizeSong(value: unknown, source: SongSource = 'midi'): Song | null {
  if (!isRecord(value)) return null

  if (value['version'] === undefined) {
    // v1: the bar length was one number, so it is mapped to a meter.
    const { bpm, bar, parts } = value
    if (!isPositive(bpm) || !isPositive(bar) || !Array.isArray(parts)) return null
    const meter = barToMeter(bar)
    if (!isSupportedMeter(meter)) return null
    const simple = simpleParts(parts)
    if (!simple) return null
    if (measureCount([meter], endBeatOf(simple)) > MAX_MEASURES) return null
    return createSong({
      source,
      bpm,
      bpmTrusted: true,
      meters: [meter],
      parts: simple,
    })
  }

  if (value['version'] !== 2) return null
  const song = { ...value, warnings: value['warnings'] === undefined ? [] : value['warnings'] }
  return isSongV2(song) && measureCount(song.meters, songEndBeat(song.parts)) <= MAX_MEASURES
    ? song
    : null
}
