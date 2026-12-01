import { CaptureBuffer } from '../src/audio/capture-buffer'
import { DEFAULT_DETECTOR_SETTINGS } from '../src/audio/detector'
import type { NoteOnEvent } from '../src/audio/events'
import { EDGE_LAG_FRAMES, OVERLAP_S, OnsetTracker, needsPass } from '../src/audio/onset-tracker'
import type { PitchModel } from '../src/audio/pitch-model'
import { CAPTURE_BATCH } from '../src/audio/worklet'

/** The start is not frame 0, so frame numbers and times are not zero-based. */
const START_OFFSET_FRAMES = 137

export interface Replayed {
  events: NoteOnEvent[]
  passes: number
  skippedSeconds: number
  finalizedUntil: number
  origin: number
}

/**
 * Feeds audio through the real capture buffer, model and onset tracker, one batch
 * at a time, running a pass after every `periodMs` of new audio (plus the offset).
 */
export async function replay(
  model: PitchModel,
  rate: number,
  samples: Float32Array,
  periodMs: number,
  offsetMs: number
): Promise<Replayed> {
  const buffer = new CaptureBuffer(rate)
  const tracker = new OnsetTracker()
  const startFrame = 3 * rate + START_OFFSET_FRAMES
  const origin = startFrame / rate
  tracker.reset(origin)

  const padded = new Float32Array(Math.ceil(samples.length / CAPTURE_BATCH) * CAPTURE_BATCH)
  padded.set(samples)
  const periodSamples = Math.round((periodMs * rate) / 1000)
  // The first pass comes at the offset, or after one period when there is no offset.
  let nextPass = offsetMs > 0 ? Math.round((offsetMs * rate) / 1000) : periodSamples
  const events: NoteOnEvent[] = []
  let passes = 0
  let skippedSeconds = 0
  let finalizedUntil = origin
  let passedAt = 0
  let lastLoud = -Infinity

  const pass = async (consumed: number): Promise<void> => {
    const snap = buffer.snapshot()
    passedAt = consumed
    if (!snap) return
    if (!needsPass(lastLoud, finalizedUntil)) {
      // Production skips the model when no loud audio is waiting, and only advances the tracker.
      finalizedUntil = tracker.advanceSilence(snap.endTime - OVERLAP_S).finalizedUntil
      return
    }
    const output = await model.run(snap.samples)
    const update = tracker.process(
      { onsets: output.onsets, startTime: snap.startTime, capturedFrom: snap.capturedFrom },
      DEFAULT_DETECTOR_SETTINGS.onsetThreshold,
      EDGE_LAG_FRAMES[DEFAULT_DETECTOR_SETTINGS.speed]
    )
    passes++
    events.push(...update.events)
    if (update.progress.gap) {
      skippedSeconds += update.progress.gap.to - update.progress.gap.from
    }
    finalizedUntil = update.progress.finalizedUntil
  }

  for (let at = 0; at < padded.length; at += CAPTURE_BATCH) {
    const pushed = buffer.push({
      frame: startFrame + at,
      samples: padded.subarray(at, at + CAPTURE_BATCH),
    })
    if (pushed.rms >= DEFAULT_DETECTOR_SETTINGS.gate) lastLoud = pushed.endTime
    const consumed = at + CAPTURE_BATCH
    while (consumed >= nextPass) {
      await pass(consumed)
      nextPass += periodSamples
    }
  }
  // One last pass, so the end of the audio is judged too.
  if (passedAt < padded.length) await pass(padded.length)

  return { events, passes, skippedSeconds, finalizedUntil, origin }
}
