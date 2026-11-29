import * as tf from '@tensorflow/tfjs'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { BasicPitchDetector } from '../../src/audio/basic-pitch-detector'
import { DEFAULT_DETECTOR_SETTINGS } from '../../src/audio/detector'
import type { DetectionProgress, NoteOnEvent } from '../../src/audio/events'
import {
  MODEL_FRAMES,
  MODEL_PITCHES,
  type ModelOutput,
  type PitchModel,
} from '../../src/audio/pitch-model'

beforeAll(async () => {
  await tf.setBackend('cpu')
  await tf.ready()
})

const RATE = 22050
const HOP = 256
const MIDI = 60

class FakeTarget {
  private readonly listeners = new Map<string, (() => void)[]>()

  addEventListener(type: string, fn: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }

  emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn()
  }
}

class FakeTrack extends FakeTarget {
  label = 'Test microphone'
  readonly stop = vi.fn()
}

class FakeContext extends FakeTarget {
  state = 'running'
  sampleRate = RATE
  currentTime = 0
  readonly resume = vi.fn(async () => {})
  readonly close = vi.fn(async () => {})
  readonly audioWorklet = { addModule: vi.fn(async (): Promise<void> => {}) }
  readonly createMediaStreamSource = vi.fn(() => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
  }))
}

class FakeWorkletNode {
  static instances: FakeWorkletNode[] = []
  readonly port: { onmessage: ((e: MessageEvent) => void) | null } = {
    onmessage: null,
  }
  readonly disconnect = vi.fn()

  constructor() {
    FakeWorkletNode.instances.push(this)
  }
}

let track: FakeTrack
let context: FakeContext
let nextFrame: number
let detectors: BasicPitchDetector[]

/** A model that reports one note at the frame holding the marker sample (value 1). */
function markerModel(
  gate?: Promise<void>,
  round: (x: number) => number = Math.ceil
) {
  return {
    load: vi.fn(async () => {}),
    run: vi.fn(async (samples: Float32Array): Promise<ModelOutput> => {
      if (gate) await gate
      const onsets = new Float32Array(MODEL_FRAMES * MODEL_PITCHES)
      const at = samples.indexOf(1)
      // ceil (the default): the frame starts at or after the marker, so it is not padding.
      if (at >= 0) onsets[round(at / HOP) * MODEL_PITCHES + (MIDI - 21)] = 0.9
      return { frames: new Float32Array(MODEL_FRAMES * MODEL_PITCHES), onsets }
    }),
    dispose: vi.fn(),
  }
}

/** A quiet batch with one marker sample, so the batch is loud but short. */
function markedBatch(): Float32Array {
  const samples = new Float32Array(512)
  samples[100] = 1
  return samples
}

function feedBatch(samples: Float32Array): void {
  const node = FakeWorkletNode.instances.at(-1)
  node?.port.onmessage?.({
    data: { frame: nextFrame, samples },
  } as MessageEvent)
  nextFrame += samples.length
}

function startWith(
  detector: BasicPitchDetector,
  first?: Float32Array
): Promise<void> {
  const off = detector.onStarted(() => {
    if (first) feedBatch(first)
    off()
  })
  return detector.start(context as unknown as AudioContext)
}

function makeDetector(model: object): BasicPitchDetector {
  const detector = new BasicPitchDetector(model as unknown as PitchModel)
  detectors.push(detector)
  return detector
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeWorkletNode.instances = []
  detectors = []
  nextFrame = 0
  track = new FakeTrack()
  context = new FakeContext()
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: vi.fn(async () => stream) },
  })
  Object.assign(URL, {
    createObjectURL: vi.fn(() => 'blob:test'),
    revokeObjectURL: vi.fn(),
  })
})

afterEach(() => {
  for (const detector of detectors) detector.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('detector events', () => {
  it('scans a short note after the room becomes silent', async () => {
    const detector = makeDetector(markerModel())
    const events: NoteOnEvent[] = []
    detector.onEvent((e) => events.push(e))

    await startWith(detector, markedBatch())
    for (let i = 0; i < 200; i++) {
      feedBatch(new Float32Array(512))
      await vi.advanceTimersByTimeAsync(23)
    }

    expect(events.map((e) => e.midi)).toEqual([MIDI])
    // The note is on the frame that starts at or after the marker, within one frame.
    expect(events[0]!.time).toBeGreaterThanOrEqual(100 / RATE - 1e-9)
    expect(events[0]!.time).toBeLessThanOrEqual(100 / RATE + HOP / RATE)
  })

  it('keeps the first note after silence', async () => {
    // Floor puts the peak before the strike, as the real model can.
    const detector = makeDetector(markerModel(undefined, Math.floor))
    const events: NoteOnEvent[] = []
    detector.onEvent((e) => events.push(e))
    const off = detector.onStarted(() => {
      for (let i = 0; i < 20; i++) feedBatch(new Float32Array(512))
      off()
    })

    await detector.start(context as unknown as AudioContext)
    const strike = new Float32Array(512)
    strike[0] = 1
    feedBatch(strike)
    for (let i = 0; i < 40; i++) {
      feedBatch(new Float32Array(512))
      await vi.advanceTimersByTimeAsync(23)
    }

    expect(events.map((e) => e.midi)).toEqual([MIDI])
  })

  it('sends events before progress', async () => {
    const detector = makeDetector(markerModel())
    const log: (NoteOnEvent | DetectionProgress)[] = []
    detector.onEvent((e) => log.push(e))
    detector.onProgress((p) => log.push(p))

    await startWith(detector, markedBatch())
    for (let i = 0; i < 200; i++) {
      feedBatch(new Float32Array(512))
      await vi.advanceTimersByTimeAsync(23)
    }

    const event = log.find((entry): entry is NoteOnEvent => 'midi' in entry)
    expect(event).toBeDefined()
    const index = log.indexOf(event!)
    // No earlier progress message may already finalise this event's time.
    for (const entry of log.slice(0, index)) {
      if (!('midi' in entry))
        expect(entry.finalizedUntil).toBeLessThan(event!.time)
    }
    expect(
      log.some(
        (entry) => !('midi' in entry) && entry.finalizedUntil >= event!.time
      )
    ).toBe(true)
  })

  it('drops a pass after stop', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const detector = makeDetector(markerModel(gate))
    const events = vi.fn()
    const progress = vi.fn()
    detector.onEvent(events)
    detector.onProgress(progress)

    await startWith(detector, markedBatch())
    detector.stop()
    release()
    await vi.advanceTimersByTimeAsync(1000)

    expect(events).not.toHaveBeenCalled()
    expect(progress).not.toHaveBeenCalled()
  })

  it('handles a capture restart during inference', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // Only the first pass lights a key, so a stale result would show up in onNotes.
    let calls = 0
    const model = {
      load: vi.fn(async () => {}),
      run: vi.fn(async (): Promise<ModelOutput> => {
        const first = calls++ === 0
        await gate
        const frames = new Float32Array(MODEL_FRAMES * MODEL_PITCHES)
        if (first) frames[(MODEL_FRAMES - 3) * MODEL_PITCHES + (72 - 21)] = 0.9
        return {
          frames,
          onsets: new Float32Array(MODEL_FRAMES * MODEL_PITCHES),
        }
      }),
      dispose: vi.fn(),
    }
    const detector = makeDetector(model)
    const progress: DetectionProgress[] = []
    const events = vi.fn()
    const notes = vi.fn()
    detector.onProgress((p) => progress.push(p))
    detector.onEvent(events)
    detector.onNotes(notes)

    await startWith(detector, markedBatch())
    // Three seconds later is a gap of more than two seconds, so capture restarts.
    nextFrame += 3 * RATE
    const restartAt = nextFrame / RATE
    feedBatch(new Float32Array(512))
    release()
    // Let the stale pass finish, but not the passes after it.
    await vi.advanceTimersByTimeAsync(0)

    expect(events).not.toHaveBeenCalled()
    expect(notes.mock.calls.some((c) => (c[0] as Set<number>).has(72))).toBe(
      false
    )
    // The restart reports the lost audio first. The stale pass must not move progress back.
    expect(progress[0]?.gap).not.toBeNull()
    expect(progress.every((p) => p.finalizedUntil >= restartAt - 1e-9)).toBe(
      true
    )
  })

  it('reports silence without running the model', async () => {
    const model = markerModel()
    const detector = makeDetector(model)
    const notes = vi.fn()
    const progress: DetectionProgress[] = []
    detector.onNotes(notes)
    detector.onProgress((p) => progress.push(p))

    await startWith(detector, new Float32Array(512))
    for (let i = 0; i < 20; i++) feedBatch(new Float32Array(512))
    await vi.advanceTimersByTimeAsync(1000)

    expect(model.run).not.toHaveBeenCalled()
    expect(notes).toHaveBeenCalledTimes(1)
    expect(notes.mock.calls[0]?.[0].size).toBe(0)
    expect(progress.length).toBeGreaterThan(1)
    expect(progress.at(-1)!.finalizedUntil).toBeGreaterThan(
      progress[0]!.finalizedUntil
    )
  })

  it('validates settings atomically', () => {
    const detector = makeDetector(markerModel())

    expect(() => detector.setSettings({ onsetThreshold: 2 })).toThrow(
      RangeError
    )
    expect(() =>
      detector.setSettings({ frameThreshold: 0.4, gate: 0.2 })
    ).toThrow(RangeError)
    expect(() => detector.setSettings({ speed: 'slow' as 'fast' })).toThrow(
      RangeError
    )
    expect(detector.getSettings()).toEqual(DEFAULT_DETECTOR_SETTINGS)

    detector.setSettings({ frameThreshold: 0.4, speed: 'fast' })
    expect(detector.getSettings()).toMatchObject({
      frameThreshold: 0.4,
      speed: 'fast',
    })
  })
})
