import { BasicPitch } from '@spotify/basic-pitch'
import {
  DEFAULT_DETECTOR_SETTINGS,
  EMPTY_DIAGNOSTICS,
  type Diagnostics,
  type DetectorSettings,
  type NoteDetector,
  type Unsubscribe,
} from './detector'
import type { DetectionProgress, NoteOnEvent } from './events'

const MODEL_URL = '/model/model.json'
const SAMPLE_RATE = 22050
const WINDOW = 43844
const READBACK: Record<string, [number, number]> = {
  fast: [1, 3],
  balanced: [2, 5],
  accurate: [3, 6],
}

const WORKLET_SRC = `
class Cap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice()); return true; }
}
registerProcessor("cap", Cap);
`

/** Adds cb to the set and returns the function that removes only that callback. */
export function addListener<T>(set: Set<T>, cb: T): Unsubscribe {
  set.add(cb)
  return () => {
    set.delete(cb)
  }
}

export class BasicPitchDetector implements NoteDetector {
  private readonly notesCbs = new Set<(sounding: Set<number>) => void>()
  private readonly eventCbs = new Set<(event: NoteOnEvent) => void>()
  private readonly progressCbs = new Set<(progress: DetectionProgress) => void>()
  private readonly levelCbs = new Set<(rms: number, peak: number, time: number) => void>()
  private readonly startedCbs = new Set<(inputLabel: string) => void>()
  private readonly interruptedCbs = new Set<(reason: string) => void>()
  private ctx: AudioContext | null = null
  private ownsCtx = false
  private stream: MediaStream | null = null
  private bp: BasicPitch | null = null
  private running = false
  private chunkCount = 0
  private maxProb = 0
  private inferMs = 0
  private inputLevel = 0
  private ring = new Float32Array(WINDOW)
  private settings: DetectorSettings = { ...DEFAULT_DETECTOR_SETTINGS }

  preload(): Promise<void> {
    return Promise.resolve()
  }

  async start(ctx?: AudioContext): Promise<void> {
    try {
      await this.openStream(ctx)
    } catch (err) {
      // Release a partially opened capture so a denied prompt or failed model
      // load does not leak an AudioContext or a live mic track.
      this.stop()
      throw err
    }
  }

  private async openStream(ctx?: AudioContext): Promise<void> {
    this.ownsCtx = ctx === undefined
    this.ctx = ctx ?? new AudioContext({ latencyHint: 'interactive' })
    await this.ctx.resume()

    this.bp = new BasicPitch(MODEL_URL)
    await this.bp.evaluateModel(new Float32Array(WINDOW), () => {}, () => {})

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    })

    const ratio = this.ctx.sampleRate / SAMPLE_RATE
    let acc = 0
    let cnt = 0
    let phase = 0

    const blob = new Blob([WORKLET_SRC], { type: 'application/javascript' })
    if (this.ctx) {
      await this.ctx.audioWorklet.addModule(URL.createObjectURL(blob))
      const node = new AudioWorkletNode(this.ctx, 'cap')
      if (this.stream) {
        const source = this.ctx.createMediaStreamSource(this.stream)
        source.connect(node)
      }
      node.port.onmessage = (e: MessageEvent) => {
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
          this.ring.set(produced, WINDOW - n)
        }
      }
    }

    this.running = true
    this.loop()
  }

  private async loop(): Promise<void> {
    if (!this.running || !this.bp) return

    let sum = 0
    for (let i = WINDOW - 4096; i < WINDOW; i++) {
      const v = this.ring[i] ?? 0
      sum += v * v
    }
    const level = Math.sqrt(sum / 4096)
    this.inputLevel = level

    if (level < this.settings.gate) {
      this.sendNotes(new Set())
      setTimeout(() => this.loop(), 20)
      return
    }

    const t0 = performance.now()
    const captured: { frames: number[][] | null } = { frames: null }
    try {
      await this.bp.evaluateModel(
        this.ring.slice(),
        (f: number[][]) => {
          captured.frames = f
        },
        () => {}
      )
    } catch (e) {
      console.error(e)
    }
    const frames = captured.frames
    const ms = performance.now() - t0
    this.inferMs = this.inferMs ? this.inferMs * 0.8 + ms * 0.2 : ms

    if (frames && frames.length) {
      const [back = 0, count = 0] = READBACK[this.settings.speed] ?? []
      const end = frames.length - back
      const start = Math.max(0, end - count)
      const act = new Set<number>()
      for (let t = start; t < end; t++) {
        const frameArr = frames[t]
        if (!frameArr) continue
        for (let i = 0; i < frameArr.length; i++) {
          const p = frameArr[i] ?? 0
          if (p > this.maxProb) this.maxProb = p
          if (p > this.settings.frameThreshold) {
            act.add(i + 21)
          }
        }
      }
      this.sendNotes(act)
    }

    setTimeout(() => this.loop(), 0)
  }

  /** Each listener runs even if an earlier one throws. */
  private sendNotes(sounding: Set<number>): void {
    for (const cb of this.notesCbs) {
      try {
        cb(sounding)
      } catch (err) {
        console.error(err)
      }
    }
  }

  stop(): void {
    this.running = false
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop())
    }
    if (this.ctx && this.ownsCtx) {
      this.ctx.close()
    }
  }

  dispose(): void {
    this.stop()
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
    return {
      ...EMPTY_DIAGNOSTICS,
      ctxState: this.ctx?.state || 'closed',
      ctxSampleRate: this.ctx?.sampleRate || 0,
      chunkCount: this.chunkCount,
      inputLevel: this.inputLevel,
      gate: this.settings.gate,
      peakProb: this.maxProb,
      inferenceMs: this.inferMs,
    }
  }
}
