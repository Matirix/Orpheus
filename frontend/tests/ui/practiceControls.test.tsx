import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, render, screen, fireEvent, within, cleanup, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { GameEngine } from '../../src/game/engine'
import { createSong } from '../../src/songs/model'
import { loadVoice } from '../../src/playback/sampler'
import { json, songServer, stubFetch } from '../helpers/songServer'
import type { PracticeOption } from '../../src/game/practice'
import type { Mode } from '../../src/game/modes'
import {
  PracticeControls,
  type PracticeControlsProps,
} from '../../src/ui/controls/PracticeControls'

// The page tests need the microphone, the sound and the audio clock to be stand-ins.
const { setContext, contextResume, hold } = vi.hoisted(() => ({
  setContext: vi.fn(),
  contextResume: vi.fn(async () => {}),
  // While `on`, a detector start waits until its resolver is called.
  hold: { on: false, resolvers: [] as Array<() => void> },
}))
vi.mock('tone', () => ({ setContext }))
vi.mock('../../src/playback/sampler', () => ({ loadVoice: vi.fn() }))
vi.mock('../../src/audio/basic-pitch-detector', () => ({
  BasicPitchDetector: class {
    preload = async () => {}
    start = () =>
      hold.on ? new Promise<void>((resolve) => hold.resolvers.push(resolve)) : Promise.resolve()
    stop = () => {}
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

const ALL: PracticeOption = { key: 'all', label: 'All notes', selection: { kind: 'all' } }
const LEFT: PracticeOption = {
  key: 'hand:left',
  label: 'Left hand',
  selection: { kind: 'hand', hand: 'left' },
}
const RIGHT: PracticeOption = {
  key: 'hand:right',
  label: 'Right hand',
  selection: { kind: 'hand', hand: 'right' },
}

function props(overrides: Partial<PracticeControlsProps> = {}): PracticeControlsProps {
  return {
    options: [ALL, LEFT, RIGHT],
    selectedKey: 'all',
    otherNotes: 'show',
    mode: 'timed' as Mode,
    disabled: false,
    onSelect: vi.fn(),
    onOtherNotes: vi.fn(),
    ...overrides,
  }
}

function optionTexts(select: HTMLElement): string[] {
  return within(select).getAllByRole('option').map((o) => o.textContent ?? '')
}

describe('practice controls', () => {
  it('shows only valid practice choices', () => {
    // 1. A single option hides the Practise menu.
    const { unmount } = render(
      <PracticeControls {...props({ options: [ALL] })} />,
    )
    expect(screen.queryByLabelText(/Practise/i)).toBeNull()
    unmount()

    // 2. Whole-song practice lists the three choices and no Other notes menu.
    const whole = render(<PracticeControls {...props()} />)
    const practise = screen.getByLabelText(/Practise/i)
    expect(optionTexts(practise)).toEqual(['All notes', 'Left hand', 'Right hand'])
    expect(screen.queryByLabelText(/Other notes/i)).toBeNull()
    whole.unmount()

    // 3. Hand practice shows Other notes with its three choices in order.
    const hand = render(<PracticeControls {...props({ selectedKey: 'hand:left' })} />)
    const otherNotes = screen.getByLabelText(/Other notes/i)
    expect(optionTexts(otherNotes)).toEqual([
      'Show silently',
      'Hide',
      'Play along',
    ])
    hand.unmount()

    // 4. Play along in Timed mode is enabled and shows the headphones note.
    const timed = render(
      <PracticeControls {...props({ selectedKey: 'hand:left', otherNotes: 'play', mode: 'timed' })} />,
    )
    expect(
      screen.getByText('Use headphones so the microphone does not hear these notes.'),
    ).toBeInTheDocument()
    const playTimed = within(screen.getByLabelText(/Other notes/i)).getByRole('option', {
      name: /Play along/,
    }) as HTMLOptionElement
    expect(playTimed.disabled).toBe(false)
    timed.unmount()

    // 5. Play along in Wait mode is disabled and says why.
    render(
      <PracticeControls {...props({ selectedKey: 'hand:left', otherNotes: 'play', mode: 'wait' })} />,
    )
    const playWait = within(screen.getByLabelText(/Other notes/i)).getByRole('option', {
      name: /Play along/,
    }) as HTMLOptionElement
    expect(playWait.disabled).toBe(true)
    expect(screen.getByText(/Only available in Timed mode\./)).toBeInTheDocument()

    // 6. Changing the menus reports the chosen value once.
    cleanup()
    const onSelect = vi.fn()
    const onOtherNotes = vi.fn()
    render(
      <PracticeControls {...props({ selectedKey: 'hand:left', onSelect, onOtherNotes })} />,
    )
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:right' } })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith('hand:right')
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'hide' } })
    expect(onOtherNotes).toHaveBeenCalledTimes(1)
    expect(onOtherNotes).toHaveBeenCalledWith('hide')

    // 7. A run in progress disables the Practise menu.
    cleanup()
    render(<PracticeControls {...props({ disabled: true })} />)
    expect(screen.getByLabelText(/Practise/i)).toBeDisabled()
  })
})

// A two-hand song, saved in the library: the built-in songs have no hands, so no Practise menu.
const DUET = createSong({
  source: 'musicxml',
  bpm: 120,
  bpmTrusted: true,
  parts: [
    { name: 'Right', notes: [{ midi: 64, startBeat: 1, beats: 1, hand: 'right' }] },
    { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
  ],
})

function serveDuet(): void {
  stubFetch((input) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
    if (path === '/api/songs') {
      return json([{ id: 'duet', title: 'Duet', created: null, kind: 'song', draft: false }])
    }
    if (path === '/api/songs/duet') return json(DUET)
    return null
  }, songServer().handle)
}

async function openDuet(): Promise<void> {
  const select = screen.getByLabelText(/Song/i) as HTMLSelectElement
  await waitFor(() => expect(Array.from(select.options).some((o) => o.value === 'duet')).toBe(true))
  fireEvent.change(select, { target: { value: 'duet' } })
  await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Duet'))
  // The title changes at once; Play is enabled when the song has loaded.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
}

describe('practice on the page', () => {
  beforeEach(() => {
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    vi.stubGlobal(
      'AudioContext',
      class {
        currentTime = 0
        destination = {}
        resume = contextResume
      }
    )
    vi.mocked(loadVoice).mockReset()
    setContext.mockClear()
    contextResume.mockClear()
    hold.on = false
    hold.resolvers.length = 0
    serveDuet()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('continues without accompaniment', async () => {
    vi.mocked(loadVoice).mockRejectedValue(new Error('no samples'))
    render(<Orpheus />)
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'play' } })

    fireEvent.click(screen.getByRole('button', { name: 'Play' }))

    await waitFor(() =>
      expect(
        screen.getByText('Playing without the other notes because their sound could not be loaded.')
      ).toBeTruthy()
    )
    // Play still runs: the microphone part of the run is on
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()

    // The Tone context cannot attach: Play still starts, and the notice says why.
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    cleanup()
    setContext.mockImplementationOnce(() => {
      throw new Error('tone broke')
    })
    const startPlay = vi.spyOn(GameEngine.prototype, 'startPlay')
    render(<Orpheus />)
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'play' } })
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))

    await waitFor(() =>
      expect(
        screen.getByText('Playing without the other notes because their sound could not be loaded.')
      ).toBeTruthy()
    )
    expect(startPlay).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    startPlay.mockRestore()
    setContext.mockReset()
  })

  it('loads the accompaniment sound once', async () => {
    vi.mocked(loadVoice).mockResolvedValue({
      voice: { triggerAttackRelease: vi.fn(), releaseAll: vi.fn(), dispose: vi.fn() },
      sampled: true,
    })
    render(<Orpheus />)
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'play' } })

    for (let round = 0; round < 2; round++) {
      contextResume.mockClear()
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      // The audio resumes inside the tap, before the first await.
      expect(contextResume).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    }
    // The second Play reuses the voice, and Tone is attached to the context.
    expect(loadVoice).toHaveBeenCalledTimes(1)
    expect(setContext).toHaveBeenCalled()
  })

  it('stops a run that started before the page was redrawn', async () => {
    render(<Orpheus />)
    await openDuet()
    const start = GameEngine.prototype.startPlay
    const startPlay = vi.spyOn(GameEngine.prototype, 'startPlay').mockImplementation(function (
      this: GameEngine
    ) {
      start.call(this)
      // The run is on, but the page still has the status from before it. A plain click does not redraw first.
      if (startPlay.mock.calls.length === 1) screen.getByRole('button', { name: 'Stop' }).click()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(startPlay).toHaveBeenCalled())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(startPlay).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    startPlay.mockRestore()
  })

  it('does not let an old start change a new one', async () => {
    render(<Orpheus />)
    await openDuet()
    hold.on = true

    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(hold.resolvers).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(hold.resolvers).toHaveLength(2))

    // Only the first, cancelled start finishes.
    await act(async () => {
      hold.resolvers[0]?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()

    await act(async () => {
      hold.on = false
      hold.resolvers[1]?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  })

  it('turns accompaniment off for all notes', async () => {
    vi.mocked(loadVoice).mockResolvedValue({
      voice: { triggerAttackRelease: vi.fn(), releaseAll: vi.fn(), dispose: vi.fn() },
      sampled: true,
    })
    render(<Orpheus />)
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'play' } })
    expect(
      screen.getByText('Use headphones so the microphone does not hear these notes.')
    ).toBeTruthy()

    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'all' } })
    expect(
      screen.queryByText('Use headphones so the microphone does not hear these notes.')
    ).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
    expect(loadVoice).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  })

  it('cancels play while sound loads', async () => {
    vi.mocked(loadVoice).mockReturnValue(new Promise(() => {}))
    const startPlay = vi.spyOn(GameEngine.prototype, 'startPlay')
    render(<Orpheus />)
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'play' } })

    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(loadVoice).toHaveBeenCalledTimes(1))
    // Stop while the sound loads starts nothing
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(startPlay).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    startPlay.mockRestore()
  })

  it('resets choices for a new song', async () => {
    render(<Orpheus />)
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    expect(screen.getByLabelText(/Practise/i)).toHaveValue('hand:left')

    fireEvent.change(screen.getByLabelText(/Song/i), { target: { value: 'builtin:Ode to Joy' } })
    await openDuet()
    expect(screen.getByLabelText(/Practise/i)).toHaveValue('all')

    // Hide chosen for a hand does not survive a new song: the next hand shows its notes again.
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'hide' } })
    fireEvent.change(screen.getByLabelText(/Song/i), { target: { value: 'builtin:Ode to Joy' } })
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    expect(screen.getByLabelText(/Other notes/i)).toHaveDisplayValue('Show silently')
  })

  it('turns Play along off when Wait mode is chosen', async () => {
    render(<Orpheus />)
    await openDuet()
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.change(screen.getByLabelText(/Other notes/i), { target: { value: 'play' } })
    fireEvent.change(screen.getByLabelText(/Mode/i), { target: { value: 'wait' } })
    expect(screen.getByLabelText(/Other notes/i)).toHaveValue('show')
  })
})
