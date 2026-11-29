import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExpectedNoteCore } from '../../src/audio/expected-core'

/** Test signal from spec 05: partials 1..8 with a 2 ms attack and exp(-3 tau) decay. */
const LEAD_S = 0.3
const BLOCK = 128
const SEED = 7

interface Hit {
  midi: number
  frame: number
  confidence: number
  /** Context frame at the end of the block that produced the hit. */
  blockEnd: number
}

/** Private state the tests need. The core itself exposes nothing extra. */
interface Internals {
  magnitude: Float64Array
  expected: Int32Array
  expectedCount: number
  passes: Int32Array
}

function internals(core: ExpectedNoteCore): Internals {
  return core as unknown as Internals
}

function expectedList(core: ExpectedNoteCore): number[] {
  const state = internals(core)
  return Array.from(state.expected.subarray(0, state.expectedCount))
}

/** Fixed-seed uniform generator in [-1, 1). */
function noiseSource(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return (s / 4294967296) * 2 - 1
  }
}

function frequencyOf(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12)
}

function noteAt(midi: number, tau: number): number {
  if (tau < 0) return 0
  const f0 = frequencyOf(midi)
  const envelope = Math.min(1, tau / 0.002) * Math.exp(-3 * tau)
  let value = 0
  for (let h = 1; h <= 8; h++) {
    const f = h * f0 * Math.sqrt(1 + 0.0004 * h * h)
    value += (0.1 / h) * Math.sin(2 * Math.PI * f * tau)
  }
  return value * envelope
}

interface NoteSpec {
  midi: number
  /** Attack time in seconds from the start of the buffer. */
  at: number
  scale?: number
}

/** Fixed-seed noise of +/-0.0001 under the given notes. */
function render(
  rate: number,
  seconds: number,
  notes: NoteSpec[],
  seed = SEED
): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate))
  const next = noiseSource(seed)
  for (let i = 0; i < out.length; i++) out[i] = next() * 0.0001
  for (const note of notes) {
    const start = Math.round(note.at * rate)
    const scale = note.scale ?? 1
    for (let i = Math.max(0, start); i < out.length; i++) {
      out[i] = (out[i] ?? 0) + scale * noteAt(note.midi, (i - start) / rate)
    }
  }
  return out
}

/** Feeds samples in blocks and records every hit with the end of its block. */
function feed(
  core: ExpectedNoteCore,
  samples: Float32Array,
  startFrame = 0,
  block = BLOCK,
  hits: Hit[] = []
): number {
  let frame = startFrame
  for (let at = 0; at < samples.length; at += block) {
    const part = samples.subarray(at, Math.min(at + block, samples.length))
    const end = frame + part.length
    core.process(part, frame, (midi, hitFrame, confidence) => {
      hits.push({ midi, frame: hitFrame, confidence, blockEnd: end })
    })
    frame = end
  }
  return frame
}

/** Hits for one note played after the lead-in, with the expected pitches set first. */
function playAndListen(
  rate: number,
  expected: number[],
  notes: NoteSpec[],
  seconds: number,
  block = BLOCK
): Hit[] {
  const core = new ExpectedNoteCore(rate)
  core.setExpected(expected)
  const hits: Hit[] = []
  feed(core, render(rate, seconds, notes), 0, block, hits)
  return hits
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('expected-note core', () => {
  it('measures sine amplitude', () => {
    const rate = 44100
    const bin = 100
    const freq = (bin * rate) / 4096
    const samples = new Float32Array(8192)
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.3 * Math.sin((2 * Math.PI * freq * i) / rate)
    }
    const core = new ExpectedNoteCore(rate)
    feed(core, samples)

    const magnitude = internals(core).magnitude
    let peak = 0
    for (let k = 0; k < magnitude.length; k++) {
      if ((magnitude[k] ?? 0) > (magnitude[peak] ?? 0)) peak = k
    }
    expect(peak).toBe(bin)
    expect(Math.abs((magnitude[bin] ?? 0) - 0.3)).toBeLessThanOrEqual(0.006)
  })

  it('detects expected notes quickly', () => {
    const cases: [number, string][] = [
      [40, 'E2'],
      [48, 'C3'],
      [60, 'C4'],
      [69, 'A4'],
      [72, 'C5'],
      [84, 'C6'],
    ]
    for (const rate of [44100, 48000]) {
      for (const [midi, name] of cases) {
        const attack = LEAD_S
        const hits = playAndListen(rate, [midi], [{ midi, at: attack }], 1.0)
        expect(
          hits.map((h) => h.midi),
          `${name} at ${rate}`
        ).toEqual([midi])
        const latency = ((hits[0]?.blockEnd ?? 0) - attack * rate) / rate
        expect(latency, `${name} at ${rate}`).toBeLessThanOrEqual(0.12)
        expect(latency, `${name} at ${rate}`).toBeGreaterThan(0)
      }
    }
  })

  it('rejects other single notes', () => {
    const offsets = [1, 2, 3, 5, 7, 12, 19, 24]
    for (const rate of [44100, 48000]) {
      for (const offset of offsets) {
        for (const midi of [60 - offset, 60 + offset]) {
          const hits = playAndListen(rate, [60], [{ midi, at: LEAD_S }], 0.8)
          expect(hits, `${midi} with C4 expected at ${rate}`).toEqual([])
        }
      }
      // Neighbours and octaves of the low and high expected pitches.
      for (const [expected, played] of [
        [48, 47],
        [48, 49],
        [60, 77],
      ]) {
        const hits = playAndListen(
          rate,
          [expected],
          [{ midi: played, at: LEAD_S }],
          0.8
        )
        expect(hits, `${played} with ${expected} expected at ${rate}`).toEqual(
          []
        )
      }
    }
  })

  it('ignores noise and quiet input', () => {
    // Uniform noise of amplitude a has RMS a / sqrt(3); this gives RMS 0.004.
    const amplitude = 0.004 * Math.sqrt(3)
    const next = noiseSource(SEED + 1)
    const noise = new Float32Array(5 * 44100)
    for (let i = 0; i < noise.length; i++) noise[i] = next() * amplitude
    const core = new ExpectedNoteCore(44100)
    core.setExpected([60])
    const hits: Hit[] = []
    feed(core, noise, 0, BLOCK, hits)
    expect(hits).toEqual([])

    // A C4 attack whose RMS is below the default gate of 0.003.
    const quiet = playAndListen(
      44100,
      [60],
      [{ midi: 60, at: LEAD_S, scale: 0.005 }],
      1
    )
    expect(quiet).toEqual([])

    // A C4 attack that passes every check except the gate. Only the gate rejects it.
    for (const rate of [44100, 48000]) {
      const samples = render(rate, 1, [{ midi: 60, at: LEAD_S, scale: 0.02 }])
      const gated = new ExpectedNoteCore(rate)
      gated.setExpected([60])
      const gatedHits: Hit[] = []
      feed(gated, samples, 0, BLOCK, gatedHits)
      expect(gatedHits, `default gate at ${rate}`).toEqual([])

      const open = new ExpectedNoteCore(rate)
      open.setExpected([60])
      open.setGate(0)
      const openHits: Hit[] = []
      feed(open, samples, 0, BLOCK, openHits)
      expect(
        openHits.map((h) => h.midi),
        `gate 0 at ${rate}`
      ).toEqual([60])
    }
  })

  it('detects chords and expected octaves at 44.1 and 48 kHz', () => {
    // Full-level notes; each chord is scaled so its peak stays below 0.5.
    const chords = [
      [60, 64, 67],
      [57, 60, 64],
      [48, 52, 55],
    ]
    for (const rate of [44100, 48000]) {
      for (const midis of chords) {
        const notes = midis.map((midi) => ({ midi, at: LEAD_S, scale: 0.95 }))
        const label = `${midis.join('-')} at ${rate}`
        expect(
          Math.max(...render(rate, 1, notes).map(Math.abs)),
          label
        ).toBeLessThan(0.5)
        const hits = playAndListen(rate, midis, notes, 1)
        expect(
          hits.map((h) => h.midi).sort((a, b) => a - b),
          label
        ).toEqual(midis)
      }

      const pair = [60, 72].map((midi) => ({ midi, at: LEAD_S }))
      const label = `C4-C5 at ${rate}`
      expect(
        Math.max(...render(rate, 1, pair).map(Math.abs)),
        label
      ).toBeLessThan(0.5)
      const octaves = playAndListen(rate, [60, 72], pair, 1)
      expect(
        octaves.map((h) => h.midi).sort((a, b) => a - b),
        label
      ).toEqual([60, 72])
    }
  })

  it('does not treat sustain as a new attack', () => {
    const rate = 44100
    // The note sounds from the start; the pitch is expected 0.6 s later.
    const core = new ExpectedNoteCore(rate)
    const hits: Hit[] = []
    const sustained = render(rate, 1.2, [{ midi: 60, at: 0 }])
    const cut = Math.round(0.6 * rate)
    const frame = feed(core, sustained.subarray(0, cut), 0, BLOCK, hits)
    core.setExpected([60])
    feed(core, sustained.subarray(cut), frame, BLOCK, hits)
    expect(hits).toEqual([])

    // Startup: the note is already in its steady part when detection starts.
    const late = new ExpectedNoteCore(rate)
    late.setExpected([60])
    const steady = render(rate, 1.0, [{ midi: 60, at: 0 }]).subarray(
      Math.round(0.25 * rate)
    )
    const startHits: Hit[] = []
    feed(late, steady, 0, BLOCK, startHits)
    expect(startHits).toEqual([])
  })

  it('detects a new attack after the refractory period', () => {
    const rate = 44100
    // The first note fades to silence over 60 ms; the same pitch is struck again 0.3 s after the first.
    const first = render(rate, 0.9, [{ midi: 60, at: LEAD_S }])
    const fadeStart = Math.round((LEAD_S + 0.24) * rate)
    const fadeEnd = Math.round((LEAD_S + 0.3) * rate)
    for (let i = fadeStart; i < fadeEnd; i++) {
      first[i] = (first[i] ?? 0) * (1 - (i - fadeStart) / (fadeEnd - fadeStart))
    }
    for (let i = fadeEnd; i < first.length; i++) first[i] = 0
    const second = render(rate, 0.9, [{ midi: 60, at: LEAD_S + 0.3 }])
    const combined = first.map((v, i) => v + (second[i] ?? 0))
    const core = new ExpectedNoteCore(rate)
    core.setExpected([60])
    const hits: Hit[] = []
    feed(core, combined, 0, BLOCK, hits)

    expect(hits.map((h) => h.midi)).toEqual([60, 60])
    const gap = (hits[1]!.blockEnd - hits[0]!.blockEnd) / rate
    expect(Math.abs(gap - 0.3)).toBeLessThanOrEqual(0.03)
  })

  it('does not depend on block size', () => {
    const rate = 44100
    const samples = render(rate, 0.9, [{ midi: 60, at: LEAD_S }])
    const reference: Hit[] = []
    const core = new ExpectedNoteCore(rate)
    core.setExpected([60])
    feed(core, samples, 0, 128, reference)
    expect(reference.length).toBe(1)

    for (const block of [1, 512, 1000]) {
      const again = new ExpectedNoteCore(rate)
      again.setExpected([60])
      const hits: Hit[] = []
      feed(again, samples, 0, block, hits)
      expect(hits.map((h) => [h.midi, h.frame, h.confidence])).toEqual(
        reference.map((h) => [h.midi, h.frame, h.confidence])
      )
    }
  })

  it('recovers after missing audio', () => {
    const rate = 44100
    const core = new ExpectedNoteCore(rate)
    core.setExpected([60])
    const hits: Hit[] = []
    const lead = render(rate, LEAD_S, [])
    const note = render(rate, 0.9, [{ midi: 60, at: LEAD_S }])
    let frame = feed(core, lead, 0, BLOCK, hits)
    // One second of audio that never arrived.
    frame += rate
    feed(core, note, frame, BLOCK, hits)

    expect(hits.map((h) => h.midi)).toEqual([60])
    expect(expectedList(core)).toEqual([60])
  })

  it('does not reuse history across a jump in frames', () => {
    const rate = 44100
    // Forward by one second, and backward by 0.1 s, as if the clock went wrong.
    for (const jump of [rate, -4410]) {
      const core = new ExpectedNoteCore(rate)
      core.setExpected([60])
      const frame = feed(core, render(rate, 0.5, []), 0)
      // The note is already steady when the audio resumes, so it has no attack.
      const steady = render(rate, 1, [{ midi: 60, at: 0 }]).subarray(
        Math.round(0.25 * rate)
      )
      const hits: Hit[] = []
      feed(core, steady, frame + jump, BLOCK, hits)
      expect(hits, `jump of ${jump} frames`).toEqual([])
      expect(expectedList(core)).toEqual([60])
    }
  })

  it('needs two passing hops in a row', () => {
    for (const rate of [44100, 48000]) {
      const core = new ExpectedNoteCore(rate)
      core.setExpected([60])
      const samples = render(rate, 0.8, [{ midi: 60, at: LEAD_S }])
      // The count of passing hops before each block; recorded when that block hits.
      const countsAtHit: number[] = []
      let frame = 0
      for (let at = 0; at < samples.length; at += 512) {
        const part = samples.subarray(at, Math.min(at + 512, samples.length))
        const before = internals(core).passes[60] ?? 0
        core.process(part, frame, () => countsAtHit.push(before))
        frame += part.length
      }
      expect(countsAtHit, `at ${rate}`).toEqual([1])
    }
  })

  it('rejects a note with weak odd partials', () => {
    // Weak odd partials suggest C5, not the expected C4. Only check 4 rejects this signal.
    for (const rate of [44100, 48000]) {
      const core = new ExpectedNoteCore(rate)
      core.setExpected([60])
      const samples = render(rate, 0.8, [])
      const f0 = frequencyOf(60)
      const start = Math.round(LEAD_S * rate)
      for (let i = start; i < samples.length; i++) {
        const tau = (i - start) / rate
        const envelope = Math.min(1, tau / 0.002) * Math.exp(-3 * tau)
        let value = 0
        for (let h = 1; h <= 8; h++) {
          const f = h * f0 * Math.sqrt(1 + 0.0004 * h * h)
          const amplitude = h % 2 === 1 ? 0.007 : 0.04
          value += amplitude * Math.sin(2 * Math.PI * f * tau)
        }
        samples[i] = (samples[i] ?? 0) + value * envelope
      }
      const hits: Hit[] = []
      feed(core, samples, 0, BLOCK, hits)
      expect(hits, `at ${rate}`).toEqual([])
    }
  })

  it('validates its settings', () => {
    expect(() => new ExpectedNoteCore(22049)).toThrow(RangeError)
    expect(() => new ExpectedNoteCore(96001)).toThrow(RangeError)
    expect(() => new ExpectedNoteCore(44100.5)).toThrow(RangeError)
    expect(() => new ExpectedNoteCore(22050)).not.toThrow()
    expect(() => new ExpectedNoteCore(96000)).not.toThrow()

    const core = new ExpectedNoteCore(44100)
    for (const bad of [NaN, Infinity, -0.001, 0.2]) {
      expect(() => core.setGate(bad)).toThrow(RangeError)
    }
    expect(() => core.setGate(0.01)).not.toThrow()

    core.setExpected([60, 60, 61.5, NaN, 20, 100, 64])
    expect(expectedList(core)).toEqual([60, 64])
    core.setExpected(Array.from({ length: 13 }, (_, i) => 40 + i))
    expect(expectedList(core)).toEqual(
      Array.from({ length: 12 }, (_, i) => 40 + i)
    )
  })

  it('does not allocate while processing', () => {
    const rate = 44100
    const core = new ExpectedNoteCore(rate)
    core.setExpected([60, 72])
    const hits: Hit[] = []
    // Warm up with a note, then 5 seconds of its tail and more notes.
    const warm = render(rate, 1, [{ midi: 60, at: LEAD_S }])
    let frame = feed(core, warm, 0, BLOCK, hits)
    const live = render(rate, 5, [
      { midi: 60, at: 0.5 },
      { midi: 72, at: 2.0 },
    ])
    const blocks: Float32Array[] = []
    for (let at = 0; at < live.length; at += BLOCK) {
      blocks.push(live.subarray(at, Math.min(at + BLOCK, live.length)))
    }

    const refuse = (name: string) =>
      function () {
        throw new Error(`${name} used while processing`)
      }
    vi.stubGlobal('Float32Array', refuse('Float32Array'))
    vi.stubGlobal('Float64Array', refuse('Float64Array'))
    vi.stubGlobal('Uint32Array', refuse('Uint32Array'))
    vi.stubGlobal('Int32Array', refuse('Int32Array'))
    vi.stubGlobal('Array', refuse('Array'))
    try {
      for (const block of blocks) {
        core.process(block, frame, () => {})
        frame += block.length
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
