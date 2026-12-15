import * as tf from '@tensorflow/tfjs'
import { CaptureBuffer } from './capture-buffer'
import {
  DEFAULT_DETECTOR_SETTINGS,
  EMPTY_DIAGNOSTICS,
  type Diagnostics,
  type DetectorSettings,
  type NoteDetector,
  type Unsubscribe,
} from './detector'
import type { DetectionProgress, NoteOnEvent } from './events'
import { EDGE_LAG_FRAMES, OVERLAP_S, OnsetTracker, needsPass } from './onset-tracker'
import {
  MODEL_FRAMES,
  MODEL_LOW_MIDI,
  MODEL_PITCHES,
  PitchModel,
  type ModelOutput,
} from './pitch-model'
import type {
  ExpectedWorkletInput,
  ExpectedWorkletOutput,
} from './expected-messages'
import expectedWorkletUrl from './expected.worklet.ts?worker&url'
import { CAPTURE_WORKLET_SRC, type CaptureBatch } from './worklet'

const READBACK: Record<string, [number, number]> = {
  fast: [1, 3],
  balanced: [2, 5],
  accurate: [3, 6],
}
const MAX_FAILED_PASSES = 3
const RETRY_MS = 250
const IDLE_MS = 20
const TOLERANCE_S = 1e-6
const MIC_GONE = 'The microphone was disconnected. Press Play to start again.'
const MIC_MUTED = 'The microphone was muted. Press Play to start again.'
const AUDIO_STOPPED = 'Audio was interrupted. Press Play to start again.'
const DETECTION_STOPPED =
  'Note detection stopped working. Press Play to try again.'
/** A provisional hit within this time of a Basic Pitch onset of the same pitch is already confirmed. */
const CONFIRM_WINDOW_S = 0.15
/** How much Basic Pitch onset history is kept for that check. */
const EXPECTED_MEMORY_S = 1.5
const ONSET_MEMORY_S = 1
/** Provisional feedback is unreliable above this sample rate, so only Basic Pitch runs there. */
const EXPECTED_MAX_RATE = 48000
/** The peak probability covers this much audio, and falls to zero over it. */
const PEAK_WINDOW_S = 2

/** One microphone run. Only the current run (matching runId) may do anything. */
interface Capture {
  readonly id: number
  readonly ctx: AudioContext
  readonly ownsCtx: boolean
  buffer: CaptureBuffer | null
  readonly tracker: OnsetTracker
  stream: MediaStream | null
  source: MediaStreamAudioSourceNode | null
  node: AudioWorkletNode | null
  /** End time of the newest loud batch. */
  lastLoud: number
  silent: boolean
  /** Bumped on each capture restart. A pass that started earlier is ignored. */
  epoch: number
  /** Progress has been reported up to this time. */
  watermark: number
  /** Removes this run's listeners on the track and the context. */
  readonly listeners: AbortController
  /** The next pass, so stop() can cancel it. */
  timer: ReturnType<typeof setTimeout> | null
  /** The expected-note worklet, if it loaded. It listens to the same source. */
  expectedNode: AudioWorkletNode | null
  /** Recent Basic Pitch onsets, for the duplicate check. */
  confirmed: NoteOnEvent[]
  /** Time of the newest Basic Pitch onset in this run. */
  newestOnset: number
  /** Low notes heard an octave up, while their keys are still lit. */
  readonly lowered: Set<number>
}

/** Adds cb to the set and returns the function that removes only that callback. */
function addListener<T>(set: Set<T>, cb: T): Unsubscribe {
  set.add(cb)
  return () => {
    set.delete(cb)
  }
}

/** Calls each listener even if an earlier one throws. */
function notify<A extends unknown[]>(
  cbs: Set<(...args: A) => void>,
  ...args: A
): void {
  for (const cb of cbs) {
    try {
      cb(...args)
    } catch (err) {
      console.error(err)
    }
  }
}

function cancelled(): DOMException {
  return new DOMException('Start was cancelled.', 'AbortError')
}

function toMs(seconds: number | undefined): number | null {
  return typeof seconds === 'number' ? seconds * 1000 : null
}

function inRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max
}

/** Device and group ids are left out. A setting the browser does not report is null, not off. */
function describeInput(track: MediaStreamTrack): string {
  const settings: Record<string, unknown> = { ...track.getSettings?.() }
  delete settings.deviceId
  delete settings.groupId
  const known = navigator.mediaDevices?.getSupportedConstraints?.()
  const supported = {
    echoCancellation: known?.echoCancellation ?? null,
    noiseSuppression: known?.noiseSuppression ?? null,
    autoGainControl: known?.autoGainControl ?? null,
  }
  return JSON.stringify({ settings, supported })
}

export class BasicPitchDetector implements NoteDetector {
  private readonly notesCbs = new Set<(sounding: Set<number>) => void>()
  private readonly eventCbs = new Set<(event: NoteOnEvent) => void>()
  private readonly progressCbs = new Set<(progress: DetectionProgress) => void>()
  private readonly levelCbs = new Set<(rms: number, peak: number, time: number) => void>()
  private readonly startedCbs = new Set<(inputLabel: string) => void>()
  private readonly interruptedCbs = new Set<(reason: string) => void>()
  private readonly model: PitchModel
  private capture: Capture | null = null
  /** The model call in progress. It can belong to a run that has already stopped. */
  private modelCall: Promise<ModelOutput> | null = null
  private runId = 0
  private failedPasses = 0
  private chunkCount = 0
  private peakProb = 0
  /** Highest onset of the last pass that found one, and the audio time that pass ended. */
  private peakValue = 0
  private peakTime = -Infinity
  private inferMs = 0
  private snapshotAgeMs = 0
  private skippedSeconds = 0
  private inputLevel = 0
  private inputLabel = ''
  private inputSettings = ''
  private baseLatencyMs: number | null = null
  private outputLatencyMs: number | null = null
  private settings: DetectorSettings = { ...DEFAULT_DETECTOR_SETTINGS }
  /** The latest expected pitches. Kept even before Play, and sent to the worklet when it loads. */
  private expected: number[] = []
  /** When each pitch last left the expected list. */
  private readonly droppedAt = new Map<number, number>()
  private expectedWarned = false

  constructor(model: PitchModel = new PitchModel()) {
    this.model = model
  }

  preload(): Promise<void> {
    return this.model.load()
  }

  async start(ctx?: AudioContext): Promise<void> {
    this.stop()
    const id = ++this.runId
    const audio = ctx ?? new AudioContext({ latencyHint: 'interactive' })
    const capture: Capture = {
      id,
      ctx: audio,
      ownsCtx: ctx === undefined,
      buffer: null,
      tracker: new OnsetTracker(),
      stream: null,
      source: null,
      node: null,
      lastLoud: -Infinity,
      silent: false,
      epoch: 0,
      watermark: 0,
      listeners: new AbortController(),
      timer: null,
      expectedNode: null,
      confirmed: [],
      newestOnset: -Infinity,
      lowered: new Set(),
    }
    this.capture = capture
    this.failedPasses = 0
    this.skippedSeconds = 0
    this.peakValue = 0
    this.peakTime = -Infinity
    this.peakProb = 0
    try {
      const buffer = new CaptureBuffer(audio.sampleRate)
      capture.buffer = buffer
      // Before the first await, so Safari keeps the tap's permission to start audio.
      const resuming = audio.resume()
      await resuming
      this.assertCurrent(id)
      await this.model.load()
      this.assertCurrent(id)

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      })
      if (this.runId !== id) {
        for (const t of stream.getTracks()) t.stop()
        throw cancelled()
      }
      capture.stream = stream
      const track = stream.getAudioTracks()[0]
      if (!track) throw new Error('The microphone gave no audio track.')

      const url = URL.createObjectURL(
        new Blob([CAPTURE_WORKLET_SRC], { type: 'application/javascript' })
      )
      try {
        await audio.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      this.assertCurrent(id)

      const source = audio.createMediaStreamSource(stream)
      const node = new AudioWorkletNode(audio, 'orpheus-capture')
      capture.source = source
      capture.node = node
      source.connect(node)
      node.port.onmessage = (e: MessageEvent<CaptureBatch>) => {
        if (this.runId !== id) return
        this.chunkCount++
        const result = buffer.push(e.data)
        this.inputLevel = result.rms
        if (result.rms >= this.settings.gate) capture.lastLoud = result.endTime
        this.send(id, this.levelCbs, result.rms, result.peak, result.endTime)
        if (this.runId !== id) return
        if (result.restarted)
          this.onRestart(capture, e.data.frame / audio.sampleRate)
      }

      this.inputLabel = track.label || 'Default microphone'
      this.inputSettings = describeInput(track)
      this.baseLatencyMs = toMs(audio.baseLatency)
      this.outputLatencyMs = toMs(audio.outputLatency)
      this.watchInterruptions(capture, track)
      // These can happen during start-up, before the listeners are added.
      if (track.readyState === 'ended') this.interrupt(id, MIC_GONE)
      else if (audio.state !== 'running') this.interrupt(id, AUDIO_STOPPED)
      this.assertCurrent(id)
      this.send(id, this.startedCbs, this.inputLabel)
      this.assertCurrent(id)
    } catch (err) {
      if (this.runId !== id) throw cancelled()
      this.stop()
      throw err
    }
    // Optional: Basic Pitch runs even if this fails, so Play does not wait for it.
    void this.startExpected(capture)
    void this.pass(id)
  }

  /** Loads the expected-note worklet on the same microphone. A failure is logged once and otherwise ignored. */
  private async startExpected(capture: Capture): Promise<void> {
    if (capture.ctx.sampleRate > EXPECTED_MAX_RATE) return
    const id = capture.id
    try {
      await capture.ctx.audioWorklet.addModule(expectedWorkletUrl)
      this.assertCurrent(id)
      const node = new AudioWorkletNode(capture.ctx, 'orpheus-expected')
      capture.source?.connect(node)
      node.port.onmessage = (e: MessageEvent<ExpectedWorkletOutput>) =>
        this.onExpectedHit(id, capture, e.data)
      capture.expectedNode = node
      this.postToExpected({ type: 'gate', rms: this.settings.gate })
      this.postToExpected({ type: 'expected', midis: [...this.expected] })
    } catch (err) {
      if (this.runId !== id) return
      if (!this.expectedWarned) {
        this.expectedWarned = true
        console.warn(
          'Expected-note detection is off. Basic Pitch still runs.',
          err
        )
      }
    }
  }

  private postToExpected(message: ExpectedWorkletInput): void {
    this.capture?.expectedNode?.port.postMessage(message)
  }

  /**
   * A provisional hit from the expected-note worklet. It is only a hint: it never
   * changes the audio pipeline, so it stays out of the progress and onset state.
   */
  private onExpectedHit(
    id: number,
    capture: Capture,
    hit: ExpectedWorkletOutput
  ): void {
    if (this.runId !== id) return
    if (!this.expected.includes(hit.midi)) return // unexpected, or no longer expected
    const time = hit.frame / capture.ctx.sampleRate
    if (time <= capture.watermark + TOLERANCE_S) return // stale: already decided
    const confirmed = capture.confirmed.some(
      (c) => c.midi === hit.midi && Math.abs(c.time - time) <= CONFIRM_WINDOW_S
    )
    if (confirmed) return
    this.send(id, this.eventCbs, {
      midi: hit.midi,
      time,
      confidence: hit.confidence,
      source: 'expected',
      provisional: true,
    })
  }

  /** Detection runs behind the player, so a note that just stopped being expected still counts. */
  private recentlyExpected(now: number): Set<number> {
    const wanted = new Set(this.expected)
    for (const [midi, time] of this.droppedAt) if (time > now - EXPECTED_MEMORY_S) wanted.add(midi)
    return wanted
  }

  private assertCurrent(id: number): void {
    if (this.runId !== id) throw cancelled()
  }

  private watchInterruptions(capture: Capture, track: MediaStreamTrack): void {
    const signal = capture.listeners.signal
    track.addEventListener(
      'ended',
      () => this.interrupt(capture.id, MIC_GONE),
      { signal }
    )
    track.addEventListener(
      'mute',
      () => this.interrupt(capture.id, MIC_MUTED),
      { signal }
    )
    capture.ctx.addEventListener(
      'statechange',
      () => {
        if (capture.ctx.state !== 'running')
          this.interrupt(capture.id, AUDIO_STOPPED)
      },
      { signal }
    )
  }

  /** Stops the run, then reports why. Only the first cause counts, because stop() ends the run. */
  private interrupt(id: number, reason: string): void {
    if (this.runId !== id) return
    this.stop()
    notify(this.interruptedCbs, reason)
  }

  /** A continuous capture starts at `from`. The first one begins the timeline; later ones report the lost audio. */
  private onRestart(capture: Capture, from: number): void {
    capture.epoch++
    if (capture.epoch === 1) {
      capture.tracker.reset(from)
      capture.watermark = from
      return
    }
    if (from < capture.watermark - TOLERANCE_S) {
      this.interrupt(capture.id, AUDIO_STOPPED)
      return
    }
    this.publish(capture.id, capture, capture.tracker.skipTo(from))
  }

  private publish(
    id: number,
    capture: Capture,
    progress: DetectionProgress
  ): void {
    if (this.runId !== id) return
    capture.watermark = progress.finalizedUntil
    if (progress.gap) this.skippedSeconds += progress.gap.to - progress.gap.from
    this.send(id, this.progressCbs, progress)
  }

  /** Like notify(), but stops as soon as the run ends. */
  private send<A extends unknown[]>(
    id: number,
    cbs: Set<(...args: A) => void>,
    ...args: A
  ): void {
    for (const cb of cbs) {
      if (this.runId !== id) return
      try {
        cb(...args)
      } catch (err) {
        console.error(err)
      }
    }
  }

  private schedule(capture: Capture, ms: number): void {
    if (this.runId !== capture.id) return
    capture.timer = setTimeout(() => void this.pass(capture.id), ms)
  }

  private async pass(id: number): Promise<void> {
    const capture = this.capture
    if (this.runId !== id || !capture) return
    if (this.modelCall) {
      await this.modelCall.catch(() => {})
      if (this.runId !== id) return
    }

    // One snapshot per pass, so its samples and times match.
    const snap = capture.buffer?.snapshot()
    if (!snap) {
      this.schedule(capture, IDLE_MS)
      return
    }
    if (!needsPass(capture.lastLoud, capture.watermark)) {
      // Every loud batch is final, so the audio up to the snapshot's end is silence.
      if (!capture.silent) {
        capture.silent = true
        this.sendNotes(new Set())
      }
      // A new note's onset can be placed slightly before its first loud batch.
      this.publish(
        id,
        capture,
        capture.tracker.advanceSilence(snap.endTime - OVERLAP_S)
      )
      this.peakProb = this.peakAt(snap.endTime)
      this.schedule(capture, IDLE_MS)
      return
    }
    capture.silent = false

    const epoch = capture.epoch
    const t0 = performance.now()
    let output: ModelOutput
    const call = this.model.run(snap.samples)
    this.modelCall = call
    try {
      output = await call
    } catch (err) {
      if (this.runId !== id) return
      console.error(err)
      this.failedPasses++
      if (this.failedPasses >= MAX_FAILED_PASSES) {
        this.interrupt(id, DETECTION_STOPPED)
        return
      }
      this.schedule(capture, RETRY_MS)
      return
    } finally {
      if (this.modelCall === call) this.modelCall = null
    }
    if (this.runId !== id) return
    // The model call worked, even if its result is stale.
    this.failedPasses = 0
    if (capture.epoch !== epoch) {
      // The audio restarted during inference, so this result is stale.
      this.schedule(capture, 0)
      return
    }

    const ms = performance.now() - t0
    this.inferMs = this.inferMs ? this.inferMs * 0.8 + ms * 0.2 : ms
    this.snapshotAgeMs =
      Math.max(0, capture.ctx.currentTime - snap.endTime) * 1000

    const update = capture.tracker.process(
      {
        onsets: output.onsets,
        startTime: snap.startTime,
        capturedFrom: snap.capturedFrom,
        samples: snap.samples,
        expected: this.recentlyExpected(capture.ctx.currentTime),
      },
      this.settings.onsetThreshold,
      EDGE_LAG_FRAMES[this.settings.speed]
    )
    // Events come before the progress that finalises them.
    for (const event of update.events) {
      if (this.runId !== id) return
      capture.confirmed.push(event)
      capture.newestOnset = Math.max(capture.newestOnset, event.time)
      this.send(id, this.eventCbs, event)
    }
    if (update.events.length > 0) {
      const cutoff = capture.newestOnset - ONSET_MEMORY_S
      capture.confirmed = capture.confirmed.filter((c) => c.time >= cutoff)
    }
    this.publish(id, capture, update.progress)
    for (const midi of update.lowered) capture.lowered.add(midi)

    let peak = 0
    for (const v of output.onsets) peak = Math.max(peak, v)
    // A pass with no onset above zero leaves the last peak to decay, rather than clearing it.
    if (peak > 0) {
      this.peakValue = peak
      this.peakTime = snap.endTime
    }
    this.peakProb = this.peakAt(snap.endTime)
    if (this.runId !== id) return
    this.lightKeys(output.frames, capture.lowered)
    this.schedule(capture, 0)
  }

  /** The peak as of audio time `now`: it falls in a straight line to zero over PEAK_WINDOW_S. */
  private peakAt(now: number): number {
    const fraction = 1 - (now - this.peakTime) / PEAK_WINDOW_S
    return this.peakValue * Math.min(1, Math.max(0, fraction))
  }

  private lightKeys(frames: Float32Array, lowered: Set<number>): void {
    const [back = 0, count = 0] = READBACK[this.settings.speed] ?? []
    const end = MODEL_FRAMES - back
    const start = Math.max(0, end - count)
    const lit = new Set<number>()
    for (let t = start; t < end; t++) {
      for (let p = 0; p < MODEL_PITCHES; p++) {
        if (
          (frames[t * MODEL_PITCHES + p] ?? 0) > this.settings.frameThreshold
        ) {
          lit.add(p + MODEL_LOW_MIDI)
        }
      }
    }
    // A corrected note lights its own key instead of the octave above, while the model still hears it.
    for (const low of lowered) {
      if (lit.delete(low + 12)) lit.add(low)
      else lowered.delete(low)
    }
    this.sendNotes(lit)
  }

  private sendNotes(sounding: Set<number>): void {
    this.send(this.runId, this.notesCbs, sounding)
  }

  stop(): void {
    this.runId++
    const capture = this.capture
    this.capture = null
    if (!capture) return
    capture.listeners.abort()
    if (capture.timer !== null) clearTimeout(capture.timer)
    if (capture.node) {
      capture.node.port.onmessage = null
      capture.node.disconnect()
    }
    if (capture.expectedNode) {
      capture.expectedNode.port.postMessage({ type: 'expected', midis: [] })
      capture.expectedNode.port.onmessage = null
      capture.expectedNode.disconnect()
    }
    capture.source?.disconnect()
    for (const t of capture.stream?.getTracks() ?? []) t.stop()
    if (capture.ownsCtx) {
      capture.ctx.close().catch((err: unknown) => {
        console.warn('Could not close the audio context.', err)
      })
    }
  }

  dispose(): void {
    this.stop()
    this.model.dispose()
  }

  onNotes(cb: (sounding: Set<number>) => void): Unsubscribe {
    return addListener(this.notesCbs, cb)
  }

  onEvent(cb: (event: NoteOnEvent) => void): Unsubscribe {
    return addListener(this.eventCbs, cb)
  }

  onProgress(cb: (progress: DetectionProgress) => void): Unsubscribe {
    return addListener(this.progressCbs, cb)
  }

  onLevel(cb: (rms: number, peak: number, time: number) => void): Unsubscribe {
    return addListener(this.levelCbs, cb)
  }

  onStarted(cb: (inputLabel: string) => void): Unsubscribe {
    return addListener(this.startedCbs, cb)
  }

  onInterrupted(cb: (reason: string) => void): Unsubscribe {
    return addListener(this.interruptedCbs, cb)
  }

  setExpected(midis: readonly number[]): void {
    const now = this.capture?.ctx.currentTime ?? 0
    for (const midi of this.expected) this.droppedAt.set(midi, now)
    this.expected = [...midis]
    this.postToExpected({ type: 'expected', midis: [...midis] })
  }

  /** Checks everything first, so a bad value leaves the old settings in place. */
  setSettings(settings: Partial<DetectorSettings>): void {
    const next = { ...this.settings, ...settings }
    if (
      !inRange(next.frameThreshold, 0.05, 0.95) ||
      !inRange(next.onsetThreshold, 0.05, 0.95) ||
      !inRange(next.gate, 0, 0.1) ||
      !Object.hasOwn(READBACK, next.speed)
    ) {
      throw new RangeError('Detector settings are out of range.')
    }
    if (next.gate !== this.settings.gate) {
      this.postToExpected({ type: 'gate', rms: next.gate })
    }
    this.settings = next
  }

  getSettings(): DetectorSettings {
    return { ...this.settings }
  }

  getDiagnostics(): Diagnostics {
    const ctx = this.capture?.ctx
    return {
      ...EMPTY_DIAGNOSTICS,
      ctxState: ctx?.state || 'closed',
      ctxSampleRate: ctx?.sampleRate || 0,
      chunkCount: this.chunkCount,
      inputLevel: this.inputLevel,
      gate: this.settings.gate,
      peakProb: this.peakProb,
      inferenceMs: this.inferMs,
      snapshotAgeMs: this.snapshotAgeMs,
      skippedSeconds: this.skippedSeconds,
      tensorCount: tf.memory().numTensors,
      baseLatencyMs: this.baseLatencyMs,
      outputLatencyMs: this.outputLatencyMs,
      inputLabel: this.inputLabel,
      inputSettings: this.inputSettings,
    }
  }
}
