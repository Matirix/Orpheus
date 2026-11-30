export const LOW = 21 // A0
export const HIGH = 108 // C8
export const FALLING_HEIGHT = 280
/**
 * Floor for the well when it is sized to fill the window. The well gives up
 * height before the keyboard does: a short viewport must still show the keys.
 */
export const MIN_FALLING_HEIGHT = 140
export const PIXELS_PER_BEAT = 70
export const WHITE_KEY_COUNT = 52
export const MIN_WHITE_KEY_WIDTH = 16
export const CHROMA = [1, 3, 6, 8, 10]
export const BLACK_KEY_RATIO = 0.64

/**
 * Note states: 0 upcoming, 1 hit, 2 missed. Each surface gets its own set —
 * the manuscript is ink on paper, the well is light in the dark.
 */
export const NOTE_COLORS = ['#2f2a24', '#a32b2b', '#b5aca1']
export const FALLING_NOTE_COLORS = ['#c9963f', '#f8f5ee', '#8a7f74']

/**
 * Canvas surfaces cannot read CSS custom properties, so the ink the two
 * renderers draw with is declared here — the mirror of index.css.
 */
export const CANVAS = {
  staffLine: '#3a332b',
  staffInk: '#191512',
  playhead: '#a32b2b',
  lane: '#241f19',
  labelInk: '#17130f',
  strike: 'rgba(201, 150, 63, 0.72)',
  wellInk: '#f8f5ee',
} as const

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

/** Inclusive MIDI range of the keys drawn on the keyboard. */
export interface KeyRange {
  readonly low: number
  readonly high: number
}

export const FULL_RANGE: KeyRange = { low: LOW, high: HIGH }

const SONG_MARGIN = 3 // semitones of room either side of the song
const MIN_SONG_SPAN = 24 // semitones: two octaves

export function noteName(midi: number): string {
  const name = NAMES[midi % 12]
  return (name ?? 'C') + (Math.floor(midi / 12) - 1)
}

/**
 * The keys a song needs. Every note counts, so the keyboard stays put when the
 * hand selection changes. Both ends are white keys, so a black key at an end is
 * moved outwards onto its white neighbour.
 */
export function songKeyRange(notes: readonly { m: number }[]): KeyRange {
  if (notes.length === 0) return FULL_RANGE
  let lowest = Infinity
  let highest = -Infinity
  for (const { m } of notes) {
    if (m < lowest) lowest = m
    if (m > highest) highest = m
  }
  let low = clampKey(lowest - SONG_MARGIN)
  let high = clampKey(highest + SONG_MARGIN)
  let growLow = true
  while (high - low < MIN_SONG_SPAN && (low > LOW || high < HIGH)) {
    if ((growLow && low > LOW) || high >= HIGH) low--
    else high++
    growLow = !growLow
  }
  if (isBlackKey(low)) low = Math.max(LOW, low - 1)
  if (isBlackKey(high)) high = Math.min(HIGH, high + 1)
  return { low, high }
}

function clampKey(midi: number): number {
  return Math.min(HIGH, Math.max(LOW, midi))
}

export function countWhiteKeys(range: KeyRange): number {
  let count = 0
  for (let m = range.low; m <= range.high; m++) {
    if (!isBlackKey(m)) count++
  }
  return count
}

/**
 * Width of one white key so that `whiteCount` of them fill the viewport. The
 * default count is the full 88-key keyboard, which has 52 white keys.
 */
export function whiteKeyWidth(
  viewportWidth: number,
  whiteCount = WHITE_KEY_COUNT
): number {
  return Math.max(MIN_WHITE_KEY_WIDTH, viewportWidth / whiteCount)
}

/**
 * Index of the first value at or above `target` (strictly above it when
 * `after` is set), in an array sorted ascending. Returns the length when no
 * value qualifies.
 */
export function firstIndex(
  sorted: readonly number[],
  target: number,
  after = false
): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const value = sorted[mid] ?? Infinity
    if (after ? value <= target : value < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function isBlackKey(midi: number): boolean {
  return CHROMA.includes(midi % 12)
}
