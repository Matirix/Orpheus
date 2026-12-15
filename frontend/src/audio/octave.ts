/**
 * The pitch model often reports a low piano note an octave up, because the note's
 * upper harmonics are much stronger than its fundamental (more so on a small mic).
 * The low note still has odd harmonics, and the note an octave above has none there.
 */
import { MODEL_SAMPLE_RATE } from './pitch-model'

export const LOWEST_FOLDED_MIDI = 21
export const HIGHEST_FOLDED_MIDI = 40 // E2; above it the model hears the low note itself
/** Samples after an onset needed to tell harmonics of the lowest notes apart. */
export const OCTAVE_WINDOW = 3072

const ODD = [3, 5, 7, 9]
const EVEN = [2, 4, 6]
const ODD_SHARE = 0.05 // [tune] against the strongest even harmonic
const PEAK_RATIO = 3 // [tune] against the gap half way to the next harmonic

/** Whether the audio from `start` holds the note `midi`, and not only the one an octave above. */
export function hasLowNote(samples: Float32Array, start: number, midi: number): boolean {
  if (start < 0 || start + OCTAVE_WINDOW > samples.length) return false
  const f0 = 440 * 2 ** ((midi - 69) / 12)
  const level = (harmonic: number) => magnitude(samples, start, harmonic * f0)
  const floor = ODD_SHARE * Math.max(...EVEN.map(level))
  let found = 0
  for (const h of ODD) {
    const peak = level(h)
    if (peak > floor && peak > PEAK_RATIO * Math.max(level(h - 0.5), level(h + 0.5))) found++
  }
  return found >= 3
}

/** The Hann-windowed Goertzel magnitude at one frequency. */
function magnitude(samples: Float32Array, start: number, hz: number): number {
  const coeff = 2 * Math.cos((2 * Math.PI * hz) / MODEL_SAMPLE_RATE)
  let a = 0
  let b = 0
  for (let i = 0; i < OCTAVE_WINDOW; i++) {
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / OCTAVE_WINDOW)
    const next = (samples[start + i] ?? 0) * window + coeff * a - b
    b = a
    a = next
  }
  return Math.sqrt(Math.max(0, a * a + b * b - coeff * a * b))
}
