import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { EMPTY_DIAGNOSTICS } from '../../src/audio/detector'
import type { DetectionProgress } from '../../src/audio/events'
import { songServer, stubFetch } from '../helpers/songServer'

// The detector is replaced: these tests count what the view does to the microphone.
interface FakeDetector {
  starts: number
  stops: number
  disposes: number
  preloads: number
  startError: Error | null
  emitProgress(progress: DetectionProgress): void
  emitInterrupted(reason: string): void
}

const env = vi.hoisted(() => ({
  detectors: [] as FakeDetector[],
  contexts: [] as { currentTime: number }[],
}))

vi.mock('../../src/audio/basic-pitch-detector', () => {
  class FakeDetectorImpl {
    starts = 0
    stops = 0
    disposes = 0
    preloads = 0
    startError: Error | null = null
    private progressCbs: ((p: DetectionProgress) => void)[] = []
    private interruptedCbs: ((reason: string) => void)[] = []

    constructor() {
      env.detectors.push(this)
    }
    preload(): Promise<void> {
      this.preloads++
      return Promise.resolve()
    }
    start(): Promise<void> {
      this.starts++
      return this.startError ? Promise.reject(this.startError) : Promise.resolve()
    }
    stop(): void {
      this.stops++
    }
    dispose(): void {
      this.disposes++
    }
    onNotes(): () => void {
      return () => {}
    }
    onEvent(): () => void {
      return () => {}
    }
    onProgress(cb: (p: DetectionProgress) => void): () => void {
      this.progressCbs.push(cb)
      return () => {}
    }
    onLevel(): () => void {
      return () => {}
    }
    onStarted(): () => void {
      return () => {}
    }
    onInterrupted(cb: (reason: string) => void): () => void {
      this.interruptedCbs.push(cb)
      return () => {}
    }
    setExpected(): void {}
    getDiagnostics() {
      return EMPTY_DIAGNOSTICS
    }
    emitProgress(p: DetectionProgress): void {
      for (const cb of this.progressCbs) cb(p)
    }
    emitInterrupted(reason: string): void {
      for (const cb of this.interruptedCbs) cb(reason)
    }
  }
  return { BasicPitchDetector: FakeDetectorImpl }
})

vi.mock('tone', () => ({ setContext: vi.fn() }))

vi.mock('../../src/playback/sampler', () => ({
  loadVoice: async () => ({
    voice: { triggerAttackRelease: () => {}, releaseAll: () => {} },
    sampled: true,
  }),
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
  await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
}

describe('detector lifecycle in the view', () => {
  beforeEach(() => {
    window.localStorage.clear()
    env.detectors.length = 0
    env.contexts.length = 0
    vi.stubGlobal('AudioContext', FakeAudioContext)
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    stubFetch(songServer().handle)
    setHidden(false)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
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

  const exits: [string, () => Promise<void>][] = [
    [
      'a run finishes',
      async () => {
        // The clock is far past the song, and detection has passed every note.
        env.contexts[0]!.currentTime = 1e6
        act(() => detector().emitProgress({ finalizedUntil: 1e6, gap: null }))
        await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy())
      },
    ],
    [
      'Stop is pressed',
      async () => {
        await press('Stop')
      },
    ],
    [
      'the input is interrupted',
      async () => {
        act(() => {
          detector().stop()
          detector().emitInterrupted('Audio was interrupted. Press Play to start again.')
        })
        expect(screen.getByText(/Audio was interrupted/)).toBeTruthy()
      },
    ],
    [
      'another song is chosen',
      async () => {
        fireEvent.change(screen.getByLabelText('Song'), {
          target: { value: 'Twinkle Twinkle' },
        })
      },
    ],
    [
      'Listen starts',
      async () => {
        await press('Listen')
        await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
      },
    ],
  ]

  it.each(exits)('releases the microphone when %s', async (_label, exit) => {
    render(<Orpheus />)
    await startPlay()
    const before = detector().stops
    await exit()
    await waitFor(() => expect(detector().stops).toBeGreaterThan(before))
  })

  it('releases the microphone and frees the detector on unmount', async () => {
    const { unmount } = render(<Orpheus />)
    await startPlay()
    const before = detector().stops
    unmount()
    await waitFor(() => expect(detector().stops).toBeGreaterThan(before))
    await waitFor(() => expect(detector().disposes).toBe(1))
  })
})
