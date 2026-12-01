import { describe, expect, it } from 'vitest'
import { StreamingResampler } from '../../src/audio/resample'

const OUT_RATE = 22050

function tone(
  freq: number,
  rate: number,
  length: number,
  amp = 1
): Float32Array {
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++)
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate)
  return out
}

/** Deterministic noise, so the chunk test does not depend on Math.random. */
function noise(length: number): Float32Array {
  const out = new Float32Array(length)
  let seed = 12345
  for (let i = 0; i < length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    out[i] = seed / 0x7fffffff - 0.5
  }
  return out
}

function resampleAll(
  resampler: StreamingResampler,
  input: Float32Array,
  chunk: number
): Float32Array {
  const parts: Float32Array[] = []
  for (let start = 0; start < input.length; start += chunk) {
    parts.push(resampler.push(input.subarray(start, start + chunk)))
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Float32Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** Magnitude of a Hann-windowed direct DFT at each frequency in `freqs`. */
function spectrum(x: Float32Array, freqs: number[], rate: number): number[] {
  const n = x.length
  const windowed = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    windowed[i] =
      (x[i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)))
  }
  return freqs.map((f) => {
    let re = 0
    let im = 0
    for (let i = 0; i < n; i++) {
      const phase = (2 * Math.PI * f * i) / rate
      re += (windowed[i] ?? 0) * Math.cos(phase)
      im -= (windowed[i] ?? 0) * Math.sin(phase)
    }
    return Math.hypot(re, im)
  })
}

/** The middle of one second of output, without the first and last 256 samples. */
function middle(out: Float32Array): Float32Array {
  return out.subarray(256, out.length - 256)
}

const BINS = Array.from({ length: 440 }, (_, k) => (k + 1) * 25) // 25 Hz .. 11000 Hz

function dB(value: number, reference: number): number {
  return 20 * Math.log10(value / reference)
}

/** The magnitude a unit-amplitude sine of `freq` has in the same window, at the output rate. */
function idealMagnitude(freq: number, length: number): number {
  return spectrum(tone(freq, OUT_RATE, length), [freq], OUT_RATE)[0] ?? 0
}

describe('StreamingResampler', () => {
  it('does not depend on chunk boundaries', () => {
    for (const rate of [44100, 48000, 96000]) {
      const input = noise(rate / 4)
      const whole = resampleAll(
        new StreamingResampler(rate),
        input,
        input.length
      )
      for (const chunk of [1, 127, 128, 512, 4096]) {
        expect(resampleAll(new StreamingResampler(rate), input, chunk)).toEqual(
          whole
        )
      }
    }
  })

  it('does not create false tones at 48 kHz', () => {
    for (const f0 of [4000, 9000]) {
      const out = resampleAll(
        new StreamingResampler(48000),
        tone(f0, 48000, 48000),
        4096
      )
      const seg = middle(out)
      const mags = spectrum(seg, BINS, OUT_RATE)
      const reference = idealMagnitude(f0, seg.length)
      let worst = 0
      BINS.forEach((f, k) => {
        if (Math.abs(f - f0) > 100) worst = Math.max(worst, mags[k] ?? 0)
      })
      expect(dB(worst, reference)).toBeLessThanOrEqual(-40)
    }
  })

  it('blocks aliases', () => {
    for (const [rate, f0] of [
      [44100, 13000],
      [44100, 15000],
      [48000, 13000],
      [48000, 15000],
    ] as const) {
      const out = resampleAll(
        new StreamingResampler(rate),
        tone(f0, rate, rate),
        4096
      )
      const seg = middle(out)
      const worst = Math.max(...spectrum(seg, BINS, OUT_RATE))
      expect(dB(worst, idealMagnitude(f0, seg.length))).toBeLessThanOrEqual(-40)
    }
  })

  it('preserves piano frequencies', () => {
    for (const f0 of [1000, 4000]) {
      const out = resampleAll(
        new StreamingResampler(48000),
        tone(f0, 48000, 48000),
        4096
      )
      const seg = middle(out)
      const measured = spectrum(seg, [f0], OUT_RATE)[0] ?? 0
      expect(
        Math.abs(dB(measured, idealMagnitude(f0, seg.length)))
      ).toBeLessThanOrEqual(0.5)
    }
  })

  it('has unity gain at zero frequency', () => {
    const out = resampleAll(
      new StreamingResampler(48000),
      new Float32Array(48000).fill(0.7),
      512
    )
    for (let i = 20; i < out.length; i++) {
      expect(Math.abs((out[i] ?? 0) - 0.7)).toBeLessThanOrEqual(1e-5)
    }
  })

  it('keeps event time without a delay correction', () => {
    const impulse = new Float32Array(48000)
    impulse[4800] = 1
    const out = resampleAll(new StreamingResampler(48000), impulse, 512)

    let peak = 0
    for (let i = 1; i < out.length; i++) {
      if (Math.abs(out[i] ?? 0) > Math.abs(out[peak] ?? 0)) peak = i
    }
    expect(Math.abs(peak - 2205)).toBeLessThanOrEqual(1)
  })

  it('resets and validates rates', () => {
    const input = tone(440, 48000, 4800)
    const resampler = new StreamingResampler(48000)
    const first = resampler.push(input)
    resampler.reset()
    expect(resampler.push(input)).toEqual(first)

    expect(() => new StreamingResampler(22050, 48000)).toThrow(RangeError)
    expect(() => new StreamingResampler(0)).toThrow(RangeError)
    expect(() => new StreamingResampler(44100.5, 22050)).toThrow(RangeError)

    const same = new StreamingResampler(22050)
    const copy = same.push(input)
    expect(copy).toEqual(input)
    expect(copy).not.toBe(input)
  })
})
