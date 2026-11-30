import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  DEFAULT_DETECTOR_SETTINGS,
  EMPTY_DIAGNOSTICS,
  type DetectorSettings,
} from '../../../src/audio/detector'
import type { DetectionProgress, NoteOnEvent } from '../../../src/audio/events'
import { MicSetupPanel } from '../../../src/ui/panels/MicSetupPanel'
import type { PanelProps } from '../../../src/ui/panels/types'

const LABEL = 'Test microphone'
const KEY = `${LABEL} @ 48000 Hz`
const PROFILES = 'orpheus.inputProfiles.v1'
const NO_SOUND = 'No sound is arriving from the microphone.'
const LOST = 'These settings will be lost when the app closes.'

type Cb<A extends unknown[]> = (...args: A) => void

/** A detector that records what the panel does, and lets a test emit audio facts. */
class FakeDetector {
  settings: DetectorSettings = { ...DEFAULT_DETECTOR_SETTINGS }
  /** Shared with the engine and the clock, so tests see the order of changes. */
  readonly log: string[]
  readonly started = new Set<Cb<[string]>>()
  readonly levels = new Set<Cb<[number, number, number]>>()
  readonly events = new Set<Cb<[NoteOnEvent]>>()
  readonly progress = new Set<Cb<[DetectionProgress]>>()
  readonly interrupted = new Set<Cb<[string]>>()
  readonly start = vi.fn(async (): Promise<void> => {
    this.log.push('start')
    this.emitStarted(LABEL)
  })
  readonly stop = vi.fn(() => {
    this.log.push('stop')
  })
  readonly setSettings = vi.fn((patch: Partial<DetectorSettings>) => {
    this.settings = { ...this.settings, ...patch }
    this.log.push('settings')
  })
  readonly getSettings = vi.fn(() => ({ ...this.settings }))
  readonly preload = vi.fn(async () => {})
  readonly dispose = vi.fn()

  constructor(log: string[]) {
    this.log = log
  }

  getDiagnostics() {
    return { ...EMPTY_DIAGNOSTICS, ctxSampleRate: 48000 }
  }
  onStarted(cb: Cb<[string]>) {
    this.started.add(cb)
    return () => this.started.delete(cb)
  }
  onLevel(cb: Cb<[number, number, number]>) {
    this.levels.add(cb)
    return () => this.levels.delete(cb)
  }
  onEvent(cb: Cb<[NoteOnEvent]>) {
    this.events.add(cb)
    return () => this.events.delete(cb)
  }
  onProgress(cb: Cb<[DetectionProgress]>) {
    this.progress.add(cb)
    return () => this.progress.delete(cb)
  }
  onInterrupted(cb: Cb<[string]>) {
    this.interrupted.add(cb)
    return () => this.interrupted.delete(cb)
  }
  onNotes() {
    return () => {}
  }

  emitStarted(label: string): void {
    for (const cb of this.started) cb(label)
  }
  emitLevel(rms: number, peak: number, time: number): void {
    for (const cb of this.levels) cb(rms, peak, time)
  }
  emitEvent(midi: number, time: number): void {
    this.log.push('event')
    const event: NoteOnEvent = { midi, time, confidence: 0.9, source: 'mic', provisional: false }
    for (const cb of this.events) cb(event)
  }
  emitProgress(finalizedUntil: number): void {
    for (const cb of this.progress) cb({ finalizedUntil, gap: null })
  }
}

interface Harness {
  detector: FakeDetector
  engine: {
    setInputOffset: Mock
    getInputOffset: Mock
    subscribe: Mock
    setDetected: Mock
  }
  /** The engine status callbacks the panel subscribed to, so a test can send a status. */
  statusSubs: Set<(status: { demoPlaying: boolean }) => void>
  clock: {
    time: number
    resume: Mock
    context: () => AudioContext
    now: () => number
    click: Mock
  }
  props: PanelProps
  log: string[]
}

let harness: Harness

function makeHarness(offset: number | null = null): Harness {
  const log: string[] = []
  const detector = new FakeDetector(log)
  let currentOffset = offset
  const statusSubs = new Set<(status: { demoPlaying: boolean }) => void>()
  const engine = {
    setInputOffset: vi.fn((ms: number | null) => {
      log.push('offset')
      currentOffset = ms
    }),
    getInputOffset: vi.fn(() => currentOffset),
    subscribe: vi.fn((cb: (status: { demoPlaying: boolean }) => void) => {
      statusSubs.add(cb)
      return () => statusSubs.delete(cb)
    }),
    setDetected: vi.fn(),
  }
  const clock = {
    time: 0,
    resume: vi.fn(async () => {}),
    context: () => ({ sampleRate: 48000 }) as unknown as AudioContext,
    now: () => clock.time,
    click: vi.fn(),
  }
  const props = {
    engine,
    clock,
    getDetector: () => Promise.resolve(detector),
    song: null,
    songId: null,
    running: false,
    reloadSong: async () => {},
    practiseRange: () => {},
  } as unknown as PanelProps
  return { detector, engine, clock, props, log, statusSubs }
}

function renderPanel(patch: Partial<PanelProps> = {}) {
  const props = { ...harness.props, ...patch } as PanelProps
  return render(<MicSetupPanel {...props} />)
}

/** Clicks a button and lets the promises it starts run. */
async function tap(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }))
  })
}

/**
 * Sends one batch every `dt` seconds of audio, and advances the wall clock by the
 * same amount, so the silence check sees audio arriving. Quiet and Soft need 50 or
 * more batches, so 20 ms batches are used, which is closer to the real capture rate.
 */
function feed(seconds: number, rms: number, peak = rms, dt = 0.02): void {
  const count = Math.round(seconds / dt)
  for (let i = 0; i < count; i++) {
    harness.clock.time = Math.round((harness.clock.time + dt) * 1000) / 1000
    const at = harness.clock.time
    act(() => {
      harness.detector.emitLevel(rms, peak, at)
    })
    act(() => {
      vi.advanceTimersByTime(dt * 1000)
    })
  }
}

function seedProfile(
  label: string,
  settings: Partial<DetectorSettings>,
  offsetMs: number | null
): void {
  window.localStorage.setItem(
    PROFILES,
    JSON.stringify({
      version: 1,
      inputs: {
        [label]: {
          settings: { ...DEFAULT_DETECTOR_SETTINGS, ...settings },
          offsetMs,
          savedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    })
  )
}

function storedProfile(label: string): { settings: DetectorSettings; offsetMs: number | null } | undefined {
  const data = JSON.parse(window.localStorage.getItem(PROFILES) ?? '{}') as {
    inputs?: Record<string, { settings: DetectorSettings; offsetMs: number | null }>
  }
  return data.inputs?.[label]
}

/** Opens setup and starts Quiet, Soft and Loud with clean audio, then skips Bass and Chord. */
async function reachTiming(): Promise<void> {
  await tap('Set up microphone')
  await tap('Start step')
  feed(3, 0.001)
  await tap('Continue')
  await tap('Start step')
  feed(8, 0.02)
  await tap('Continue')
  await tap('Start step')
  feed(5, 0.3, 0.5)
  await tap('Continue')
  await tap('Skip')
  await tap('Skip')
  expect(screen.getByRole('heading', { name: 'Timing' })).toBeTruthy()
}

/** Runs timing: eight clicks, notes played `offsetMs` after each, then detection reaches the end. */
async function runTiming(offsetMs: number | null): Promise<void> {
  const t0 = harness.clock.time
  await tap('Start step')
  feed(10, 0)
  if (offsetMs !== null) {
    for (let k = 0; k < 8; k++) harness.detector.emitEvent(60, t0 + 2 + k + offsetMs / 1000)
  }
  act(() => {
    harness.detector.emitProgress(t0 + 10.5)
  })
  await act(async () => {})
}

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  harness = makeHarness()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('microphone setup panel', () => {
  it('uses only audio from the current step', async () => {
    renderPanel()
    await tap('Set up microphone')

    // Quiet and Soft, then Loud. The loud step must ignore a peak that arrives late
    // from before it began.
    await tap('Start step')
    feed(3, 0.001)
    await tap('Continue')
    await tap('Start step')
    feed(8, 0.02)
    await tap('Continue')
    const loudStart = harness.clock.time
    await tap('Start step')
    act(() => {
      harness.detector.emitLevel(0.9, 1, loudStart - 0.5)
    })
    feed(5, 0.1, 0.2)
    expect(screen.getByRole('status').textContent).toContain('without clipping')

    // A peak of 0.99 or more warns about clipping.
    await tap('Repeat step')
    await tap('Start step')
    feed(5, 0.3, 0.99)
    expect(screen.getByRole('status').textContent).toContain('clipping')

    // Bass: a C2 from before the step does not count; one from inside it does.
    await tap('Continue')
    const bassStart = harness.clock.time
    await tap('Start step')
    act(() => {
      harness.detector.emitEvent(36, bassStart - 0.2)
    })
    expect(screen.getByRole('status').textContent).toContain('Bass is listening')
    act(() => {
      harness.detector.emitEvent(36, bassStart + 0.1)
    })
    expect(screen.getByRole('status').textContent).toBe('C2 was heard.')
  })

  it('tells silence from missing audio', async () => {
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')

    // Quiet input that keeps arriving is not a timeout.
    feed(3, 0)
    expect(screen.queryByText(NO_SOUND)).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Background noise measured')

    // No batches for two seconds of wall time is.
    await tap('Continue')
    await tap('Start step')
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.getByRole('alert').textContent).toBe(NO_SOUND)
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)
  })

  it('waits for late timing notes', async () => {
    renderPanel()
    await reachTiming()
    const t0 = harness.clock.time
    await tap('Start step')
    expect(harness.clock.click).toHaveBeenCalledTimes(8)

    // Ten seconds of audio, but detection has not caught up yet: no result. Progress
    // that stops before the 1.5 s window ends does not finish the step either.
    feed(10, 0)
    act(() => {
      harness.detector.emitProgress(t0 + 9)
    })
    expect(screen.getByRole('status').textContent).toContain('Timing is listening')

    // The notes arrive now, played 50 ms after each click. Detection reaches the end.
    for (let k = 0; k < 8; k++) harness.detector.emitEvent(60, t0 + 2 + k + 0.05)
    act(() => {
      harness.detector.emitProgress(t0 + 10.5)
    })
    expect(screen.getByRole('status').textContent).toBe(
      'Notes were detected 50 ms late. The app will allow for this.'
    )
  })

  it('saves a successful timing result and keeps a failed gate check', async () => {
    // A successful timing result replaces the saved timing, in storage and in the engine.
    cleanup()
    window.localStorage.clear()
    harness = makeHarness()
    seedProfile(KEY, { gate: 0.006 }, 120)
    renderPanel()
    await act(async () => {})
    act(() => harness.detector.emitStarted(LABEL))
    await reachTiming()
    await runTiming(50)
    await tap('Continue')
    await tap('Save setup')
    expect(storedProfile(KEY)).toMatchObject({ offsetMs: 50 })
    expect(harness.engine.getInputOffset()).toBe(50)

    // Too noisy a room: the gate check fails, the saved gate stays, and Continue still works.
    cleanup()
    window.localStorage.clear()
    harness = makeHarness()
    seedProfile(KEY, { gate: 0.006 }, 120)
    renderPanel()
    await act(async () => {})
    act(() => harness.detector.emitStarted(LABEL))
    await tap('Set up microphone')
    await tap('Start step')
    feed(3, 0.015)
    await tap('Continue')
    await tap('Start step')
    feed(8, 0.1)
    expect(screen.getByRole('status').textContent).toContain('too noisy')
    expect(harness.detector.getSettings().gate).toBe(0.006)
    await tap('Continue')
    expect(screen.getByRole('heading', { name: 'Loud notes' })).toBeTruthy()
  })

  it('reports a timing run with no notes after 19.1 s of audio', async () => {
    renderPanel()
    await reachTiming()
    await tap('Start step')
    // No progress events at all: the timing check gives up 10 s after the last click.
    feed(19.1, 0)
    expect(screen.getByRole('status').textContent).toBe(
      'Not enough notes were heard to measure timing. Early and late results will stay off.'
    )
  })

  it('checks that chord notes are played together', async () => {
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')
    feed(3, 0.001)
    await tap('Continue')
    await tap('Start step')
    feed(8, 0.02)
    await tap('Continue')
    await tap('Start step')
    feed(5, 0.3, 0.5)
    await tap('Continue')
    await tap('Skip')
    await tap('Start step')

    // C4, E4 and G4 are all heard, but 3 s apart: not a chord.
    const apart = harness.clock.time
    act(() => {
      harness.detector.emitEvent(60, apart + 0.5)
      harness.detector.emitEvent(64, apart + 2.5)
      harness.detector.emitEvent(67, apart + 3.5)
    })
    feed(10, 0)
    expect(screen.getByRole('status').textContent).toBe(
      'C4, E4 and G4 were heard, but not together. Repeat the step, or continue.'
    )

    // Repeated within one second: the step passes.
    await tap('Repeat step')
    await tap('Start step')
    const together = harness.clock.time
    act(() => {
      harness.detector.emitEvent(60, together + 0.5)
      harness.detector.emitEvent(64, together + 1.0)
      harness.detector.emitEvent(67, together + 1.3)
    })
    expect(screen.getByRole('status').textContent).toBe('C4, E4 and G4 were heard together.')
  })

  it('applies the correct profile before playing', async () => {
    seedProfile(KEY, { gate: 0.006, onsetThreshold: 0.65, speed: 'accurate' }, 120)
    renderPanel()
    await act(async () => {})

    // Play starts a run; the saved profile must be in place before its first note.
    act(() => harness.detector.emitStarted(LABEL))
    harness.detector.emitEvent(60, 1)
    expect(harness.detector.getSettings()).toMatchObject({ gate: 0.006, onsetThreshold: 0.65 })
    expect(harness.engine.getInputOffset()).toBe(120)
    expect(harness.log.indexOf('settings')).toBeLessThan(harness.log.indexOf('event'))
    expect(harness.log.indexOf('offset')).toBeLessThan(harness.log.indexOf('event'))

    // An input with no profile uses the defaults and no timing.
    act(() => harness.detector.emitStarted('Other microphone'))
    expect(harness.detector.getSettings()).toEqual(DEFAULT_DETECTOR_SETTINGS)
    expect(harness.engine.getInputOffset()).toBeNull()
  })

  it('saves only accepted results', async () => {
    // Each row starts with the same saved profile. Only accepted results may change it.
    const rows: Array<{
      name: string
      timing: 'skip' | 'none' | 'cancel'
      saved: number | null | 'unchanged'
    }> = [
      { name: 'a skipped timing keeps the saved timing', timing: 'skip', saved: 120 },
      { name: 'a failed timing saves no correction', timing: 'none', saved: null },
      { name: 'cancel restores the old settings and timing', timing: 'cancel', saved: 'unchanged' },
    ]
    for (const row of rows) {
      cleanup()
      window.localStorage.clear()
      harness = makeHarness()
      seedProfile(KEY, { gate: 0.006 }, 120)
      renderPanel()
      await act(async () => {})
      act(() => harness.detector.emitStarted(LABEL))
      await reachTiming()

      // Skipping timing goes straight to review; a timing run first needs Continue.
      if (row.timing === 'skip') {
        await tap('Skip')
      } else {
        await runTiming(null)
        await tap('Continue')
      }
      if (row.timing === 'cancel') {
        await tap('Cancel setup')
        expect(harness.detector.getSettings().gate, row.name).toBe(0.006)
        expect(harness.engine.getInputOffset(), row.name).toBe(120)
        expect(storedProfile(KEY), row.name).toMatchObject({ offsetMs: 120, settings: { gate: 0.006 } })
        continue
      }
      await tap('Save setup')
      // The gate from Soft is the one applied, and the saved timing follows the row.
      expect(storedProfile(KEY), row.name).toMatchObject({
        offsetMs: row.saved,
        settings: { gate: 0.0015 },
      })
      expect(harness.engine.getInputOffset(), row.name).toBe(row.saved)
    }

    // Setup opened before any input started. The profile Setup loads at its own start
    // is the one it must keep, not the defaults it had when it opened.
    cleanup()
    window.localStorage.clear()
    harness = makeHarness()
    seedProfile(KEY, { gate: 0.006 }, 120)
    renderPanel()
    await act(async () => {})
    await reachTiming()
    await tap('Skip')
    await tap('Save setup')
    expect(storedProfile(KEY)).toMatchObject({ offsetMs: 120, settings: { gate: 0.0015 } })
    expect(harness.engine.getInputOffset()).toBe(120)

    // Cancel after Quiet restores the saved gate and timing, not the defaults.
    cleanup()
    window.localStorage.clear()
    harness = makeHarness()
    seedProfile(KEY, { gate: 0.006 }, 120)
    renderPanel()
    await act(async () => {})
    await tap('Set up microphone')
    await tap('Start step')
    await tap('Cancel setup')
    expect(harness.detector.getSettings().gate).toBe(0.006)
    expect(harness.engine.getInputOffset()).toBe(120)
    // A slider move after cancelling must not overwrite the saved profile.
    fireEvent.change(screen.getByLabelText('Key-light sensitivity'), { target: { value: '0.35' } })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(storedProfile(KEY)).toMatchObject({ offsetMs: 120, settings: { gate: 0.006 } })

    // The previous input's timing must not be saved for this one.
    cleanup()
    window.localStorage.clear()
    harness = makeHarness()
    seedProfile('Other @ 48000 Hz', {}, 200)
    renderPanel()
    await act(async () => {})
    act(() => harness.detector.emitStarted('Other'))
    expect(harness.engine.getInputOffset()).toBe(200)
    await reachTiming()
    await tap('Skip')
    await tap('Save setup')
    expect(storedProfile(KEY)).toMatchObject({ offsetMs: null })
    expect(harness.engine.getInputOffset()).toBeNull()
  })

  it.each([
    ['cancel during setup', 'cancel'],
    ['finish', 'finish'],
    ['an error', 'error'],
    ['the page being hidden', 'hidden'],
    ['unmount', 'unmount'],
  ] as const)('releases only its own microphone run: %s', async (_name, how) => {
    const view = renderPanel()
    if (how === 'finish') {
      await reachTiming()
      await runTiming(null)
      await tap('Continue')
      await tap('Save setup')
    } else {
      await tap('Set up microphone')
      await tap('Start step')
      expect(harness.detector.stop).not.toHaveBeenCalled()
    }

    if (how === 'cancel') await tap('Cancel setup')
    if (how === 'error') act(() => vi.advanceTimersByTime(2000))
    if (how === 'hidden') {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      delete (document as unknown as Record<string, unknown>).visibilityState
    }
    if (how === 'unmount') view.unmount()
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)
    // Setup's stop may leave a key lit, so the panel clears the keys itself.
    expect(harness.engine.setDetected).toHaveBeenCalledWith(new Set())
  })

  it('releases only its own microphone run: Play takes over', async () => {
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')
    // Play starts the same detector: setup closes, and the microphone stays on.
    act(() => harness.detector.emitStarted(LABEL))
    expect(screen.getByRole('button', { name: 'Set up microphone' })).toBeTruthy()
    expect(harness.detector.stop).not.toHaveBeenCalled()
    // Play's keys are Play's to show: setup must not clear them.
    expect(harness.engine.setDetected).not.toHaveBeenCalled()
  })

  it('releases only its own microphone run: Play starts while setup has no mic', async () => {
    // Setup is open, but no step has started the microphone: Play must still close it.
    renderPanel()
    await tap('Set up microphone')
    act(() => harness.detector.emitStarted(LABEL))
    expect(screen.queryByRole('button', { name: 'Cancel setup' })).toBeNull()
    expect(harness.detector.stop).not.toHaveBeenCalled()
  })

  it('releases only its own microphone run: Play starts after the no-sound error', async () => {
    seedProfile('Other @ 48000 Hz', {}, 200)
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')
    act(() => vi.advanceTimersByTime(2000))
    expect(screen.getByRole('alert').textContent).toBe(NO_SOUND)
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)

    // Play starts on another input: setup closes, that input's timing is used, and
    // the microphone is not stopped a second time.
    act(() => harness.detector.emitStarted('Other'))
    expect(screen.queryByRole('button', { name: 'Cancel setup' })).toBeNull()
    expect(harness.engine.getInputOffset()).toBe(200)
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)
  })

  it('releases only its own microphone run: Play is running when setup opens', async () => {
    const view = renderPanel()
    await tap('Set up microphone')
    expect(screen.getByRole('button', { name: 'Cancel setup' })).toBeTruthy()
    // Play starts without the detector announcing it to the panel first.
    view.rerender(<MicSetupPanel {...harness.props} running />)
    expect(screen.queryByRole('button', { name: 'Cancel setup' })).toBeNull()
    expect(harness.engine.getInputOffset()).toBeNull()
    expect(harness.detector.stop).not.toHaveBeenCalled()
  })

  it('releases only its own microphone run: another song with no songId', async () => {
    // Built-in songs have no songId, so a change of song must be told by the song itself.
    type SongProp = PanelProps['song']
    const view = renderPanel({ song: { name: 'A' } as unknown as SongProp })
    await tap('Set up microphone')
    await tap('Start step')
    view.rerender(<MicSetupPanel {...harness.props} song={{ name: 'B' } as unknown as SongProp} />)
    expect(screen.queryByRole('button', { name: 'Cancel setup' })).toBeNull()
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)
  })

  it('releases only its own microphone run: the detector is interrupted', async () => {
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')
    const reason = 'Audio was interrupted. Press Play to start again.'
    act(() => {
      for (const cb of harness.detector.interrupted) cb(reason)
    })
    expect(screen.getByRole('alert').textContent).toBe(reason)
    await tap('Cancel setup')
    expect(harness.detector.stop).not.toHaveBeenCalled()
  })

  it('releases only its own microphone run: Listen starts', async () => {
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')
    act(() => {
      for (const cb of harness.statusSubs) cb({ demoPlaying: true })
    })
    expect(screen.queryByRole('button', { name: 'Cancel setup' })).toBeNull()
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)
  })

  it('releases only its own microphone run: a start that Play aborts', async () => {
    harness.detector.start.mockImplementationOnce(async () => {
      throw new DOMException('Start was cancelled.', 'AbortError')
    })
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')
    expect(screen.getByRole('button', { name: 'Set up microphone' })).toBeTruthy()
    expect(harness.detector.stop).not.toHaveBeenCalled()
  })

  it('releases only its own microphone run: permission arrives after cancel', async () => {
    let grant!: () => void
    harness.detector.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          grant = resolve
        })
    )
    renderPanel()
    await tap('Set up microphone')
    await tap('Start step')
    await tap('Cancel setup')
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)

    // The late grant changes nothing: setup is closed and the microphone was stopped.
    await act(async () => {
      grant()
    })
    expect(screen.getByRole('button', { name: 'Set up microphone' })).toBeTruthy()
    expect(harness.detector.stop).toHaveBeenCalledTimes(1)
  })

  it('starts and cancels timing safely', async () => {
    renderPanel()
    await reachTiming()
    const t0 = harness.clock.time

    // The tap resumes the clock before anything else, and the clicks start from the tap.
    fireEvent.click(screen.getByRole('button', { name: 'Start step' }))
    expect(harness.clock.resume).toHaveBeenCalled()
    const clicks = harness.clock.click.mock.calls as Array<[number, boolean]>
    expect(clicks).toHaveLength(8)
    clicks.forEach(([at], k) => expect(at).toBeCloseTo(t0 + 2 + k, 9))
    // Clicks 1 and 5 are accented.
    expect(clicks.map(([, accent]) => accent)).toEqual([true, false, false, false, true, false, false, false])

    // Clicks already scheduled cannot be cancelled, so Repeat is not offered while listening.
    expect(screen.queryByRole('button', { name: 'Repeat step' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeTruthy()

    // Cancelling in the middle schedules no more clicks, and saves nothing.
    await tap('Cancel setup')
    act(() => {
      vi.advanceTimersByTime(12000)
    })
    expect(harness.clock.click).toHaveBeenCalledTimes(8)
    expect(storedProfile(KEY)).toBeUndefined()

    // Once Timing has ended, Repeat is offered again.
    cleanup()
    harness = makeHarness()
    renderPanel()
    await reachTiming()
    await runTiming(null)
    expect(screen.getByRole('button', { name: 'Repeat step' })).toBeTruthy()
  })

  it('applies the correct profile before playing: a detector that loads late', async () => {
    // The first load (on mount) fails. Later loads succeed.
    cleanup()
    window.localStorage.clear()
    harness = makeHarness()
    seedProfile(KEY, {}, 120)
    const getDetector = vi
      .fn()
      .mockRejectedValueOnce(new Error('module failed'))
      .mockResolvedValue(harness.detector)
    renderPanel({ getDetector } as unknown as Partial<PanelProps>)
    await act(async () => {})

    await tap('Set up microphone')
    await tap('Start step')
    expect(harness.engine.getInputOffset()).toBe(120)

    // Play takes over the microphone: setup closes and never stops it.
    act(() => harness.detector.emitStarted(LABEL))
    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(screen.queryByRole('button', { name: 'Cancel setup' })).toBeNull()
    expect(harness.detector.stop).not.toHaveBeenCalled()
  })

  it('applies and saves detection settings', async () => {
    renderPanel()
    await act(async () => {})
    act(() => harness.detector.emitStarted(LABEL))

    fireEvent.change(screen.getByLabelText('Note sensitivity'), { target: { value: '0.65' } })
    expect(harness.detector.getSettings().onsetThreshold).toBe(0.65)
    expect(window.localStorage.getItem(PROFILES)).toBeNull()

    // One save after 500 ms with no more changes.
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(window.localStorage.getItem(PROFILES)).toBeNull()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(storedProfile(KEY)?.settings.onsetThreshold).toBe(0.65)

    // A change still waiting for its save, when the input starts again, is kept.
    fireEvent.change(screen.getByLabelText('Note sensitivity'), { target: { value: '0.7' } })
    act(() => harness.detector.emitStarted(LABEL))
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(harness.detector.getSettings().onsetThreshold).toBe(0.7)
    expect(storedProfile(KEY)?.settings.onsetThreshold).toBe(0.7)

    // A change that is still pending when the panel unmounts is saved then.
    const writes = vi.spyOn(window.localStorage, 'setItem')
    fireEvent.change(screen.getByLabelText('Silence gate'), { target: { value: '0.004' } })
    cleanup()
    expect(writes).toHaveBeenCalledTimes(1)
    expect(storedProfile(KEY)?.settings.gate).toBe(0.004)

    // One slider moved before the mic starts: the saved profile keeps its other values.
    cleanup()
    window.localStorage.clear()
    harness = makeHarness()
    seedProfile(KEY, { gate: 0.006, speed: 'accurate' }, 120)
    renderPanel()
    await act(async () => {})
    fireEvent.change(screen.getByLabelText('Note sensitivity'), { target: { value: '0.65' } })
    act(() => harness.detector.emitStarted(LABEL))
    expect(storedProfile(KEY)).toMatchObject({
      offsetMs: 120,
      settings: { onsetThreshold: 0.65, gate: 0.006, speed: 'accurate', frameThreshold: 0.3 },
    })
    expect(harness.detector.getSettings()).toMatchObject({ onsetThreshold: 0.65, gate: 0.006, speed: 'accurate' })
  })

  it('keeps reset and forget separate', async () => {
    seedProfile(KEY, { gate: 0.006, onsetThreshold: 0.9 }, 120)
    renderPanel()
    await act(async () => {})
    act(() => harness.detector.emitStarted(LABEL))

    // A saved value outside the slider's range is kept until the player moves that slider.
    expect(harness.detector.getSettings().onsetThreshold).toBe(0.9)
    expect(screen.getByText('0.90')).toBeTruthy()

    // Restore defaults resets detection and keeps timing.
    await tap('Restore defaults')
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(harness.detector.getSettings()).toEqual(DEFAULT_DETECTOR_SETTINGS)
    expect(harness.engine.getInputOffset()).toBe(120)
    expect(storedProfile(KEY)?.offsetMs).toBe(120)

    // Forget asks first. Keeping it changes nothing.
    await tap('Forget this microphone')
    await tap('Keep it')
    expect(storedProfile(KEY)).toBeDefined()

    // Confirmed: the profile goes, the settings are the defaults, and timing is off.
    await tap('Forget this microphone')
    await tap('Yes, forget it')
    expect(storedProfile(KEY)).toBeUndefined()
    expect(harness.engine.getInputOffset()).toBeNull()
    expect(harness.detector.getSettings()).toEqual(DEFAULT_DETECTOR_SETTINGS)

    // A change still waiting to be saved must not bring the forgotten profile back.
    fireEvent.change(screen.getByLabelText('Note sensitivity'), { target: { value: '0.7' } })
    await tap('Forget this microphone')
    await tap('Yes, forget it')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(storedProfile(KEY)).toBeUndefined()
  })

  it('still uses settings that cannot be saved', async () => {
    renderPanel()
    await reachTiming()
    await runTiming(50)
    await tap('Continue')
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Full.', 'QuotaExceededError')
    })
    await tap('Save setup')

    expect(screen.getByText(LOST)).toBeTruthy()
    expect(harness.detector.getSettings().gate).toBe(0.0015)
    expect(harness.engine.getInputOffset()).toBe(50)

    // The next Play starts the same input. The unsaved settings must still be used.
    act(() => harness.detector.emitStarted(LABEL))
    expect(harness.detector.getSettings().gate).toBe(0.0015)
    expect(harness.engine.getInputOffset()).toBe(50)
  })

  it('announces steps without flooding the page', async () => {
    let commits = 0
    render(
      <Profiler id="mic" onRender={() => (commits += 1)}>
        <MicSetupPanel {...harness.props} />
      </Profiler>
    )
    await tap('Set up microphone')
    await tap('Start step')
    const before = screen.getByRole('status').textContent

    // Two seconds of audio, a batch every 10 ms, with the level changing on every batch.
    // The meter may update 10 times a second, so there are some updates but at most 20.
    commits = 0
    for (let i = 0; i < 200; i++) feed(0.01, 0.1 + (i % 50) / 100, 0.3, 0.01)
    expect(commits).toBeGreaterThan(5)
    expect(commits).toBeLessThanOrEqual(20)
    expect(screen.getByRole('status').textContent).toBe(before)

    // Each new step moves focus to its heading.
    feed(1, 0)
    await tap('Continue')
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Soft notes' }))
  })
})
