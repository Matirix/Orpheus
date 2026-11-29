import { describe, expect, it } from 'vitest'
import {
  CaptureBuffer,
  SampleRing,
  sampleTime,
} from '../../src/audio/capture-buffer'
import { MODEL_SAMPLE_RATE, MODEL_WINDOW } from '../../src/audio/pitch-model'
import type { CaptureBatch } from '../../src/audio/worklet'

const IN_RATE = 48000

function batch(frame: number, value: number, length = 512): CaptureBatch {
  return { frame, samples: new Float32Array(length).fill(value) }
}

describe('SampleRing', () => {
  it('keeps the newest samples in order', () => {
    const ring = new SampleRing(5)
    ring.write(new Float32Array([1, 2]))
    expect(Array.from(ring.snapshot(4))).toEqual([0, 0, 1, 2])

    ring.write(new Float32Array([3, 4, 5, 6, 7]))
    expect(Array.from(ring.snapshot(5))).toEqual([3, 4, 5, 6, 7])

    // Longer than the ring: only the newest five are kept, but all twelve are counted.
    ring.write(Float32Array.from({ length: 12 }, (_, i) => 8 + i))
    expect(ring.end).toBe(19)
    expect(Array.from(ring.snapshot(5))).toEqual([15, 16, 17, 18, 19])
    expect(() => ring.snapshot(6)).toThrow(RangeError)
  })
})

describe('CaptureBuffer', () => {
  it('measures only captured audio', () => {
    const buffer = new CaptureBuffer(IN_RATE)
    buffer.push(batch(0, 0.5))
    // A 100-sample gap is filled with zeros, but the next batch's RMS must not include them.
    const result = buffer.push(batch(612, 0.5))
    expect(result.restarted).toBe(false)
    expect(result.rms).toBeCloseTo(0.5)
    expect(result.peak).toBeCloseTo(0.5)
  })

  it('fills short gaps', () => {
    const buffer = new CaptureBuffer(IN_RATE)
    buffer.push(batch(0, 0.5))
    const gapEnd = 512 + 2 * IN_RATE
    const result = buffer.push(batch(gapEnd, 0.5))

    expect(result.restarted).toBe(false)
    const snap = buffer.snapshot()
    expect(snap).not.toBeNull()
    // The timeline still follows the frames: the last sample is at the end of the batch.
    const lastOutputTime = (gapEnd + 512 - 32) / IN_RATE
    expect(Math.abs((snap?.endTime ?? 0) - lastOutputTime)).toBeLessThanOrEqual(
      1.5 / MODEL_SAMPLE_RATE
    )
    expect(snap?.capturedFrom).toBe(0)
  })

  it('restarts after long gaps and backward frames', () => {
    const buffer = new CaptureBuffer(IN_RATE)
    buffer.push(batch(0, 0.5))
    const longGap = buffer.push(batch(512 + 3 * IN_RATE, 0.5))
    expect(longGap.restarted).toBe(true)
    expect(buffer.snapshot()?.capturedFrom).toBe((512 + 3 * IN_RATE) / IN_RATE)

    const backward = buffer.push(batch(1000, 0.5))
    expect(backward.restarted).toBe(true)
    expect(buffer.snapshot()?.capturedFrom).toBe(1000 / IN_RATE)

    // At 22,050 Hz nothing is resampled, so the newest samples are the restarted batch alone.
    const raw = new CaptureBuffer(22050)
    for (let f = 0; f < 4; f++) raw.push(batch(f * 512, 0.5))
    const restarted = raw.push(batch(2048 + 3 * 22050, 0.25))
    const snap = raw.snapshot()
    expect(restarted.restarted).toBe(true)
    expect(snap?.endTime).toBeCloseTo((2048 + 3 * 22050 + 512) / 22050, 9)
    expect(snap?.samples.at(-512)).toBe(0.25)
    expect(snap?.samples.at(-513)).toBe(0)
  })

  it('reports no snapshot before any output, and restarts on the first batch', () => {
    const buffer = new CaptureBuffer(IN_RATE)
    expect(buffer.snapshot()).toBeNull()
    expect(buffer.push(batch(0, 0.5)).restarted).toBe(true)
    expect(buffer.snapshot()?.samples).toHaveLength(MODEL_WINDOW)
  })

  it('rejects an empty batch', () => {
    const buffer = new CaptureBuffer(IN_RATE)
    expect(() =>
      buffer.push({ frame: 0, samples: new Float32Array(0) })
    ).toThrow(RangeError)
  })

  it('does not accumulate clock drift', () => {
    const originFrame = 60 * 60 * IN_RATE
    const sixtyMinutesOut = 60 * 60 * MODEL_SAMPLE_RATE
    const expected = originFrame / IN_RATE + 3600
    expect(
      Math.abs(sampleTime(originFrame, IN_RATE, sixtyMinutesOut) - expected)
    ).toBeLessThan(1e-6)
  })
})
