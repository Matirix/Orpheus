import type { DetectionProgress, NoteOnEvent } from './events'
import {
  MODEL_FRAMES,
  MODEL_HOP,
  MODEL_LOW_MIDI,
  MODEL_PITCHES,
  MODEL_SAMPLE_RATE,
} from './pitch-model'

/** Overlap between passes. A note this close to the right edge is judged again on the next pass. */
export const OVERLAP_S = 0.1
export const DEDUPE_S = 0.05 // [tune] 0.04..0.055
/** Frames at the left edge that are not scanned, because their context is missing. */
export const LEFT_GUARD_FRAMES = 15
export const EDGE_LAG_FRAMES = { fast: 2, balanced: 4, accurate: 8 } as const // each value [tune] +/- 1

const TOLERANCE_S = 1e-6

/** True while there is loud audio that the tracker has not finalized. */
export function needsPass(lastLoud: number, finalizedUntil: number): boolean {
  return lastLoud > finalizedUntil + TOLERANCE_S
}

/** Recent event times are kept for this long behind the watermark. */
const RECENT_S = 1

export interface OnsetWindow {
  readonly onsets: Float32Array // 172 x 88, row-major
  readonly startTime: number // audio time of frame 0
  readonly capturedFrom: number // start of continuous capture
}
export interface TrackerUpdate {
  readonly events: NoteOnEvent[]
  readonly progress: DetectionProgress
}

/** Turns onset frames into note events, each sent once, and tracks how far the audio is final. */
export class OnsetTracker {
  /** Every mic onset at or before this time has been sent. */
  private finalizedUntil = 0
  private readonly recent = new Map<number, number[]>()

  /** Starts a timeline at `time`. Nothing before it is scanned. */
  reset(time: number): void {
    this.finalizedUntil = time
    this.recent.clear()
  }

  process(
    window: OnsetWindow,
    threshold: number,
    edgeLagFrames: number
  ): TrackerUpdate {
    if (edgeLagFrames < 1)
      throw new RangeError('The edge lag must be at least one frame.')
    const from = this.finalizedUntil
    const lastFrame = MODEL_FRAMES - 1 - edgeLagFrames
    const lastTime = frameTime(window, lastFrame)

    let safeStart =
      window.startTime + (LEFT_GUARD_FRAMES * MODEL_HOP) / MODEL_SAMPLE_RATE
    // Before capture, the window is padding, so nothing is missing on the left.
    if (window.startTime <= window.capturedFrom) safeStart = window.capturedFrom
    const gap = safeStart > from + TOLERANCE_S ? { from, to: safeStart } : null

    const lower = Math.max(from, safeStart)
    const events: NoteOnEvent[] = []
    for (let k = 0; k <= lastFrame; k++) {
      const time = frameTime(window, k)
      if (time < lower - TOLERANCE_S || time <= from + TOLERANCE_S) continue
      for (let p = 0; p < MODEL_PITCHES; p++) {
        const value = at(window.onsets, k, p)
        const prev = k === 0 ? -Infinity : at(window.onsets, k - 1, p)
        const next = at(window.onsets, k + 1, p)
        // Positive comparisons, so a NaN neighbour never makes a peak.
        if (
          !Number.isFinite(value) ||
          !(value > threshold && value >= prev && value > next)
        ) {
          continue
        }
        const midi = p + MODEL_LOW_MIDI
        const times = this.recent.get(midi) ?? []
        if (times.some((t) => Math.abs(time - t) < DEDUPE_S)) continue
        times.push(time)
        this.recent.set(midi, times)
        events.push({
          midi,
          time,
          confidence: Math.min(1, value),
          source: 'mic',
          provisional: false,
        })
      }
    }

    const reached = Math.max(from, gap ? safeStart : from, lastTime - OVERLAP_S)
    this.finalizedUntil = reached
    this.prune()
    return { events, progress: { finalizedUntil: reached, gap } }
  }

  /** There was no unscanned sound up to `time`. */
  advanceSilence(time: number): DetectionProgress {
    if (time > this.finalizedUntil) this.finalizedUntil = time
    return { finalizedUntil: this.finalizedUntil, gap: null }
  }

  /** Reports lost audio after capture restarts and moves the watermark to `time`. */
  skipTo(time: number): DetectionProgress {
    if (time <= this.finalizedUntil + TOLERANCE_S) {
      return { finalizedUntil: this.finalizedUntil, gap: null }
    }
    const gap = { from: this.finalizedUntil, to: time }
    this.finalizedUntil = time
    return { finalizedUntil: time, gap }
  }

  private prune(): void {
    const oldest = this.finalizedUntil - RECENT_S
    for (const [midi, times] of this.recent) {
      this.recent.set(
        midi,
        times.filter((t) => t >= oldest)
      )
    }
  }
}

function frameTime(window: OnsetWindow, frame: number): number {
  return window.startTime + (frame * MODEL_HOP) / MODEL_SAMPLE_RATE
}

function at(onsets: Float32Array, frame: number, pitch: number): number {
  return onsets[frame * MODEL_PITCHES + pitch] ?? NaN
}
