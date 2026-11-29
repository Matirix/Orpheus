/** Taps per output sample: 31 input samples before the position and 32 after it. */
export const RESAMPLER_TAPS = 64
/** Upper edge of the low-pass filter, in Hz. */
export const RESAMPLER_CUTOFF_HZ = 9900

const DEFAULT_OUTPUT_RATE = 22050
const TAPS_BEFORE = 31
const TAPS_AFTER = 32

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b)
}

/** One row per output phase. Each row is windowed-sinc, normalised to a gain of 1 at 0 Hz. */
function buildTable(
  inputRate: number,
  outputRate: number,
  phases: number
): Float64Array {
  const cutoff = Math.min(RESAMPLER_CUTOFF_HZ, outputRate * 0.449) / inputRate
  const table = new Float64Array(phases * RESAMPLER_TAPS)
  for (let phase = 0; phase < phases; phase++) {
    const fraction = phase / phases
    const row = new Float64Array(RESAMPLER_TAPS)
    let sum = 0
    for (let tap = 0; tap < RESAMPLER_TAPS; tap++) {
      const d = tap - TAPS_BEFORE - fraction
      const sinc =
        d === 0
          ? 2 * cutoff
          : Math.sin(2 * Math.PI * cutoff * d) / (Math.PI * d)
      const window =
        Math.abs(d) >= TAPS_AFTER
          ? 0
          : 0.5 + 0.5 * Math.cos((Math.PI * d) / TAPS_AFTER)
      row[tap] = sinc * window
      sum += row[tap] ?? 0
    }
    for (let tap = 0; tap < RESAMPLER_TAPS; tap++)
      row[tap] = (row[tap] ?? 0) / sum
    table.set(row, phase * RESAMPLER_TAPS)
  }
  return table
}

/**
 * Downsamples a stream in pieces. The output does not depend on how the input is split.
 * Output n is the sample at input position n * inputRate / outputRate, with no delay correction.
 */
export class StreamingResampler {
  private readonly inputRate: number
  private readonly outputRate: number
  private readonly divisor: number
  private readonly table: Float64Array
  /** Input from absolute index `historyStart` on. Older input is dropped after each push. */
  private history = new Float32Array(0)
  private historyStart = 0
  private received = 0
  private nextOutput = 0

  constructor(inputRate: number, outputRate = DEFAULT_OUTPUT_RATE) {
    if (
      !Number.isInteger(inputRate) ||
      !Number.isInteger(outputRate) ||
      inputRate <= 0 ||
      outputRate <= 0 ||
      inputRate < outputRate
    ) {
      throw new RangeError(
        `Cannot resample ${inputRate} Hz to ${outputRate} Hz.`
      )
    }
    this.inputRate = inputRate
    this.outputRate = outputRate
    this.divisor = gcd(inputRate, outputRate)
    this.table = buildTable(inputRate, outputRate, outputRate / this.divisor)
  }

  push(input: Float32Array): Float32Array {
    if (this.inputRate === this.outputRate) return new Float32Array(input)

    const grown = new Float32Array(this.history.length + input.length)
    grown.set(this.history)
    grown.set(input, this.history.length)
    this.history = grown
    this.received += input.length

    const out: number[] = []
    for (;;) {
      const numerator = this.nextOutput * this.inputRate
      const base = Math.floor(numerator / this.outputRate)
      // Wait until the last tap, base + 32, has arrived.
      if (base + TAPS_AFTER >= this.received) break
      const row =
        ((numerator % this.outputRate) / this.divisor) * RESAMPLER_TAPS
      let y = 0
      for (let tap = 0; tap < RESAMPLER_TAPS; tap++) {
        const index = base + tap - TAPS_BEFORE
        // Before the stream starts, the input is silence.
        const s = index < 0 ? 0 : (this.history[index - this.historyStart] ?? 0)
        y += (this.table[row + tap] ?? 0) * s
      }
      out.push(y)
      this.nextOutput++
    }

    const nextBase = Math.floor(
      (this.nextOutput * this.inputRate) / this.outputRate
    )
    const keep = Math.max(this.historyStart, nextBase - TAPS_BEFORE)
    this.history = this.history.subarray(keep - this.historyStart)
    this.historyStart = keep
    return Float32Array.from(out)
  }

  reset(): void {
    this.history = new Float32Array(0)
    this.historyStart = 0
    this.received = 0
    this.nextOutput = 0
  }
}
