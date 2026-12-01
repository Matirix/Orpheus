import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { DEFAULT_DETECTOR_SETTINGS, EMPTY_DIAGNOSTICS, type DetectorSettings } from '../../src/audio/detector'
import { songServer, stubFetch } from '../helpers/songServer'

// The detector is replaced, so no microphone or model is used. A start can be
// held back to stand in for a slow permission prompt.
interface FakeDetector {
  starts: number
  stops: number
  startGate: Promise<void> | null
  settings: DetectorSettings
}

const env = vi.hoisted(() => ({
  detectors: [] as FakeDetector[],
}))

vi.mock('../../src/audio/basic-pitch-detector', () => {
  class FakeDetectorImpl {
    starts = 0
    stops = 0
    startGate: Promise<void> | null = null
    settings: DetectorSettings = { ...DEFAULT_DETECTOR_SETTINGS }

    constructor() {
      env.detectors.push(this)
    }
    preload(): Promise<void> {
      return Promise.resolve()
    }
    start(): Promise<void> {
      this.starts++
      return this.startGate ?? Promise.resolve()
    }
    stop(): void {
      this.stops++
    }
    dispose(): void {}
    onNotes(): () => void {
      return () => {}
    }
    onEvent(): () => void {
      return () => {}
    }
    onProgress(): () => void {
      return () => {}
    }
    onLevel(): () => void {
      return () => {}
    }
    onStarted(): () => void {
      return () => {}
    }
    onInterrupted(): () => void {
      return () => {}
    }
    setExpected(): void {}
    setSettings(patch: Partial<DetectorSettings>): void {
      this.settings = { ...this.settings, ...patch }
    }
    getSettings(): DetectorSettings {
      return { ...this.settings }
    }
    getDiagnostics() {
      return { ...EMPTY_DIAGNOSTICS }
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
  resume(): Promise<void> {
    this.state = 'running'
    return Promise.resolve()
  }
}

const NO_SOUND = 'No sound is arriving from the microphone.'

function detector(): FakeDetector {
  const d = env.detectors[env.detectors.length - 1]
  if (!d) throw new Error('no detector was created')
  return d
}

async function tap(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }))
  })
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('mic setup and Play in the app', () => {
  beforeEach(() => {
    window.localStorage.clear()
    env.detectors.length = 0
    vi.stubGlobal('AudioContext', FakeAudioContext)
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    stubFetch(songServer().handle)
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('closes setup as soon as Play is pressed, even when Play starts after 2 s', async () => {
    render(<Orpheus />)
    await vi.waitFor(() => expect(env.detectors).toHaveLength(1))
    await vi.waitFor(() =>
      expect((screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(false)
    )

    await tap('Set up microphone')
    // Setup's own microphone is on, and its 2 s no-sound timer is running.
    await tap('Start step')
    expect(detector().starts).toBe(1)

    // A permission prompt holds Play's start for 2.5 s.
    let grant: () => void = () => {}
    detector().startGate = new Promise<void>((resolve) => {
      grant = resolve
    })
    await tap('Play')
    expect(screen.queryByLabelText('Microphone setup steps')).toBeNull()

    await advance(2500)
    grant()
    await advance(0)

    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(detector().stops).toBe(0)
    expect(screen.queryByText(NO_SOUND)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel setup' })).toBeNull()
  })
})
