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
import {
  MODEL_FRAMES,
  MODEL_PITCHES,
  MODEL_WINDOW,
  PitchModel,
  type ModelOutput,
} from '../../src/audio/pitch-model'

beforeAll(async () => {
  await tf.setBackend('cpu')
  await tf.ready()
})

type Listener = () => void

/** Just enough of EventTarget for the context and the microphone track. */
class FakeTarget {
  private readonly listeners = new Map<string, Listener[]>()

  addEventListener(
    type: string,
    fn: Listener,
    options?: { signal?: AbortSignal }
  ): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
    options?.signal?.addEventListener('abort', () => {
      this.listeners.set(
        type,
        (this.listeners.get(type) ?? []).filter((l) => l !== fn)
      )
    })
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0
  }

  emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn()
  }
}

class FakeTrack extends FakeTarget {
  label = 'Test microphone'
  readyState: 'live' | 'ended' = 'live'
  settings: Record<string, unknown> | undefined = { echoCancellation: false }
  getSettings: (() => Record<string, unknown>) | undefined = () =>
    this.settings ?? {}
  readonly stop = vi.fn()
}

class FakeContext extends FakeTarget {
  state = 'running'
  sampleRate = 22050
  currentTime = 0
  baseLatency: number | undefined = 0.01
  outputLatency: number | undefined = 0.02
  readonly resume = vi.fn(async () => {
    this.state = 'running'
  })
  close = vi.fn(async () => {
    this.state = 'closed'
    this.emit('statechange')
  })
  readonly audioWorklet = { addModule: vi.fn(async (): Promise<void> => {}) }
  readonly createMediaStreamSource = vi.fn(() => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
  }))
}

class FakeWorkletNode {
  static instances: FakeWorkletNode[] = []
  readonly name: string
  readonly port: {
    onmessage: ((e: MessageEvent) => void) | null
    postMessage: ReturnType<typeof vi.fn>
  } = { onmessage: null, postMessage: vi.fn() }
  readonly disconnect = vi.fn()

  constructor(_ctx: unknown, name: string) {
    this.name = name
    FakeWorkletNode.instances.push(this)
  }
}

interface FakeStream {
  getTracks(): FakeTrack[]
  getAudioTracks(): FakeTrack[]
}

const FRAME_COUNT = MODEL_FRAMES * MODEL_PITCHES
/** The capture rate the fake context reports. */
const FEED_RATE = 22050

function silentOutput(): ModelOutput {
  return {
    frames: new Float32Array(FRAME_COUNT),
    onsets: new Float32Array(FRAME_COUNT),
  }
}

/** One lit key in frame 169, which the balanced speed reads. */
function litOutput(midi: number): ModelOutput {
  const out = silentOutput()
  out.frames[(MODEL_FRAMES - 3) * MODEL_PITCHES + (midi - 21)] = 1
  return out
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** Lets pending promise callbacks run. Fake timers are left alone. */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

function fakeModel() {
  return {
    load: vi.fn(async () => {}),
    run: vi.fn(async (): Promise<ModelOutput> => silentOutput()),
    dispose: vi.fn(),
  }
}

function asModel(model: ReturnType<typeof fakeModel>): PitchModel {
  return model as unknown as PitchModel
}

let track: FakeTrack
let stream: FakeStream
let getUserMedia: ReturnType<typeof vi.fn>
let context: FakeContext
let nextContext: FakeContext
let detectors: BasicPitchDetector[]

function makeDetector(
  model: PitchModel = asModel(fakeModel())
): BasicPitchDetector {
  const detector = new BasicPitchDetector(model)
  detectors.push(detector)
  return detector
}

/** Next context frame for fake capture batches. */
let nextFrame = 0

/**
 * Feeds ten loud 512-sample batches, as the worklet would. Call it after the node exists,
 * before the first pass reads the audio.
 */
function feedLoud(value = 0.5, batches = 10): void {
  const node = FakeWorkletNode.instances
    .filter((n) => n.name === 'orpheus-capture')
    .at(-1)
  for (let i = 0; i < batches; i++) {
    const data = {
      frame: nextFrame,
      samples: new Float32Array(512).fill(value),
    }
    nextFrame += 512
    node?.port.onmessage?.({ data } as MessageEvent)
  }
}

/** Starts with a fake context and loud audio. Returns the promise from start(). */
function startDetector(
  detector: BasicPitchDetector,
  audio?: FakeContext
): Promise<void> {
  const off = detector.onStarted(() => {
    feedLoud()
    off()
  })
  return audio
    ? detector.start(audio as unknown as AudioContext)
    : detector.start()
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeWorkletNode.instances = []
  detectors = []
  track = new FakeTrack()
  stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  getUserMedia = vi.fn(async () => stream)
  context = new FakeContext()
  nextContext = context
  nextFrame = 0
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal(
    'AudioContext',
    class {
      constructor() {
        return nextContext
      }
    }
  )
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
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

describe('detector lifecycle', () => {
  it('sends nothing after stop during a pass', async () => {
    const model = fakeModel()
    const pending = deferred<ModelOutput>()
    model.run.mockReturnValueOnce(pending.promise)
    const detector = makeDetector(asModel(model))
    const notes = vi.fn()
    detector.onNotes(notes)

    await startDetector(detector, context)
    expect(model.run).toHaveBeenCalledTimes(1)
    detector.stop()
    pending.resolve(litOutput(60))
    await vi.advanceTimersByTimeAsync(1000)

    expect(notes).not.toHaveBeenCalled()
    expect(model.run).toHaveBeenCalledTimes(1)
  })

  it('stops a track returned after start was cancelled', async () => {
    const detector = makeDetector()
    const granted = deferred<FakeStream>()
    getUserMedia.mockReturnValueOnce(granted.promise)

    const starting = startDetector(detector, context).catch(
      (err: unknown) => err
    )
    await flush()
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    detector.stop()
    granted.resolve(stream)

    const err = await starting
    expect(err).toMatchObject({ name: 'AbortError' })
    expect(track.stop).toHaveBeenCalledTimes(1)
    expect(context.close).not.toHaveBeenCalled()
  })

  it('keeps the model between runs', async () => {
    const graph = {
      execute: vi.fn((): tf.Tensor[] => [
        tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
        tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
      ]),
      dispose: vi.fn(),
    }
    const loader = vi.fn(async () => graph)
    const detector = makeDetector(new PitchModel(loader))

    await detector.preload()
    await startDetector(detector, context)
    detector.stop()
    await startDetector(detector, context)
    detector.stop()

    expect(loader).toHaveBeenCalledTimes(1)
    expect(graph.dispose).not.toHaveBeenCalled()
    detector.dispose()
    expect(graph.dispose).toHaveBeenCalledTimes(1)
  })

  it('closes only its own audio context', async () => {
    const detector = makeDetector()
    await startDetector(detector, context)
    detector.stop()
    expect(context.close).not.toHaveBeenCalled()

    const own = new FakeContext()
    nextContext = own
    await startDetector(detector)
    detector.stop()
    detector.stop()
    detector.dispose()

    expect(own.close).toHaveBeenCalledTimes(1)
    expect(context.close).not.toHaveBeenCalled()
  })

  it('closes its own context once even when close fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const own = new FakeContext()
    own.close = vi.fn(() => Promise.reject(new Error('busy')))
    nextContext = own
    const detector = makeDetector()

    await startDetector(detector)
    detector.stop()
    detector.dispose()
    await flush()

    expect(own.close).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('reports one real interruption', async () => {
    const detector = makeDetector()
    const interrupted = vi.fn()
    detector.onInterrupted(interrupted)
    await startDetector(detector, context)

    track.emit('ended')
    track.emit('mute')

    expect(interrupted).toHaveBeenCalledTimes(1)
    expect(interrupted).toHaveBeenCalledWith(
      'The microphone was disconnected. Press Play to start again.'
    )
    expect(track.stop).toHaveBeenCalled()
  })

  it('reports a suspended context as an interruption', async () => {
    const detector = makeDetector()
    const interrupted = vi.fn()
    detector.onInterrupted(interrupted)
    await startDetector(detector, context)

    context.state = 'suspended'
    context.emit('statechange')

    expect(interrupted).toHaveBeenCalledWith(
      'Audio was interrupted. Press Play to start again.'
    )
  })

  it('reports nothing for a user stop', async () => {
    const detector = makeDetector()
    const interrupted = vi.fn()
    detector.onInterrupted(interrupted)
    await startDetector(detector, context)

    detector.stop()
    track.emit('ended')
    context.emit('statechange')

    expect(interrupted).not.toHaveBeenCalled()
  })

  it('stops after three failed passes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const model = fakeModel()
    model.run.mockRejectedValue(new Error('boom'))
    const detector = makeDetector(asModel(model))
    const interrupted = vi.fn()
    detector.onInterrupted(interrupted)

    await startDetector(detector, context)
    await vi.advanceTimersByTimeAsync(250)
    expect(interrupted).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(250)

    expect(interrupted).toHaveBeenCalledTimes(1)
    expect(interrupted).toHaveBeenCalledWith(
      'Note detection stopped working. Press Play to try again.'
    )
    expect(model.run).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1000)
    expect(model.run).toHaveBeenCalledTimes(3)
  })

  it('keeps running after one failed pass', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const model = fakeModel()
    const boom = new Error('boom')
    // Fail, fail, succeed, fail, fail, then succeed. The success resets the count.
    model.run
      .mockRejectedValueOnce(boom)
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce(silentOutput())
      .mockRejectedValueOnce(boom)
      .mockRejectedValueOnce(boom)
    const detector = makeDetector(asModel(model))
    const interrupted = vi.fn()
    detector.onInterrupted(interrupted)

    await startDetector(detector, context)
    await vi.advanceTimersByTimeAsync(1100)

    expect(interrupted).not.toHaveBeenCalled()
    expect(model.run.mock.calls.length).toBeGreaterThan(5)
  })

  it('reports unknown capture settings without failing', async () => {
    track.label = ''
    track.settings = {
      deviceId: 'device-1',
      groupId: 'group-1',
      echoCancellation: false,
    }
    track.getSettings = undefined
    context.baseLatency = undefined
    context.outputLatency = undefined
    const detector = makeDetector()

    await startDetector(detector, context)
    const diagnostics = detector.getDiagnostics()

    expect(diagnostics.inputLabel).toBe('Default microphone')
    expect(JSON.parse(diagnostics.inputSettings)).toEqual({
      settings: {},
      supported: {
        echoCancellation: null,
        noiseSuppression: null,
        autoGainControl: null,
      },
    })
    expect(diagnostics.baseLatencyMs).toBeNull()
    expect(diagnostics.outputLatencyMs).toBeNull()
  })

  it('leaves device and group ids out of the input settings', async () => {
    track.settings = {
      deviceId: 'device-1',
      groupId: 'group-1',
      echoCancellation: false,
    }
    const detector = makeDetector()

    await startDetector(detector, context)

    expect(JSON.parse(detector.getDiagnostics().inputSettings)).toEqual({
      settings: { echoCancellation: false },
      supported: {
        echoCancellation: null,
        noiseSuppression: null,
        autoGainControl: null,
      },
    })
  })

  it('uses the batched capture pipeline', async () => {
    const model = fakeModel()
    const detector = makeDetector(asModel(model))
    const levels = vi.fn()
    detector.onLevel(levels)
    context.currentTime = 10

    await startDetector(detector, context)
    await vi.advanceTimersByTimeAsync(0)

    expect(FakeWorkletNode.instances[0]?.name).toBe('orpheus-capture')
    expect(levels).toHaveBeenCalledTimes(10)
    expect(levels.mock.calls[9]?.[0]).toBeCloseTo(0.5)
    expect(detector.getDiagnostics().chunkCount).toBe(10)
    const samples = model.run.mock.calls[0]?.[0]
    expect(samples).toHaveLength(MODEL_WINDOW)
    expect(samples?.at(-1)).toBeCloseTo(0.5)
    // The snapshot ends after 5120 samples at 22050 Hz, which the pass must use.
    expect(detector.getDiagnostics().snapshotAgeMs).toBeCloseTo(
      (10 - 5120 / 22050) * 1000,
      3
    )
  })

  it('lights keys and reports the recent peak', async () => {
    const frames = new Float32Array(FRAME_COUNT)
    // Frame 171 is past the frames that balanced speed reads.
    frames[169 * MODEL_PITCHES + (60 - 21)] = 1
    frames[171 * MODEL_PITCHES + (61 - 21)] = 1
    const onsets = new Float32Array(FRAME_COUNT)
    onsets[0] = 0.75
    const model = fakeModel()
    model.run.mockResolvedValueOnce({ frames, onsets })
    const detector = makeDetector(asModel(model))
    // Read the peak at the moment of the first key update, before a silent pass resets it.
    const seen: { lit: Set<number>; peak: number }[] = []
    detector.onNotes((lit) =>
      seen.push({ lit: new Set(lit), peak: detector.getDiagnostics().peakProb })
    )

    await startDetector(detector, context)
    await vi.advanceTimersByTimeAsync(0)

    expect(seen[0]).toEqual({ lit: new Set([60]), peak: 0.75 })

    // Silence does not drop the peak at once: it covers the last two seconds of audio.
    await vi.advanceTimersByTimeAsync(5)
    expect(detector.getDiagnostics().peakProb).toBeGreaterThan(0.7)
  })

  it('decays the reported peak to zero over the last two seconds of audio', async () => {
    const onsets = new Float32Array(FRAME_COUNT)
    onsets[0] = 0.8
    const model = fakeModel()
    model.run.mockResolvedValueOnce({ frames: new Float32Array(FRAME_COUNT), onsets })
    const detector = makeDetector(asModel(model))
    await startDetector(detector, context)
    await vi.advanceTimersByTimeAsync(0)
    // A later pass with no onsets does not drop the peak: it only decays.
    expect(detector.getDiagnostics().peakProb).toBeCloseTo(0.8, 1)

    // Silent audio, measured in its own samples: about 23 ms per 512-sample batch.
    const silence = async (seconds: number) => {
      for (let i = 0; i < Math.round((seconds * FEED_RATE) / 512); i++) {
        feedLoud(0, 1)
        await vi.advanceTimersByTimeAsync(23)
      }
    }
    await silence(1)
    const halfway = detector.getDiagnostics().peakProb
    expect(halfway).toBeGreaterThan(0.2)
    expect(halfway).toBeLessThan(0.6)

    await silence(1.5)
    expect(detector.getDiagnostics().peakProb).toBe(0)
  })

  it("waits for a stopped run's model call", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // Like PitchModel: one call at a time. A call cannot be cancelled.
    let busy = false
    const finishers: (() => void)[] = []
    const model = {
      load: vi.fn(async () => {}),
      run: vi.fn((): Promise<ModelOutput> => {
        if (busy) {
          return Promise.reject(
            new Error('A model run is already in progress.')
          )
        }
        busy = true
        return new Promise<ModelOutput>((resolve) => {
          finishers.push(() => {
            busy = false
            resolve(silentOutput())
          })
        })
      }),
      dispose: vi.fn(),
    }
    const detector = makeDetector(asModel(model))
    const interrupted = vi.fn()
    detector.onInterrupted(interrupted)

    await startDetector(detector, context)
    expect(model.run).toHaveBeenCalledTimes(1)
    detector.stop()
    await startDetector(detector, context)
    await vi.advanceTimersByTimeAsync(600)

    expect(interrupted).not.toHaveBeenCalled()
    expect(model.run).toHaveBeenCalledTimes(1)

    finishers[0]?.()
    await flush()
    await vi.advanceTimersByTimeAsync(10)
    expect(model.run).toHaveBeenCalledTimes(2)
  })

  it('leaves no listeners or timers after stop', async () => {
    const detector = makeDetector()
    for (let i = 0; i < 5; i++) {
      await startDetector(detector, context)
      detector.stop()
    }
    expect(context.listenerCount('statechange')).toBe(0)
    expect(track.listenerCount('ended')).toBe(0)
    expect(track.listenerCount('mute')).toBe(0)

    // No audio yet, so the only timer is the idle retry.
    await detector.start(context as unknown as AudioContext)
    expect(vi.getTimerCount()).toBe(1)
    detector.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['notes', 'level', 'event', 'progress'] as const)(
    'stops calling listeners once one stops the run: %s',
    async (kind) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const onset = new Float32Array(FRAME_COUNT)
      onset[100 * MODEL_PITCHES + 39] = 0.9
      const model = fakeModel()
      if (kind === 'event' || kind === 'progress') {
        model.run.mockImplementation(async () => ({
          frames: new Float32Array(FRAME_COUNT),
          onsets: onset,
        }))
      }
      const detector = makeDetector(asModel(model))
      const first = vi.fn(() => detector.stop())
      const second = vi.fn()
      if (kind === 'notes') {
        detector.onNotes(first)
        detector.onNotes(second)
      } else if (kind === 'level') {
        detector.onLevel(first)
        detector.onLevel(second)
      } else if (kind === 'event') {
        detector.onEvent(first)
        detector.onEvent(second)
      } else {
        detector.onProgress(first)
        detector.onProgress(second)
      }

      // Level listeners run while the audio arrives, during start-up.
      const batches = kind === 'event' || kind === 'progress' ? 100 : 10
      const off = detector.onStarted(() => {
        feedLoud(0.5, batches)
        off()
      })
      const result = await detector
        .start(context as unknown as AudioContext)
        .then(
          () => 'started',
          (err: unknown) => err
        )
      if (kind === 'level') expect(result).toMatchObject({ name: 'AbortError' })
      else expect(result).toBe('started')
      await vi.advanceTimersByTimeAsync(100)

      expect(first).toHaveBeenCalledTimes(1)
      expect(second).not.toHaveBeenCalled()
    }
  )

  it('reports a cancelled start as AbortError', async () => {
    // Case 1: Stop during the mic prompt, then the prompt is denied.
    const detector = makeDetector()
    let deny!: (reason: unknown) => void
    const denied = new Promise<FakeStream>((_, reject) => {
      deny = reject
    })
    getUserMedia.mockReturnValueOnce(denied)
    const starting = detector
      .start(context as unknown as AudioContext)
      .catch((e: unknown) => e)
    await flush()
    detector.stop()
    deny(new DOMException('Denied.', 'NotAllowedError'))
    expect(await starting).toMatchObject({ name: 'AbortError' })

    // Case 2: dispose() while the model loads.
    const graph = {
      execute: vi.fn((): tf.Tensor[] => [
        tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
        tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
      ]),
      dispose: vi.fn(),
    }
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const loading = makeDetector(
      new PitchModel(async () => {
        await gate
        return graph
      })
    )
    const started = loading
      .start(context as unknown as AudioContext)
      .catch((e: unknown) => e)
    await flush()
    loading.dispose()
    finish()
    expect(await started).toMatchObject({ name: 'AbortError' })
    expect(graph.dispose).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'the context is suspended',
      () => (context.state = 'suspended'),
      'Audio was interrupted. Press Play to start again.',
    ],
    [
      'the track has ended',
      () => (track.readyState = 'ended'),
      'The microphone was disconnected. Press Play to start again.',
    ],
  ])(
    'reports an interruption during start-up: %s',
    async (_name, change, message) => {
      context.audioWorklet.addModule.mockImplementationOnce(async () => {
        change()
      })
      const detector = makeDetector()
      const interrupted = vi.fn()
      detector.onInterrupted(interrupted)

      const starting = detector
        .start(context as unknown as AudioContext)
        .catch((e: unknown) => e)

      expect(await starting).toMatchObject({ name: 'AbortError' })
      expect(interrupted).toHaveBeenCalledTimes(1)
      expect(interrupted).toHaveBeenCalledWith(message)
      expect(track.stop).toHaveBeenCalled()
    }
  )

  it('closes its own context when the sample rate is unsupported', async () => {
    const own = new FakeContext()
    own.sampleRate = 16000
    nextContext = own
    const detector = makeDetector()

    await expect(detector.start()).rejects.toThrow(RangeError)
    detector.stop()

    expect(own.close).toHaveBeenCalledTimes(1)
  })

  it('stops the earlier run when start is called again', async () => {
    const detector = makeDetector()
    await startDetector(detector, context)
    await startDetector(detector, context)

    expect(track.stop).toHaveBeenCalledTimes(1)
    expect(getUserMedia).toHaveBeenCalledTimes(2)
  })

  it('announces the input before any event', async () => {
    // A C4 onset in every pass, so every pass that finds audio sends a note.
    const model = fakeModel()
    model.run.mockImplementation(async (): Promise<ModelOutput> => {
      const out = silentOutput()
      out.onsets[100 * MODEL_PITCHES + (60 - 21)] = 0.9
      return out
    })
    const detector = makeDetector(asModel(model))
    const log: string[] = []
    let resolved = false
    detector.onStarted(() => log.push(resolved ? 'started late' : 'started'))
    detector.onEvent((e) => log.push(`event ${e.midi}`))
    // Feeds audio after the announcement, as the browser does.
    const feed = detector.onStarted(() => {
      feedLoud(0.5, 100)
      feed()
    })
    await detector.start(context as unknown as AudioContext)
    resolved = true
    await vi.advanceTimersByTimeAsync(500)

    // The input is announced once, before start() resolves and before any event.
    expect(log[0]).toBe('started')
    expect(log).not.toContain('started late')
    expect(log).toContain('event 60')
    expect(log.indexOf('event 60')).toBeGreaterThan(0)

    // Stop inside the announcement cancels the start and sends nothing.
    const cancelled = makeDetector(asModel(model))
    const events = vi.fn()
    cancelled.onEvent(events)
    const stopNow = cancelled.onStarted(() => {
      feedLoud(0.5, 100)
      cancelled.stop()
      stopNow()
    })
    const result = await cancelled
      .start(context as unknown as AudioContext)
      .then(
        () => 'started',
        (err: unknown) => err
      )
    await vi.advanceTimersByTimeAsync(500)

    expect(result).toMatchObject({ name: 'AbortError' })
    expect(events).not.toHaveBeenCalled()
  })
})
