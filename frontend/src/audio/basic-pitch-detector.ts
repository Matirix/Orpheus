import * as tf from '@tensorflow/tfjs'
import {
  DEFAULT_DETECTOR_SETTINGS,
  EMPTY_DIAGNOSTICS,
  type Diagnostics,
  type DetectorSettings,
  type NoteDetector,
  type Unsubscribe,
} from './detector'
import type { DetectionProgress, NoteOnEvent } from './events'
import {
  MODEL_FRAMES,
  MODEL_LOW_MIDI,
  MODEL_PITCHES,
  MODEL_SAMPLE_RATE,
  MODEL_WINDOW,
  PitchModel,
  type ModelOutput,
} from './pitch-model'

const READBACK: Record<string, [number, number]> = {
  fast: [1, 3],
  balanced: [2, 5],
  accurate: [3, 6],
}
const MAX_FAILED_PASSES = 3
const RETRY_MS = 250
const MIC_GONE = 'The microphone was disconnected. Press Play to start again.'
const MIC_MUTED = 'The microphone was muted. Press Play to start again.'
const AUDIO_STOPPED = 'Audio was interrupted. Press Play to start again.'
const DETECTION_STOPPED = 'Note detection stopped working. Press Play to try again.'

const WORKLET_SRC = `
class Cap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice()); return true; }
}
registerProcessor("cap", Cap);
`

/** One microphone run. Only the current run (matching runId) may do anything. */
interface Capture {
  readonly id: number
  readonly ctx: AudioContext
  readonly ownsCtx: boolean
  stream: MediaStream | null
  source: MediaStreamAudioSourceNode | null
  node: AudioWorkletNode | null
}

/** Adds cb to the set and returns the function that removes only that callback. */
function addListener<T>(set: Set<T>, cb: T): Unsubscribe {
  set.add(cb)
  return () => {
    set.delete(cb)
  }
}

/** Calls each listener even if an earlier one throws. */
function notify<A extends unknown[]>(cbs: Set<(...args: A) => void>, ...args: A): void {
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
  private runId = 0
  private failedPasses = 0
  private chunkCount = 0
  private maxProb = 0
  private inferMs = 0
  private inputLevel = 0
  private inputLabel = ''
  private inputSettings = ''
  private baseLatencyMs: number | null = null
  private outputLatencyMs: number | null = null
  private ring = new Float32Array(MODEL_WINDOW)
  private settings: DetectorSettings = { ...DEFAULT_DETECTOR_SETTINGS }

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
      stream: null,
      source: null,
      node: null,
    }
    this.capture = capture
    this.failedPasses = 0
    try {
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

      const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }))
      try {
        await audio.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      this.assertCurrent(id)

      const ratio = audio.sampleRate / MODEL_SAMPLE_RATE
      let acc = 0
      let cnt = 0
      let phase = 0
      const source = audio.createMediaStreamSource(stream)
      const node = new AudioWorkletNode(audio, 'cap')
      capture.source = source
      capture.node = node
      source.connect(node)
      node.port.onmessage = (e: MessageEvent) => {
        if (this.runId !== id) return
        this.chunkCount++
        const c = e.data as Float32Array
        const produced: number[] = []
        for (let i = 0; i < c.length; i++) {
          acc += c[i] ?? 0
          cnt++
          phase += 1
          if (phase >= ratio) {
            phase -= ratio
            produced.push(acc / cnt)
            acc = 0
            cnt = 0
          }
        }
        // shift once per chunk rather than once per output sample
        const n = produced.length
        if (n > 0) {
          this.ring.copyWithin(0, n)
          this.ring.set(produced, MODEL_WINDOW - n)
        }
      }

      this.inputLabel = track.label || 'Default microphone'
      this.inputSettings = describeInput(track)
      this.baseLatencyMs = toMs(audio.baseLatency)
      this.outputLatencyMs = toMs(audio.outputLatency)
      this.watchInterruptions(capture, track)
      notify(this.startedCbs, this.inputLabel)
    } catch (err) {
      if (this.runId === id) this.stop()
      throw err
    }
    void this.pass(id)
  }

  private assertCurrent(id: number): void {
    if (this.runId !== id) throw cancelled()
  }

  private watchInterruptions(capture: Capture, track: MediaStreamTrack): void {
    track.addEventListener('ended', () => this.interrupt(capture.id, MIC_GONE))
    track.addEventListener('mute', () => this.interrupt(capture.id, MIC_MUTED))
    capture.ctx.addEventListener('statechange', () => {
      if (capture.ctx.state !== 'running') this.interrupt(capture.id, AUDIO_STOPPED)
    })
  }

  /** Stops the run, then reports why. Only the first cause counts, because stop() ends the run. */
  private interrupt(id: number, reason: string): void {
    if (this.runId !== id) return
    this.stop()
    notify(this.interruptedCbs, reason)
  }

  private async pass(id: number): Promise<void> {
    if (this.runId !== id) return

    let sum = 0
    for (let i = MODEL_WINDOW - 4096; i < MODEL_WINDOW; i++) {
      const v = this.ring[i] ?? 0
      sum += v * v
    }
    const level = Math.sqrt(sum / 4096)
    this.inputLevel = level

    if (level < this.settings.gate) {
      this.sendNotes(new Set())
      setTimeout(() => void this.pass(id), 20)
      return
    }

    const t0 = performance.now()
    let output: ModelOutput
    try {
      output = await this.model.run(this.ring.slice())
    } catch (err) {
      if (this.runId !== id) return
      console.error(err)
      this.failedPasses++
      if (this.failedPasses >= MAX_FAILED_PASSES) {
        this.interrupt(id, DETECTION_STOPPED)
        return
      }
      setTimeout(() => void this.pass(id), RETRY_MS)
      return
    }
    if (this.runId !== id) return

    const ms = performance.now() - t0
    this.inferMs = this.inferMs ? this.inferMs * 0.8 + ms * 0.2 : ms
    this.failedPasses = 0
    this.lightKeys(output.frames)
    setTimeout(() => void this.pass(id), 0)
  }

  private lightKeys(frames: Float32Array): void {
    const [back = 0, count = 0] = READBACK[this.settings.speed] ?? []
    const end = MODEL_FRAMES - back
    const start = Math.max(0, end - count)
    const lit = new Set<number>()
    for (let t = start; t < end; t++) {
      for (let p = 0; p < MODEL_PITCHES; p++) {
        const prob = frames[t * MODEL_PITCHES + p] ?? 0
        if (prob > this.maxProb) this.maxProb = prob
        if (prob > this.settings.frameThreshold) lit.add(p + MODEL_LOW_MIDI)
      }
    }
    this.sendNotes(lit)
  }

  private sendNotes(sounding: Set<number>): void {
    notify(this.notesCbs, sounding)
  }

  stop(): void {
    this.runId++
    const capture = this.capture
    this.capture = null
    if (!capture) return
    if (capture.node) {
      capture.node.port.onmessage = null
      capture.node.disconnect()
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

  // Expected-note hints are not used yet, so this detector ignores them.
  setExpected(): void {}

  setSettings(settings: Partial<DetectorSettings>): void {
    this.settings = { ...this.settings, ...settings }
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
      peakProb: this.maxProb,
      inferenceMs: this.inferMs,
      tensorCount: tf.memory().numTensors,
      baseLatencyMs: this.baseLatencyMs,
      outputLatencyMs: this.outputLatencyMs,
      inputLabel: this.inputLabel,
      inputSettings: this.inputSettings,
    }
  }
}
