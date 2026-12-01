import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { LoopControls, type LoopControlsProps } from '../../src/ui/controls/LoopControls'
import { Orpheus } from '../../src/ui/Orpheus'
import { GameEngine } from '../../src/game/engine'
import { BUILTIN_SONGS } from '../../src/songs/builtin'
import type { Measure } from '../../src/songs/types'
import type { PanelProps } from '../../src/ui/panels/types'
import { songServer, stubFetch } from '../helpers/songServer'
import { library } from '../../src/songs/library'

// The page tests need the microphone, the sound and the clock to be stand-ins.
// The detector fake records every start and stop, so a test can count what the page did to the mic.
const env = vi.hoisted(() => ({
  starts: 0,
  stops: 0,
  active: false,
  panel: undefined as PanelProps | undefined,
}))
vi.mock('../../src/audio/basic-pitch-detector', () => ({
  BasicPitchDetector: class {
    preload = async () => {}
    start = async () => {
      env.starts++
      env.active = true
    }
    stop = () => {
      env.stops++
      env.active = false
    }
    dispose = () => {}
    onNotes = () => () => {}
    onEvent = () => () => {}
    onProgress = () => () => {}
    onLevel = () => () => {}
    onStarted = () => () => {}
    onInterrupted = () => () => {}
    setExpected = () => {}
    getDiagnostics = () => ({})
  },
}))
vi.mock('../../src/songs/musicxml', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/songs/musicxml')>()
  const { createSong } = await import('../../src/songs/model')
  return {
    ...real,
    // Notes on beats 0 and 8 only: bar 2 (beats 4 to 8) has nothing to score.
    parseMusicXML: () =>
      createSong({
        source: 'musicxml',
        bpm: 120,
        bpmTrusted: true,
        parts: [
          {
            name: 'Piano',
            notes: [
              { midi: 60, startBeat: 0, beats: 1 },
              { midi: 62, startBeat: 8, beats: 1 },
            ],
          },
        ],
      }),
  }
})
vi.mock('tone', () => ({ setContext: vi.fn() }))
vi.mock('../../src/playback/sampler', () => ({
  loadVoice: vi.fn(async () => ({
    voice: { triggerAttackRelease: vi.fn(), releaseAll: vi.fn(), dispose: vi.fn() },
    sampled: true,
  })),
}))
vi.mock('../../src/ui/panels/ResultsPanel', () => ({
  ResultsPanel: (props: PanelProps) => {
    env.panel = props
    return null
  },
}))

const MEASURES: Measure[] = [
  { number: '1', startBeat: 0, beats: 4 },
  { number: '2', startBeat: 4, beats: 4 },
  { number: '2', startBeat: 8, beats: 4 },
  { number: '', startBeat: 12, beats: 4 },
]

function props(overrides: Partial<LoopControlsProps> = {}): LoopControlsProps {
  return {
    measures: MEASURES,
    first: 0,
    last: 3,
    enabled: false,
    rampEnabled: false,
    disabled: false,
    error: '',
    onChange: vi.fn(),
    onEnabled: vi.fn(),
    onRamp: vi.fn(),
    ...overrides,
  }
}

describe('loop controls', () => {
  afterEach(() => {
    cleanup()
  })

  it('keeps loop controls valid', async () => {
    // 1. Labels: repeats get " (repeat)", an empty number shows its bar position.
    const labelled = render(<LoopControls {...props()} />)
    const from = screen.getByLabelText(/From bar/i) as HTMLSelectElement
    const options = within(from).getAllByRole('option') as HTMLOptionElement[]
    expect(options.map((o) => o.textContent)).toEqual(['1', '2', '2 (repeat)', '4'])
    expect(options.map((o) => o.value)).toEqual(['0', '1', '2', '3'])
    labelled.unmount()

    // 2. Invalid order: the other end follows the moved end.
    const onChange = vi.fn()
    render(<LoopControls {...props({ first: 0, last: 3, onChange })} />)
    fireEvent.change(screen.getByLabelText(/From bar/i), { target: { value: '3' } })
    expect(onChange).toHaveBeenLastCalledWith(3, 3)
    cleanup()

    const onChangeTo = vi.fn()
    render(<LoopControls {...props({ first: 2, last: 2, onChange: onChangeTo })} />)
    fireEvent.change(screen.getByLabelText(/To bar/i), { target: { value: '0' } })
    expect(onChangeTo).toHaveBeenLastCalledWith(0, 0)
    cleanup()

    const onChangeOk = vi.fn()
    render(<LoopControls {...props({ first: 0, last: 3, onChange: onChangeOk })} />)
    fireEvent.change(screen.getByLabelText(/From bar/i), { target: { value: '1' } })
    expect(onChangeOk).toHaveBeenLastCalledWith(1, 3)
    cleanup()

    // 3. No measures: nothing is rendered.
    const empty = render(<LoopControls {...props({ measures: [] })} />)
    expect(empty.container).toBeEmptyDOMElement()
    cleanup()

    // 4. Disabled: every control is disabled.
    render(<LoopControls {...props({ disabled: true })} />)
    expect(screen.getByLabelText(/From bar/i)).toBeDisabled()
    expect(screen.getByLabelText(/To bar/i)).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Loop' })).toBeDisabled()
    expect(screen.getByLabelText(/Speed up 5%/)).toBeDisabled()
    cleanup()

    // 5. Loop toggle reports the opposite state.
    const onEnabled = vi.fn()
    const { unmount } = render(<LoopControls {...props({ enabled: false, onEnabled })} />)
    const loop = screen.getByRole('button', { name: 'Loop' })
    expect(loop).toHaveAttribute('aria-pressed', 'false')
    expect(loop).toHaveClass('btn')
    fireEvent.click(loop)
    expect(onEnabled).toHaveBeenLastCalledWith(true)
    unmount()

    render(<LoopControls {...props({ enabled: true, onEnabled })} />)
    const on = screen.getByRole('button', { name: 'Loop' })
    expect(on).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(on)
    expect(onEnabled).toHaveBeenLastCalledWith(false)
    cleanup()

    // 6. Speed-up checkbox reports its new value and reflects rampEnabled.
    const onRamp = vi.fn()
    const { unmount: unmountRamp } = render(<LoopControls {...props({ onRamp })} />)
    const ramp = screen.getByLabelText(/Speed up 5% after 3 clean passes/) as HTMLInputElement
    expect(ramp.checked).toBe(false)
    fireEvent.click(ramp)
    expect(onRamp).toHaveBeenLastCalledWith(true)
    unmountRamp()

    render(<LoopControls {...props({ rampEnabled: true, onRamp })} />)
    expect((screen.getByLabelText(/Speed up 5%/) as HTMLInputElement).checked).toBe(true)
    cleanup()

    // 7. Error text is an alert only when non-empty.
    const { unmount: unmountError } = render(<LoopControls {...props({ error: '' })} />)
    expect(screen.queryByRole('alert')).toBeNull()
    unmountError()

    render(<LoopControls {...props({ error: 'Pick a loop' })} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Pick a loop')
    cleanup()

    // 8. On the page, a new song turns the loop and speed-up off and goes back to the first bars.
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    vi.stubGlobal(
      'AudioContext',
      class {
        currentTime = 0
        destination = {}
        resume = vi.fn(async () => {})
      }
    )
    stubFetch(songServer().handle)
    render(<Orpheus />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Loop' })).toBeEnabled())
    fireEvent.change(screen.getByLabelText(/From bar/i), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Loop' }))
    fireEvent.click(screen.getByLabelText(/Speed up 5%/))
    expect(screen.getByRole('button', { name: 'Loop' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText(/Speed up 5%/)).toBeChecked()

    fireEvent.change(screen.getByLabelText(/Song/i), { target: { value: 'builtin:Twinkle Twinkle' } })
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Twinkle Twinkle')
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    expect(screen.getByLabelText(/From bar/i)).toHaveValue('0')
    const bars = BUILTIN_SONGS['Twinkle Twinkle']?.measures.length ?? 0
    expect(screen.getByLabelText(/To bar/i)).toHaveValue(String(Math.min(3, bars - 1)))
    expect(screen.getByRole('button', { name: 'Loop' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByLabelText(/Speed up 5%/)).not.toBeChecked()
  })
})

describe('loop on the page', () => {
  let resumes = 0

  beforeEach(() => {
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    env.starts = 0
    env.stops = 0
    env.active = false
    resumes = 0
    vi.stubGlobal(
      'AudioContext',
      class {
        currentTime = 0
        destination = {}
        resume = vi.fn(async () => {
          resumes++
        })
      }
    )
    stubFetch(songServer().handle)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('starts a weak-bar loop from the tap', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.panel).toBeTruthy())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    // Wait mode first: the weak-bar loop still runs in Timed mode.
    fireEvent.change(screen.getByLabelText(/Mode/i), { target: { value: 'wait' } })
    const startPlay = vi.spyOn(GameEngine.prototype, 'startPlay')
    const setMode = vi.spyOn(GameEngine.prototype, 'setMode')

    // bar 2 of the built-in song: beats 4 to 8
    act(() => {
      env.panel?.practiseRange(4, 8)
      // Timed mode is set before the call returns, not on a later render.
      expect(setMode).toHaveBeenCalledWith('timed')
    })
    // audio resumes before the call returns, inside the tap
    expect(resumes).toBeGreaterThan(0)
    await waitFor(() => expect(startPlay).toHaveBeenCalledTimes(1))
    expect(screen.getByLabelText(/Mode/i)).toHaveValue('timed')
    setMode.mockRestore()

    expect(screen.getByLabelText(/From bar/i)).toHaveValue('1')
    expect(screen.getByLabelText(/To bar/i)).toHaveValue('1')
    expect(screen.getByRole('button', { name: 'Loop' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    startPlay.mockRestore()
  })

  it('calling practiseRange during a run leaves the mic active and starts exactly one new run', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.panel).toBeTruthy())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
    await waitFor(() => expect(env.active).toBe(true))
    const startPlay = vi.spyOn(GameEngine.prototype, 'startPlay')
    const startsBefore = env.starts

    act(() => {
      env.panel?.practiseRange(0, 4)
    })
    await waitFor(() => expect(startPlay).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(env.starts).toBe(startsBefore + 1))
    // the old run's stop did not switch off the new run's microphone
    expect(env.active).toBe(true)
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()

    // The same range again: exactly one more run, and the microphone stays on.
    const startsAfterFirst = env.starts
    act(() => {
      env.panel?.practiseRange(0, 4)
    })
    await waitFor(() => expect(startPlay).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(env.starts).toBe(startsAfterFirst + 1))
    expect(env.active).toBe(true)
    startPlay.mockRestore()
  })

  it('ignores an invalid range during a run', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(env.panel).toBeTruthy())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(env.active).toBe(true))
    const startsBefore = env.starts

    // Past the end of the song: nothing may stop or restart the run.
    await act(async () => {
      env.panel?.practiseRange(0, 400)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(env.active).toBe(true)
    expect(env.starts).toBe(startsBefore)
  })

  it('releases the microphone when a practised loop has nothing to score', async () => {
    const server = songServer()
    stubFetch(server.handle)
    library.invalidate('song1')
    await server.handle('/api/scores?title=Sparse', { method: 'POST', body: '<score-partwise/>' })
    render(<Orpheus />)
    await waitFor(() => expect(env.panel).toBeTruthy())
    await waitFor(() => {
      const option = Array.from(
        (screen.getByLabelText(/Song/i) as HTMLSelectElement).options
      ).find((o) => o.textContent === 'Sparse')
      if (!option) throw new Error('Sparse is not listed yet')
      fireEvent.change(screen.getByLabelText(/Song/i), { target: { value: option.value } })
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())

    // Bar 2 has no notes, so the loop starts no run.
    act(() => {
      env.panel?.practiseRange(4, 8)
    })
    await waitFor(() => expect(screen.getByText('No notes to play.')).toBeTruthy())
    await waitFor(() => expect(env.active).toBe(false))
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
  })

})
