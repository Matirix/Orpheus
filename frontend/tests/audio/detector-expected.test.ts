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
import type { NoteOnEvent } from '../../src/audio/events'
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
const EXPECTED_URL_PART = 'expected.worklet'

class FakeTarget {
  private readonly listeners = new Map<string, (() => void)[]>()

  addEventListener(type: string, fn: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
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
  readonly audioWorklet = {
    addModule: vi.fn(async (url: unknown): Promise<void> => {
      void url
    }),
  }
  readonly createMediaStreamSource = vi.fn(() => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
  }))
}

interface Port {
  onmessage: ((e: MessageEvent) => void) | null
  postMessage: ReturnType<typeof vi.fn>
}

class FakeWorkletNode {
  static instances: FakeWorkletNode[] = []
  readonly name: string
  readonly port: Port = { onmessage: null, postMessage: vi.fn() }
  readonly disconnect = vi.fn()

  constructor(_ctx: unknown, name: string) {
    this.name = name
    FakeWorkletNode.instances.push(this)
  }
}

let track: FakeTrack
let context: FakeContext
let nextFrame: number
let detectors: BasicPitchDetector[]

/** A model that reports one C4 onset at the frame holding the marker sample (value 1). */
function markerModel() {
  return {
    load: vi.fn(async () => {}),
    run: vi.fn(async (samples: Float32Array): Promise<ModelOutput> => {
      const onsets = new Float32Array(MODEL_FRAMES * MODEL_PITCHES)
      const at = samples.indexOf(1)
      if (at >= 0)
        onsets[Math.ceil(at / HOP) * MODEL_PITCHES + (MIDI - 21)] = 0.9
      return { frames: new Float32Array(MODEL_FRAMES * MODEL_PITCHES), onsets }
    }),
    dispose: vi.fn(),
  }
}

function markedBatch(): Float32Array {
  const samples = new Float32Array(512)
  samples[100] = 1
  return samples
}

function captureNode(): FakeWorkletNode | undefined {
  return FakeWorkletNode.instances
    .filter((n) => n.name === 'orpheus-capture')
    .at(-1)
}

function expectedNode(): FakeWorkletNode | undefined {
  return FakeWorkletNode.instances.find((n) => n.name === 'orpheus-expected')
}

function feedBatch(samples: Float32Array): void {
  captureNode()?.port.onmessage?.({
    data: { frame: nextFrame, samples },
  } as MessageEvent)
  nextFrame += samples.length
}

/** Sends a hit as the expected-note worklet would. */
function hit(midi: number, seconds: number, confidence = 0.8): void {
  expectedNode()?.port.onmessage?.({
    data: { type: 'hit', midi, frame: Math.round(seconds * RATE), confidence },
  } as MessageEvent)
}

function makeDetector(model: object): BasicPitchDetector {
  const detector = new BasicPitchDetector(model as unknown as PitchModel)
  detectors.push(detector)
  return detector
}

/** Starts the detector and lets its background worklet load finish. */
async function startDetector(
  detector: BasicPitchDetector,
  first?: Float32Array
): Promise<void> {
  const off = detector.onStarted(() => {
    if (first) feedBatch(first)
    off()
  })
  await detector.start(context as unknown as AudioContext)
  await vi.advanceTimersByTimeAsync(0)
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

describe('expected-note detection in the detector', () => {
  it('keeps the expected-note worklet up to date', async () => {
    const detector = makeDetector(markerModel())
    detector.setExpected([MIDI])
    await startDetector(detector)

    const node = expectedNode()
    expect(context.audioWorklet.addModule).toHaveBeenCalledWith(
      expect.stringContaining(EXPECTED_URL_PART)
    )
    expect(node?.port.postMessage.mock.calls).toEqual([
      [{ type: 'gate', rms: 0.003 }],
      [{ type: 'expected', midis: [MIDI] }],
    ])

    detector.setExpected([MIDI, 64])
    expect(node?.port.postMessage).toHaveBeenLastCalledWith({
      type: 'expected',
      midis: [MIDI, 64],
    })

    detector.setSettings({ gate: 0.01 })
    expect(node?.port.postMessage).toHaveBeenLastCalledWith({
      type: 'gate',
      rms: 0.01,
    })
    const count = node?.port.postMessage.mock.calls.length
    detector.setSettings({ onsetThreshold: 0.6 })
    expect(node?.port.postMessage.mock.calls.length).toBe(count)

    // Both worklets must hear the same microphone.
    const source = context.createMediaStreamSource.mock.results[0]?.value
    expect(source?.connect).toHaveBeenCalledWith(captureNode())
    expect(source?.connect).toHaveBeenCalledWith(node)
  })

  it('keeps provisional events separate', async () => {
    const detector = makeDetector(markerModel())
    const events: NoteOnEvent[] = []
    const progress = vi.fn()
    const notes = vi.fn()
    detector.onEvent((e) => events.push(e))
    detector.onProgress(progress)
    detector.onNotes(notes)
    detector.setExpected([MIDI])
    await startDetector(detector)
    const progressBefore = progress.mock.calls.length
    const notesBefore = notes.mock.calls.length

    hit(MIDI, 0.2, 0.8)

    expect(events).toEqual([
      {
        midi: MIDI,
        time: 0.2,
        confidence: 0.8,
        source: 'expected',
        provisional: true,
      },
    ])
    expect(progress.mock.calls.length).toBe(progressBefore)
    expect(notes.mock.calls.length).toBe(notesBefore)

    // 0.1 s after the first hit: a provisional hit must not count as a confirmed onset.
    hit(MIDI, 0.3, 0.7)
    expect(events.slice(1)).toEqual([
      {
        midi: MIDI,
        time: 0.3,
        confidence: 0.7,
        source: 'expected',
        provisional: true,
      },
    ])
    expect(progress.mock.calls.length).toBe(progressBefore)
    expect(notes.mock.calls.length).toBe(notesBefore)
  })

  it('drops stale and duplicate hits', async () => {
    const model = markerModel()
    const detector = makeDetector(model)
    const events: NoteOnEvent[] = []
    const progress: { finalizedUntil: number }[] = []
    detector.onProgress((p) => progress.push(p))
    detector.onEvent((e) => {
      if (e.provisional || e.midi !== MIDI) return
      // Basic Pitch confirmed C4 at e.time. Hits within 0.15 s of it are duplicates.
      hit(MIDI, e.time + 0.1)
      hit(MIDI, e.time + 0.2)
    })
    detector.onEvent((e) => events.push(e))
    detector.setExpected([MIDI])
    await startDetector(detector, markedBatch())
    for (let i = 0; i < 200; i++) {
      feedBatch(new Float32Array(512))
      await vi.advanceTimersByTimeAsync(23)
    }

    // Duplicate: the 0.1 s hit is dropped, the 0.2 s hit is kept.
    const provisional = events.filter((e) => e.provisional)
    expect(provisional).toHaveLength(1)
    const confirmed = events.find((e) => !e.provisional)
    expect(provisional[0]?.time).toBeCloseTo((confirmed?.time ?? 0) + 0.2, 6)

    // Stale: before the finalised point, so Basic Pitch has already decided it.
    const finalized = progress.at(-1)?.finalizedUntil ?? 0
    expect(finalized).toBeGreaterThan(0.5)
    const before = events.length
    hit(MIDI, finalized - 0.2)
    expect(events.length).toBe(before)

    // Unexpected: a pitch that is not in the expected list.
    hit(MIDI + 2, finalized + 0.5)
    expect(events.length).toBe(before)

    // Fresh and expected: kept.
    hit(MIDI, finalized + 0.5)
    expect(events.length).toBe(before + 1)
  })

  it('continues without provisional feedback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    context.audioWorklet.addModule.mockImplementation(async (url: unknown) => {
      if (String(url).includes(EXPECTED_URL_PART))
        throw new Error('worklet failed')
    })
    const detector = makeDetector(markerModel())
    const events: NoteOnEvent[] = []
    detector.onEvent((e) => events.push(e))
    detector.setExpected([MIDI])

    await startDetector(detector, markedBatch())
    for (let i = 0; i < 200; i++) {
      feedBatch(new Float32Array(512))
      await vi.advanceTimersByTimeAsync(23)
    }
    detector.stop()
    await startDetector(detector, markedBatch())

    expect(events.filter((e) => e.source === 'mic').length).toBeGreaterThan(0)
    expect(events.some((e) => e.provisional)).toBe(false)
    expect(expectedNode()).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it.each([
    [22050, true],
    [44100, true],
    [48000, true],
    [88200, false],
    [96000, false],
  ])(
    'provisional feedback at %i Hz: expected worklet loaded is %s',
    async (rate, loads) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      FakeWorkletNode.instances = []
      context = new FakeContext()
      context.sampleRate = rate
      const detector = makeDetector(markerModel())
      detector.setExpected([MIDI])
      await startDetector(detector)

      const loadedExpected = context.audioWorklet.addModule.mock.calls.some(
        ([url]) => String(url).includes(EXPECTED_URL_PART)
      )
      expect(captureNode()).toBeDefined()
      if (loads) {
        expect(expectedNode()).toBeDefined()
      } else {
        expect(expectedNode()).toBeUndefined()
        expect(loadedExpected).toBe(false)
        expect(warn).not.toHaveBeenCalled()
      }
    }
  )

  it('cleans up expected-note detection', async () => {
    const detector = makeDetector(markerModel())
    const events = vi.fn()
    detector.onEvent(events)
    detector.setExpected([MIDI])
    await startDetector(detector)

    const node = expectedNode()
    const handler = node?.port.onmessage
    const capture = captureNode()
    detector.stop()

    expect(node?.port.postMessage).toHaveBeenLastCalledWith({
      type: 'expected',
      midis: [],
    })
    expect(node?.port.onmessage).toBeNull()
    expect(node?.disconnect).toHaveBeenCalled()
    expect(capture?.disconnect).toHaveBeenCalled()
    expect(capture?.port.onmessage).toBeNull()

    // A message that was already queued when stop() ran must not reach listeners.
    handler?.({
      data: { type: 'hit', midi: MIDI, frame: 4410, confidence: 0.8 },
    } as MessageEvent)
    expect(events).not.toHaveBeenCalled()
  })

  it('does not create the worklet if Stop comes first', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let release!: () => void
    const loading = new Promise<void>((resolve) => {
      release = resolve
    })
    context.audioWorklet.addModule.mockImplementation(async (url: unknown) => {
      if (String(url).includes(EXPECTED_URL_PART)) await loading
    })
    const detector = makeDetector(markerModel())
    detector.setExpected([MIDI])
    await startDetector(detector)
    expect(context.audioWorklet.addModule).toHaveBeenCalledWith(
      expect.stringContaining(EXPECTED_URL_PART)
    )

    detector.stop()
    release()
    await vi.advanceTimersByTimeAsync(0)

    expect(expectedNode()).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})
