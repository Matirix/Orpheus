import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { GameEngine } from '../../src/game/engine'
import { EMPTY_DIAGNOSTICS, type Diagnostics } from '../../src/audio/detector'
import type { DetectionProgress, NoteOnEvent } from '../../src/audio/events'
import { songServer, stubFetch } from '../helpers/songServer'

// The detector is replaced: these tests count what the view does to the microphone.
interface FakeDetector {
  starts: number
  stops: number
  disposes: number
  preloads: number
  startError: Error | null
  startGate: Promise<void> | null
  startScript: 'interrupt-then-abort' | 'abort-then-interrupt' | null
  startedWith: unknown
  expectedCalls: readonly number[][]
  diag: Partial<Diagnostics>
  callbackCount(): number
  emitProgress(progress: DetectionProgress): void
  emitEvent(event: NoteOnEvent): void
  emitInterrupted(reason: string): void
  emitLevel(): void
}

const env = vi.hoisted(() => ({
  detectors: [] as FakeDetector[],
  contexts: [] as { currentTime: number }[],
  voiceLoads: 0,
  voiceGate: Promise.resolve() as Promise<void>,
  voice: { triggerAttackRelease: () => {}, releaseAll: () => {} },
}))

vi.mock('../../src/audio/basic-pitch-detector', () => {
  class FakeDetectorImpl {
    starts = 0
    stops = 0
    disposes = 0
    preloads = 0
    startError: Error | null = null
    startGate: Promise<void> | null = null
    /** Start-up that is interrupted and cancelled, in either order (spec C-02). */
    startScript: 'interrupt-then-abort' | 'abort-then-interrupt' | null = null
    startedWith: unknown = undefined
    expectedCalls: number[][] = []
    diag: Partial<Diagnostics> = {}
    private readonly notesCbs: unknown[] = []
    private readonly eventCbs: ((e: NoteOnEvent) => void)[] = []
    private readonly progressCbs: ((p: DetectionProgress) => void)[] = []
    private readonly levelCbs: (() => void)[] = []
    private readonly startedCbs: unknown[] = []
    private readonly interruptedCbs: ((reason: string) => void)[] = []

    constructor() {
      env.detectors.push(this)
    }
    /** Adds the callback and returns the function that removes it. */
    private listen<T>(list: T[], cb: T): () => void {
      list.push(cb)
      return () => {
        const i = list.indexOf(cb)
        if (i >= 0) list.splice(i, 1)
      }
    }
    callbackCount(): number {
      return [
        this.notesCbs,
        this.eventCbs,
        this.progressCbs,
        this.levelCbs,
        this.startedCbs,
        this.interruptedCbs,
      ].reduce((n, list) => n + list.length, 0)
    }
    preload(): Promise<void> {
      this.preloads++
      return Promise.resolve()
    }
    start(ctx?: unknown): Promise<void> {
      this.starts++
      this.startedWith = ctx
      if (this.startError) return Promise.reject(this.startError)
      const aborted = () => new DOMException('Start was cancelled.', 'AbortError')
      const reason = 'Audio was interrupted. Press Play to start again.'
      if (this.startScript === 'interrupt-then-abort') {
        this.emitInterrupted(reason)
        return Promise.reject(aborted())
      }
      if (this.startScript === 'abort-then-interrupt') {
        setTimeout(() => this.emitInterrupted(reason), 0)
        return Promise.reject(aborted())
      }
      return this.startGate ?? Promise.resolve()
    }
    stop(): void {
      this.stops++
    }
    dispose(): void {
      this.disposes++
    }
    onNotes(cb: unknown): () => void {
      return this.listen(this.notesCbs, cb)
    }
    onEvent(cb: (e: NoteOnEvent) => void): () => void {
      return this.listen(this.eventCbs, cb)
    }
    onProgress(cb: (p: DetectionProgress) => void): () => void {
      return this.listen(this.progressCbs, cb)
    }
    onLevel(cb: () => void): () => void {
      return this.listen(this.levelCbs, cb)
    }
    onStarted(cb: unknown): () => void {
      return this.listen(this.startedCbs, cb)
    }
    onInterrupted(cb: (reason: string) => void): () => void {
      return this.listen(this.interruptedCbs, cb)
    }
    setExpected(midis: readonly number[]): void {
      this.expectedCalls.push([...midis])
    }
    getDiagnostics() {
      return { ...EMPTY_DIAGNOSTICS, ...this.diag }
    }
    emitLevel(): void {
      for (const cb of [...this.levelCbs]) cb()
    }
    emitProgress(p: DetectionProgress): void {
      for (const cb of [...this.progressCbs]) cb(p)
    }
    emitEvent(e: NoteOnEvent): void {
      for (const cb of [...this.eventCbs]) cb(e)
    }
    /** As the real detector does: it stops its capture first, then reports. */
    emitInterrupted(reason: string): void {
      this.stop()
      for (const cb of [...this.interruptedCbs]) cb(reason)
    }
  }
  return { BasicPitchDetector: FakeDetectorImpl }
})

vi.mock('tone', () => ({ setContext: vi.fn() }))

vi.mock('../../src/playback/sampler', () => ({
  loadVoice: async () => {
    env.voiceLoads++
    await env.voiceGate
    return { voice: env.voice, sampled: true }
  },
}))

class FakeAudioContext {
  currentTime = 0
  state = 'suspended'
  constructor() {
    env.contexts.push(this)
  }
  resume(): Promise<void> {
    this.state = 'running'
    return Promise.resolve()
  }
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
}

function detector(): FakeDetector {
  const d = env.detectors[env.detectors.length - 1]
  if (!d) throw new Error('no detector was created')
  return d
}

async function press(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
}

/** Starts Play and waits until the run is live. */
async function startPlay() {
  await press('Play')
  // Stop also shows while Play is starting; Listen is enabled only once it has started.
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Listen' })).toBeEnabled()
  })
}

function changeSong(name: string) {
  fireEvent.change(screen.getByLabelText('Song'), { target: { value: name } })
}

/** Holds loadVoice() until the returned function is called. */
function holdVoiceLoad(): () => void {
  let release: () => void = () => {}
  env.voiceGate = new Promise<void>((r) => {
    release = r
  })
  return () => release()
}

describe('detector lifecycle in the view', () => {
  beforeEach(() => {
    window.localStorage.clear()
    env.detectors.length = 0
    env.contexts.length = 0
    env.voiceLoads = 0
    env.voiceGate = Promise.resolve()
    vi.stubGlobal('AudioContext', FakeAudioContext)
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    stubFetch(songServer().handle)
    setHidden(false)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    setHidden(false)
  })

  it('shares one detector between preload and Play', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    await startPlay()
    expect(env.detectors).toHaveLength(1)
    expect(detector().preloads).toBe(1)
    expect(detector().starts).toBe(1)
  })

  it('stops when the page is hidden', async () => {
    render(<Orpheus />)
    await startPlay()
    const before = detector().stops
    act(() => {
      setHidden(true)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(detector().stops).toBeGreaterThan(before))
    expect(screen.getByText(/Paused because the app was in the background/)).toBeTruthy()
  })

  it('ignores a cancelled start', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    detector().startError = new DOMException('Start was cancelled.', 'AbortError')
    await press('Play')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    expect(screen.queryByText(/Microphone unavailable/)).toBeNull()
  })

  it.each([
    ['before', 'interrupt-then-abort'],
    ['after', 'abort-then-interrupt'],
  ] as const)('shows the interruption when it comes %s the cancelled start', async (_when, script) => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    detector().startScript = script
    await press('Play')
    expect(await screen.findByText('Audio was interrupted. Press Play to start again.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
    expect(screen.queryByText(/Microphone unavailable/)).toBeNull()
  })

  it('shows a repeated interruption after another error', async () => {
    const message = 'Audio was interrupted. Press Play to start again.'
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    detector().startScript = 'interrupt-then-abort'
    await press('Play')
    expect(await screen.findByText(message)).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())

    detector().startScript = null
    detector().startError = new Error('device busy')
    await press('Play')
    expect(await screen.findByText('Microphone unavailable: device busy')).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())

    detector().startError = null
    detector().startScript = 'interrupt-then-abort'
    await press('Play')
    await waitFor(() => expect(detector().starts).toBe(3))
    expect(await screen.findByText(message)).toBeTruthy()
    expect(screen.queryByText('Microphone unavailable: device busy')).toBeNull()
  })

  it('reports a denied microphone as a microphone error', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    const denied = new Error('denied')
    denied.name = 'NotAllowedError'
    detector().startError = denied
    await press('Play')
    expect(
      await screen.findByText('Microphone unavailable: microphone permission was denied')
    ).toBeTruthy()
  })

  const exits: [string, (unmount: () => void) => Promise<void>, boolean][] = [
    [
      'a run finishes',
      async () => {
        // The clock is far past the song, and detection has passed every note.
        env.contexts[0]!.currentTime = 1e6
        act(() => detector().emitProgress({ finalizedUntil: 1e6, gap: null }))
        await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy())
      },
      false,
    ],
    ['Stop is pressed', async () => press('Stop'), false],
    [
      'the input is interrupted',
      async () => {
        act(() => detector().emitInterrupted('Audio was interrupted. Press Play to start again.'))
        expect(screen.getByText(/Audio was interrupted/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
      },
      false,
    ],
    ['another song is chosen', async () => changeSong('Twinkle Twinkle'), false],
    [
      'Listen starts',
      async () => {
        await press('Listen')
        await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
      },
      false,
    ],
    ['the component unmounts', async (unmount) => unmount(), true],
  ]

  it.each(exits)('releases the microphone on every exit (%s)', async (_label, exit, unmounts) => {
    const view = render(<Orpheus />)
    await startPlay()
    const stops = detector().stops
    const setActive = vi.spyOn(GameEngine.prototype, 'setInputActive')
    const setDetected = vi.spyOn(GameEngine.prototype, 'setDetected')
    await exit(view.unmount)
    await waitFor(() => expect(detector().stops).toBeGreaterThan(stops))
    expect(setActive.mock.lastCall?.[0]).toBe(false)
    expect(setDetected.mock.lastCall?.[0].size).toBe(0)
    // the model is kept between runs, and freed only on unmount
    await waitFor(() => expect(detector().disposes).toBe(unmounts ? 1 : 0))
  })

  it('disconnects the detector on unmount', async () => {
    const onExpected = GameEngine.prototype.onExpected
    const offs: ReturnType<typeof vi.fn>[] = []
    vi.spyOn(GameEngine.prototype, 'onExpected').mockImplementation(function (
      this: GameEngine,
      cb: (midis: readonly number[]) => void
    ) {
      const off = vi.fn(onExpected.call(this, cb))
      offs.push(off)
      return off
    })
    const { unmount } = render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    const d = detector()
    expect(d.callbackCount()).toBeGreaterThan(0)
    unmount()
    await waitFor(() => expect(d.disposes).toBe(1))
    expect(d.callbackCount()).toBe(0)
    expect(offs[0]).toHaveBeenCalled()
  })

  it('connects the detector to the engine once', async () => {
    const handleEvent = vi.spyOn(GameEngine.prototype, 'handleEvent')
    const setDiagnostics = vi.spyOn(GameEngine.prototype, 'setDiagnostics')
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    const d = detector()

    handleEvent.mockClear()
    d.emitEvent({ midi: 60, time: 0, confidence: 0.9, source: 'mic', provisional: false })
    expect(handleEvent).toHaveBeenCalledTimes(1)

    setDiagnostics.mockClear()
    d.emitLevel()
    expect(setDiagnostics).toHaveBeenCalledTimes(1)

    // a live run sends its expected pitches to the detector: the song's first note, after its
    // four-beat count-in at 70 BPM, is near 3.4 s
    await startPlay()
    expect(d.startedWith).toBe(env.contexts[0])
    expect(env.contexts).toHaveLength(1)
    env.contexts[0]!.currentTime = 3.2
    await waitFor(() => expect(d.expectedCalls.length).toBeGreaterThan(1))
  })

  it('does not let a slow Listen load end a later Play run', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    const release = holdVoiceLoad()
    await press('Listen')
    await waitFor(() => expect(env.voiceLoads).toBe(1))
    await startPlay()
    release()
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Listen' })).toBeTruthy()
  })

  it('cancels a Listen load when the song changes', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    const release = holdVoiceLoad()
    await press('Listen')
    await waitFor(() => expect(env.voiceLoads).toBe(1))
    expect(screen.getByText('Loading piano sounds...')).toBeTruthy()
    changeSong('Twinkle Twinkle')
    release()
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByRole('button', { name: 'Listen' })).toBeTruthy()
    expect(screen.queryByText('Loading piano sounds...')).toBeNull()
  })

  it('clears the loading message when a cancelled Listen load fails', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    let fail: (err: Error) => void = () => {}
    env.voiceGate = new Promise<void>((_, reject) => {
      fail = reject
    })
    await press('Listen')
    await waitFor(() => expect(env.voiceLoads).toBe(1))
    expect(screen.getByText('Loading piano sounds...')).toBeTruthy()
    changeSong('Twinkle Twinkle')
    fail(new Error('load failed'))
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByText('Loading piano sounds...')).toBeNull()
    expect(screen.queryByText('Audio failed: load failed')).toBeNull()
    expect(screen.getByRole('button', { name: 'Listen' })).toBeTruthy()
  })

  it('stops Listen on unmount', async () => {
    const { unmount } = render(<Orpheus />)
    await press('Listen')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
    env.voice.releaseAll = vi.fn()
    unmount()
    expect(env.voice.releaseAll).toHaveBeenCalled()
  })

  it('does not start a detector after the song changed', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    // no await: the song changes in the same tick as the tap
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    changeSong('Twinkle Twinkle')
    await new Promise((r) => setTimeout(r, 20))
    expect(detector().starts).toBe(0)
  })

  it('does not start a run after the song changed during the start', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    let release: () => void = () => {}
    detector().startGate = new Promise<void>((r) => {
      release = r
    })
    const startPlay = vi.spyOn(GameEngine.prototype, 'startPlay')
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(detector().starts).toBe(1))
    changeSong('Twinkle Twinkle')
    release()
    await new Promise((r) => setTimeout(r, 20))
    expect(startPlay).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
  })

  it('stops the mic when audio cannot resume', async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        currentTime = 0
        resume(): Promise<void> {
          return Promise.reject(new Error('resume failed'))
        }
      }
    )
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    await press('Play')
    await waitFor(() => expect(detector().stops).toBeGreaterThan(0))
    expect(detector().starts).toBe(1)
    expect(screen.getByText('Microphone unavailable: resume failed')).toBeTruthy()
  })

  it('shows an error when audio cannot be created for Play', async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('no audio hardware')
        }
      }
    )
    render(<Orpheus />)
    await waitFor(() => expect(env.detectors).toHaveLength(1))
    await press('Play')
    expect(await screen.findByText('Microphone unavailable: no audio hardware')).toBeTruthy()
  })

  it('shows an error when audio cannot be created for Listen', async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('no audio hardware')
        }
      }
    )
    render(<Orpheus />)
    await press('Listen')
    expect(await screen.findByText('Audio failed to start: no audio hardware')).toBeTruthy()
  })

  it('hides the level meter when the mic is off', async () => {
    const { container } = render(<Orpheus />)
    await startPlay()
    detector().diag = { chunkCount: 9, inputLevel: 0.6 }
    act(() => detector().emitLevel())
    expect(container.querySelector('.meter')).toBeTruthy()
    await press('Stop')
    await waitFor(() => expect(container.querySelector('.meter')).toBeNull())
    expect(screen.getByText(/chunks: 9/)).toBeTruthy()
  })
})
