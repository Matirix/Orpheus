import { MODEL_SAMPLE_RATE, MODEL_WINDOW } from './pitch-model'
import { StreamingResampler } from './resample'
import type { CaptureBatch } from './worklet'

const MAX_FILLED_GAP_SECONDS = 2
const GAP_CHUNK = 4096
const ZEROS = new Float32Array(GAP_CHUNK)

/** Audio time of output sample `sampleIndex` (at MODEL_SAMPLE_RATE) for a capture that started at `originFrame`. */
export function sampleTime(
  originFrame: number,
  inputRate: number,
  sampleIndex: number
): number {
  return originFrame / inputRate + sampleIndex / MODEL_SAMPLE_RATE
}

/** A circular buffer. It never shifts its contents. */
export class SampleRing {
  private readonly data: Float32Array
  private written = 0
  /** Index in `data` where the next sample goes. */
  private position = 0

  constructor(capacity: number) {
    this.data = new Float32Array(capacity)
  }

  /** Total samples written since the last clear(). */
  get end(): number {
    return this.written
  }

  write(samples: Float32Array): void {
    const capacity = this.data.length
    // A write longer than the ring keeps only its newest samples, but counts all of them.
    const kept =
      samples.length > capacity
        ? samples.subarray(samples.length - capacity)
        : samples
    const first = Math.min(kept.length, capacity - this.position)
    this.data.set(kept.subarray(0, first), this.position)
    this.data.set(kept.subarray(first), 0)
    this.position = (this.position + kept.length) % capacity
    this.written += samples.length
  }

  /** The newest `length` samples, oldest first. Zeros fill the left side when there are too few. */
  snapshot(length: number): Float32Array {
    const capacity = this.data.length
    if (length > capacity)
      throw new RangeError(
        `Cannot read ${length} samples from a ring of ${capacity}.`
      )
    const out = new Float32Array(length)
    const stored = Math.min(length, this.written)
    const start = (this.position - stored + capacity) % capacity
    const firstLen = Math.min(stored, capacity - start)
    out.set(this.data.subarray(start, start + firstLen), length - stored)
    out.set(
      this.data.subarray(0, stored - firstLen),
      length - stored + firstLen
    )
    return out
  }

  clear(): void {
    this.written = 0
    this.position = 0
  }
}

export interface AudioSnapshot {
  readonly samples: Float32Array // MODEL_WINDOW values
  readonly startTime: number // time of samples[0]; may be before capture started
  readonly endTime: number // time just after the last sample
  readonly capturedFrom: number // time where the current continuous capture starts
}

export interface PushResult {
  readonly restarted: boolean
  readonly rms: number
  readonly peak: number
  readonly endTime: number // time just after this input batch
}

/** Resampled audio in a ring of one model window, with the audio time of every sample. */
export class CaptureBuffer {
  private readonly inputRate: number
  private readonly resampler: StreamingResampler
  private readonly ring = new SampleRing(MODEL_WINDOW)
  private started = false
  private originFrame = 0
  private expectedFrame = 0

  constructor(inputRate: number) {
    this.inputRate = inputRate
    this.resampler = new StreamingResampler(inputRate, MODEL_SAMPLE_RATE)
  }

  push(batch: CaptureBatch): PushResult {
    const { samples } = batch
    if (samples.length === 0)
      throw new RangeError('A capture batch cannot be empty.')

    let restarted = false
    if (!this.started) {
      this.restart(batch.frame)
      restarted = true
    } else if (batch.frame === this.expectedFrame) {
      // Continuous audio.
    } else if (
      batch.frame > this.expectedFrame &&
      batch.frame - this.expectedFrame <=
        MAX_FILLED_GAP_SECONDS * this.inputRate
    ) {
      this.fillGap(batch.frame - this.expectedFrame)
    } else {
      this.restart(batch.frame)
      restarted = true
    }

    this.ring.write(this.resampler.push(samples))
    this.expectedFrame = batch.frame + samples.length

    let sum = 0
    let peak = 0
    for (const v of samples) {
      sum += v * v
      peak = Math.max(peak, Math.abs(v))
    }
    return {
      restarted,
      rms: Math.sqrt(sum / samples.length),
      peak,
      endTime: (batch.frame + samples.length) / this.inputRate,
    }
  }

  snapshot(): AudioSnapshot | null {
    if (!this.started || this.ring.end === 0) return null
    const endIndex = this.ring.end
    return {
      samples: this.ring.snapshot(MODEL_WINDOW),
      startTime: sampleTime(
        this.originFrame,
        this.inputRate,
        endIndex - MODEL_WINDOW
      ),
      endTime: sampleTime(this.originFrame, this.inputRate, endIndex),
      capturedFrom: sampleTime(this.originFrame, this.inputRate, 0),
    }
  }

  reset(): void {
    this.ring.clear()
    this.resampler.reset()
    this.started = false
    this.originFrame = 0
    this.expectedFrame = 0
  }

  private restart(frame: number): void {
    this.reset()
    this.started = true
    this.originFrame = frame
    this.expectedFrame = frame
  }

  /** Zeros for audio that was not captured, so the timeline stays exact. */
  private fillGap(missing: number): void {
    let remaining = missing
    while (remaining > 0) {
      const n = Math.min(GAP_CHUNK, remaining)
      this.ring.write(this.resampler.push(ZEROS.subarray(0, n)))
      remaining -= n
    }
  }
}
