import { describe, expect, it } from 'vitest'
import {
  DEDUPE_S,
  OnsetTracker,
  needsPass,
  type OnsetWindow,
} from '../../src/audio/onset-tracker'
import {
  MODEL_FRAMES,
  MODEL_HOP,
  MODEL_PITCHES,
  MODEL_SAMPLE_RATE,
} from '../../src/audio/pitch-model'

const HOP_S = MODEL_HOP / MODEL_SAMPLE_RATE

interface Strike {
  /** Absolute frame index on the shared frame grid. */
  frame: number
  midi: number
  value?: number
}

/**
 * A 172-frame window that starts at absolute frame `startFrame`. Each strike is a peak with
 * lower neighbours on both sides, so it has one local maximum.
 */
function windowAt(
  startFrame: number,
  strikes: Strike[],
  capturedFrom = 0
): OnsetWindow {
  const onsets = new Float32Array(MODEL_FRAMES * MODEL_PITCHES)
  const put = (k: number, pitch: number, v: number): void => {
    if (k < 0 || k >= MODEL_FRAMES) return
    const i = k * MODEL_PITCHES + pitch
    onsets[i] = Math.max(onsets[i] ?? 0, v)
  }
  for (const s of strikes) {
    const k = s.frame - startFrame
    const v = s.value ?? 0.9
    put(k, s.midi - 21, v)
    put(k - 1, s.midi - 21, 0.6 * v)
    put(k + 1, s.midi - 21, 0.6 * v)
  }
  return {
    onsets,
    startTime: startFrame * HOP_S,
    capturedFrom: capturedFrom * HOP_S,
  }
}

/** Seeded generator, so the random tests always run the same way. */
function seeded(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

describe('needsPass', () => {
  it('needs a pass only for unfinalized loud audio', () => {
    // Never loud: nothing to analyse.
    expect(needsPass(-Infinity, 0)).toBe(false)
    // Loud audio that is already final.
    expect(needsPass(1, 1)).toBe(false)
    // Loud audio past the watermark, beyond the tolerance.
    expect(needsPass(1.01, 1)).toBe(true)
  })
})

describe('OnsetTracker', () => {
  it('turns a peak into one timestamped event', () => {
    const tracker = new OnsetTracker()
    tracker.reset(0)

    const { events } = tracker.process(
      windowAt(0, [{ frame: 50, midi: 60, value: 0.8 }]),
      0.5,
      4
    )

    expect(events).toHaveLength(1)
    expect(events[0]?.midi).toBe(60)
    expect(events[0]?.time).toBeCloseTo(50 * HOP_S, 9)
    expect(events[0]?.confidence).toBeCloseTo(0.8, 6)
    expect(events[0]?.source).toBe('mic')
    expect(events[0]?.provisional).toBe(false)
  })

  it('deduplicates one onset across passes', () => {
    const tracker = new OnsetTracker()
    tracker.reset(0)

    // The note sits in the overlap at the right edge of the first pass.
    const first = tracker.process(
      windowAt(0, [{ frame: 160, midi: 60 }]),
      0.5,
      4
    )
    expect(first.events).toHaveLength(1)

    // The next pass finds the same strike one frame later.
    const second = tracker.process(
      windowAt(86, [{ frame: 161, midi: 60 }]),
      0.5,
      4
    )
    expect(second.events).toHaveLength(0)

    // Both strikes of the first pass are recent. A later peak must match either, not only the newest.
    const many = new OnsetTracker()
    many.reset(0)
    expect(
      many.process(
        windowAt(0, [
          { frame: 160, midi: 60 },
          { frame: 167, midi: 60 },
        ]),
        0.5,
        4
      ).events
    ).toHaveLength(2)
    expect(
      many.process(
        windowAt(86, [
          { frame: 161, midi: 60 },
          { frame: 167, midi: 60 },
        ]),
        0.5,
        4
      ).events
    ).toHaveLength(0)
  })

  it('keeps repeated strikes separate', () => {
    // Frame gaps of 5, 9, 17, 26 and 35 are about 50, 100, 200, 300 and 400 ms.
    for (const gap of [5, 9, 17, 26, 35]) {
      const tracker = new OnsetTracker()
      tracker.reset(0)
      const strikes = [
        { frame: 40, midi: 60 },
        { frame: 40 + gap, midi: 60 },
      ]

      const { events } = tracker.process(windowAt(0, strikes), 0.5, 4)

      expect(events).toHaveLength(2)
      expect(events[1]!.time - events[0]!.time).toBeGreaterThan(DEDUPE_S)
    }
  })

  it('finds every onset at any supported pass period', () => {
    // Eight notes about 150 ms apart on the frame grid.
    const strikes = Array.from({ length: 8 }, (_, i) => ({
      frame: 120 + 13 * i,
      midi: 60 + i,
    }))

    for (const period of [13, 26, 52, 86, 129]) {
      for (const offset of [0, 3, 7]) {
        const tracker = new OnsetTracker()
        tracker.reset(0)
        const found = []
        for (let start = offset; start <= 330; start += period) {
          found.push(
            ...tracker.process(windowAt(start, strikes), 0.5, 4).events
          )
        }

        expect(found.map((e) => e.midi).sort((a, b) => a - b)).toEqual(
          strikes.map((s) => s.midi)
        )
        for (const event of found) {
          const strike = strikes.find((s) => s.midi === event.midi)
          expect(event.time).toBeCloseTo((strike?.frame ?? -1) * HOP_S, 9)
        }
      }
    }
  })

  it('picks the last frame of a plateau and caps confidence', () => {
    const tracker = new OnsetTracker()
    tracker.reset(0)
    const onsets = new Float32Array(MODEL_FRAMES * MODEL_PITCHES)
    onsets[50 * MODEL_PITCHES + 39] = 1.2
    onsets[51 * MODEL_PITCHES + 39] = 1.2

    const { events } = tracker.process(
      { onsets, startTime: 0, capturedFrom: 0 },
      0.5,
      4
    )

    expect(events).toHaveLength(1)
    expect(events[0]?.time).toBeCloseTo(51 * HOP_S, 9)
    expect(events[0]?.confidence).toBe(1)
  })

  it('recovers an onset delayed by the right edge', () => {
    const tracker = new OnsetTracker()
    tracker.reset(0)
    const strikes = [{ frame: 168, midi: 64 }]

    // Frame 168 is past the last usable frame of the first pass.
    expect(tracker.process(windowAt(0, strikes), 0.5, 4).events).toHaveLength(0)

    const later = tracker.process(windowAt(86, strikes), 0.5, 4)
    expect(later.events).toHaveLength(1)
    expect(later.events[0]?.time).toBeCloseTo(168 * HOP_S, 9)

    // Frame 162 is in the last 100 ms of the first pass, so it is not final yet.
    const late = new OnsetTracker()
    late.reset(0)
    const first = late.process(windowAt(0, []), 0.5, 4)
    expect(first.progress.finalizedUntil).toBeLessThan(162 * HOP_S)
    const found = late.process(windowAt(86, [{ frame: 162, midi: 64 }]), 0.5, 4)
    expect(found.events).toHaveLength(1)
  })

  it('never sends an event behind its watermark', () => {
    const random = seeded(7)
    const strikes: Strike[] = []
    for (let i = 0; i < 80; i++) {
      const frame = 20 + Math.floor(random() * 1500)
      const midi = 40 + Math.floor(random() * 40)
      const clash = strikes.some(
        (s) => s.midi === midi && Math.abs(s.frame - frame) < 6
      )
      if (!clash) strikes.push({ frame, midi, value: 0.6 + random() * 0.35 })
    }

    const tracker = new OnsetTracker()
    tracker.reset(0)
    let watermark = 0
    const sent: { midi: number; time: number }[] = []
    for (let start = 0; start <= 1600;) {
      // Each pass moves every peak by up to one frame.
      const jittered = strikes.map((s) => ({
        ...s,
        frame: s.frame + Math.floor(random() * 3) - 1,
      }))
      const { events, progress } = tracker.process(
        windowAt(start, jittered),
        0.5,
        4
      )

      for (const event of events) {
        expect(event.time).toBeGreaterThan(watermark + 1e-6)
        sent.push({ midi: event.midi, time: event.time })
      }
      expect(progress.finalizedUntil).toBeGreaterThanOrEqual(watermark)
      watermark = progress.finalizedUntil
      start += 13 + Math.floor(random() * 117)
    }

    for (const a of sent) {
      const near = sent.filter(
        (b) => b.midi === a.midi && Math.abs(b.time - a.time) < DEDUPE_S
      )
      expect(near).toHaveLength(1)
      expect(
        strikes.some(
          (s) =>
            s.midi === a.midi && Math.abs(s.frame * HOP_S - a.time) <= 2 * HOP_S
        )
      ).toBe(true)
    }

    // Exact boundary: a peak at the watermark was already final, so it is not sent.
    const boundary = new OnsetTracker()
    boundary.reset(50 * HOP_S)
    expect(
      boundary.process(windowAt(0, [{ frame: 50, midi: 60 }]), 0.5, 4).events
    ).toHaveLength(0)
  })

  it('reports unanalysed audio once', () => {
    const tracker = new OnsetTracker()
    tracker.reset(0)

    const first = tracker.process(windowAt(0, []), 0.5, 4)
    const late = tracker.process(windowAt(300, []), 0.5, 4)
    const next = tracker.process(windowAt(330, []), 0.5, 4)

    expect(first.progress.gap).toBeNull()
    expect(late.progress.gap).not.toBeNull()
    expect(late.progress.gap?.from).toBeCloseTo(
      first.progress.finalizedUntil,
      9
    )
    expect(late.progress.gap?.to).toBeCloseTo((300 + 15) * HOP_S, 9)
    expect(next.progress.gap).toBeNull()
  })

  it('does not report startup padding as missing audio', () => {
    const tracker = new OnsetTracker()
    tracker.reset(0)
    const padded: OnsetWindow = {
      onsets: new Float32Array(MODEL_FRAMES * MODEL_PITCHES),
      startTime: -0.05,
      capturedFrom: 0,
    }

    const { progress } = tracker.process(padded, 0.5, 4)

    expect(progress.gap).toBeNull()
  })

  it('advances through silence and capture restarts', () => {
    const tracker = new OnsetTracker()
    tracker.reset(0)

    expect(tracker.advanceSilence(2)).toEqual({ finalizedUntil: 2, gap: null })
    expect(tracker.advanceSilence(1)).toEqual({ finalizedUntil: 2, gap: null })
    expect(tracker.skipTo(3)).toEqual({
      finalizedUntil: 3,
      gap: { from: 2, to: 3 },
    })
    expect(tracker.skipTo(2.5)).toEqual({ finalizedUntil: 3, gap: null })

    // reset() forgets recent events, so the same peak is sent again.
    const again = new OnsetTracker()
    again.reset(0)
    const window = windowAt(0, [{ frame: 100, midi: 60 }])
    expect(again.process(window, 0.5, 4).events).toHaveLength(1)
    again.reset(0)
    expect(again.process(window, 0.5, 4).events).toHaveLength(1)
  })
})

describe('a low note heard an octave up', () => {
  const samples = (length: number) =>
    Float32Array.from({ length }, (_, i) => {
      let sum = 0
      // B1: every harmonic of 61.7 Hz
      for (let h = 1; h <= 10; h++) sum += Math.sin((2 * Math.PI * h * 61.735 * i) / 22050) / h
      return sum / 4
    })
  const onsets = (frame: number) => {
    const grid = new Float32Array(172 * 88)
    grid[frame * 88 + (47 - 21)] = 0.9 // the model says B2
    return grid
  }

  it('adds the low note, and marks both as unsure', () => {
    const tracker = new OnsetTracker()
    const out = tracker.process(
      { onsets: onsets(60), startTime: 0, capturedFrom: 0, samples: samples(43844), expected: new Set([35]) },
      0.5,
      4
    )
    expect(out.events.map((e) => e.midi)).toEqual([35, 47])
    expect(out.events.every((e) => e.confidence < 0.7)).toBe(true)
  })

  it('leaves a note that was not asked for', () => {
    const out = new OnsetTracker().process(
      { onsets: onsets(60), startTime: 0, capturedFrom: 0, samples: samples(43844), expected: new Set([47]) },
      0.5,
      4
    )
    expect(out.events.map((e) => e.midi)).toEqual([47])
  })

  it('waits for enough audio after the onset', () => {
    const tracker = new OnsetTracker()
    const audio = samples(43844)
    const first = tracker.process(
      { onsets: onsets(165), startTime: 0, capturedFrom: 0, samples: audio, expected: new Set([35]) },
      0.5,
      4
    )
    expect(first.events).toEqual([])
    // the next window starts 30 frames later
    const next = tracker.process(
      { onsets: onsets(135), startTime: (30 * 256) / 22050, capturedFrom: 0, samples: audio, expected: new Set([35]) },
      0.5,
      4
    )
    expect(next.events.map((e) => e.midi)).toEqual([35, 47])
  })
})
