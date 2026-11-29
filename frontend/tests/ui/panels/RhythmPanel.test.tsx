import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRhythm, reanalyze, saveRhythm } from '../../../src/api/rhythm'
import type { RhythmCorrections, RhythmInfo, RhythmNote } from '../../../src/api/rhythm'
import { RhythmPanel } from '../../../src/ui/panels/RhythmPanel'
import type { PanelProps } from '../../../src/ui/panels/types'
import { testSong } from '../../helpers/song'

vi.mock('../../../src/api/rhythm', () => ({
  getRhythm: vi.fn(),
  saveRhythm: vi.fn(),
  reanalyze: vi.fn(),
}))

const DEFAULTS: RhythmCorrections = { tempo_factor: 1, downbeat_shift: 0, meter: null, grid: 'auto', hands: {} }

// Bar 1 has one note, bar 2 has two, bar 3 has the note the tests change.
const NOTES: RhythmNote[] = [
  { id: 'n0', midi: 48, bar: 0, beat: 0, hand: 'left' },
  { id: 'n1', midi: 72, bar: 1, beat: 0.5, hand: 'right' },
  { id: 'n5', midi: 60, bar: 2, beat: 1, hand: 'right' }, // "C4, beat 2" in bar 3
]

const CONFIRM = 'Download this song again and find its beats? Your transcription will not change.'

function makeInfo(patch: Partial<RhythmInfo> = {}): RhythmInfo {
  return {
    version: 1,
    source: 'beat_this',
    bpm: 120,
    meter: { numerator: 4, denominator: 4 },
    meter_confident: true,
    fifths: 0,
    dropped_duplicates: 0,
    corrections: DEFAULTS,
    notes: NOTES,
    ...patch,
  }
}

function transcription() {
  return { ...testSong([], 120), source: 'transcription' as const }
}

/** The panel reads only these fields; the audio objects it is given are not used here. */
function panelProps(
  songId: string | null,
  patch: Partial<Pick<PanelProps, 'song' | 'running' | 'reloadSong'>> = {}
): PanelProps {
  return {
    songId,
    song: transcription(),
    running: false,
    reloadSong: vi.fn(async () => {}),
    ...patch,
  } as unknown as PanelProps
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const apply = () => screen.getByRole('button', { name: 'Apply' })

describe('RhythmPanel', () => {
  beforeEach(() => {
    vi.mocked(getRhythm).mockReset()
    vi.mocked(saveRhythm).mockReset()
    vi.mocked(reanalyze).mockReset()
  })

  it('edits every correction', async () => {
    vi.mocked(getRhythm).mockResolvedValue(makeInfo())
    vi.mocked(saveRhythm).mockImplementation(async (_id, corrections) => makeInfo({ corrections }))
    const props = panelProps('a')
    const { rerender } = render(<RhythmPanel {...props} />)
    await screen.findByText('About 120 BPM, 4/4')

    fireEvent.change(screen.getByLabelText('Tempo'), { target: { value: '2' } })

    // Simple time: a bar line moves one beat, modulo the numerator.
    fireEvent.click(screen.getByRole('button', { name: 'Move bar line' }))
    expect(screen.getByText('Bar line offset: 1 of 4 beats')).toBeInTheDocument()

    // Compound time: the bar has numerator / 3 dotted beats, and the rhythm control is disabled.
    fireEvent.change(screen.getByLabelText('Time signature'), { target: { value: '6/8' } })
    expect(screen.getByText('Bar line offset: 0 of 2 beats')).toBeInTheDocument()
    expect(screen.getByLabelText('Rhythm')).toBeDisabled()
    expect(screen.getByText('Compound time already divides each beat into three.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Move bar line' }))
    expect(screen.getByText('Bar line offset: 1 of 2 beats')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Move bar line' }))
    expect(screen.getByText('Bar line offset: 0 of 2 beats')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Move bar line' }))

    // A new time signature resets the bar line, and 3/4 counts three beats.
    fireEvent.change(screen.getByLabelText('Time signature'), { target: { value: '3/4' } })
    expect(screen.getByText('Bar line offset: 0 of 3 beats')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Move bar line' }))
    expect(screen.getByText('Bar line offset: 1 of 3 beats')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Rhythm'), { target: { value: 'straight' } })
    fireEvent.change(screen.getByLabelText('Time signature'), { target: { value: 'detect' } })
    expect(screen.getByText('Bar line offset: 0 of 4 beats')).toBeInTheDocument()

    // Bars are numbered from 1. Only the chosen bar's notes are listed.
    fireEvent.change(screen.getByLabelText('Bar'), { target: { value: '3' } })
    expect(screen.queryByRole('button', { name: 'C5, beat 1.5: right hand' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'C4, beat 2: right hand' }))
    expect(screen.getByRole('button', { name: 'C4, beat 2: left hand' })).toBeInTheDocument()

    fireEvent.click(apply())
    await waitFor(() => expect(props.reloadSong).toHaveBeenCalledTimes(1))
    expect(saveRhythm).toHaveBeenCalledTimes(1)
    expect(saveRhythm).toHaveBeenCalledWith('a', {
      tempo_factor: 2,
      downbeat_shift: 0,
      meter: null,
      grid: 'straight',
      hands: { n5: 'left' },
    })
    expect(props.reloadSong).toHaveBeenCalledTimes(1)

    // While playing, nothing can be changed.
    rerender(<RhythmPanel {...panelProps('a', { reloadSong: props.reloadSong, running: true })} />)
    expect(screen.getByLabelText('Tempo')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move bar line' })).toBeDisabled()
    expect(screen.getByText('Stop playing before changing the score.')).toBeInTheDocument()
  })

  it('keeps unsaved fixes when saving fails', async () => {
    vi.mocked(getRhythm).mockResolvedValue(makeInfo({ corrections: { ...DEFAULTS, tempo_factor: 0.5, grid: 'triplet' } }))
    vi.mocked(saveRhythm).mockRejectedValueOnce(new Error('The score could not be built.'))
    const props = panelProps('a')
    render(<RhythmPanel {...props} />)
    await screen.findByText('About 120 BPM, 4/4')

    fireEvent.change(screen.getByLabelText('Tempo'), { target: { value: '2' } })
    fireEvent.click(apply())

    expect(await screen.findByRole('alert')).toHaveTextContent('The score could not be built.')
    expect(screen.getByLabelText('Tempo')).toHaveValue('2')
    expect(apply()).toBeEnabled()
    expect(props.reloadSong).not.toHaveBeenCalled()

    // Undo changes goes back to the saved values.
    fireEvent.click(screen.getByRole('button', { name: 'Undo changes' }))
    expect(screen.getByLabelText('Tempo')).toHaveValue('0.5')
    expect(screen.getByLabelText('Rhythm')).toHaveValue('triplet')
    expect(apply()).toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()

    // Reset fixes sets the defaults in the copy but does not save them.
    fireEvent.click(screen.getByRole('button', { name: 'Reset fixes' }))
    expect(screen.getByLabelText('Tempo')).toHaveValue('1')
    expect(screen.getByLabelText('Rhythm')).toHaveValue('auto')
    expect(apply()).toBeEnabled()
    expect(saveRhythm).toHaveBeenCalledTimes(1)
  })

  it('ignores results for another song', async () => {
    const loadA = deferred<RhythmInfo | null>()
    vi.mocked(getRhythm)
      .mockReturnValueOnce(loadA.promise)
      .mockImplementation(async (id) => makeInfo({ bpm: id === 'a' ? 60 : 90 }))
    const reloadSong = vi.fn(async () => {})
    const { rerender } = render(<RhythmPanel {...panelProps('a', { reloadSong })} />)

    // A load for song a finishes after song b is selected.
    rerender(<RhythmPanel {...panelProps('b', { reloadSong })} />)
    await screen.findByText('About 90 BPM, 4/4')
    await act(async () => {
      loadA.resolve(makeInfo({ bpm: 60 }))
    })
    expect(screen.getByText('About 90 BPM, 4/4')).toBeInTheDocument()
    expect(screen.queryByText('About 60 BPM, 4/4')).toBeNull()

    // A save for song a finishes after song b is selected: song b is not reloaded.
    const save = deferred<RhythmInfo>()
    vi.mocked(saveRhythm).mockReturnValueOnce(save.promise)
    rerender(<RhythmPanel {...panelProps('a', { reloadSong })} />)
    await screen.findByText('About 60 BPM, 4/4')
    fireEvent.change(screen.getByLabelText('Tempo'), { target: { value: '2' } })
    fireEvent.click(apply())
    rerender(<RhythmPanel {...panelProps('b', { reloadSong })} />)
    await screen.findByText('About 90 BPM, 4/4')
    await act(async () => {
      save.resolve(makeInfo({ bpm: 60, corrections: { ...DEFAULTS, tempo_factor: 2 } }))
    })
    expect(saveRhythm).toHaveBeenCalledWith('a', expect.objectContaining({ tempo_factor: 2 }))
    expect(reloadSong).not.toHaveBeenCalled()
    expect(screen.getByText('About 90 BPM, 4/4')).toBeInTheDocument()

    // An analysis for song a finishes after song b is selected: nothing is fetched or reloaded.
    const gate = deferred<void>()
    vi.mocked(reanalyze).mockReturnValueOnce(gate.promise)
    rerender(<RhythmPanel {...panelProps('a', { reloadSong })} />)
    await screen.findByText('About 60 BPM, 4/4')
    fireEvent.click(screen.getByRole('button', { name: 'Analyse again' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    rerender(<RhythmPanel {...panelProps('b', { reloadSong })} />)
    await screen.findByText('About 90 BPM, 4/4')
    const fetches = vi.mocked(getRhythm).mock.calls.length
    await act(async () => {
      gate.resolve()
    })
    expect(vi.mocked(getRhythm).mock.calls.length).toBe(fetches)
    expect(reloadSong).not.toHaveBeenCalled()
  })

  it('separates saving from reloading', async () => {
    vi.mocked(getRhythm).mockResolvedValue(makeInfo())
    vi.mocked(saveRhythm).mockImplementation(async (_id, corrections) => makeInfo({ corrections }))
    const reloadSong = vi.fn(async () => {
      throw new Error('reload failed')
    })
    render(<RhythmPanel {...panelProps('a', { reloadSong })} />)
    await screen.findByText('About 120 BPM, 4/4')

    fireEvent.change(screen.getByLabelText('Tempo'), { target: { value: '2' } })
    fireEvent.click(apply())

    expect(
      await screen.findByText('The fixes were saved, but the score did not reload. Select the song again.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(saveRhythm).toHaveBeenCalledTimes(1)
    expect(reloadSong).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Tempo')).toHaveValue('2')
    expect(apply()).toBeDisabled()
  })

  it('confirms and reports reanalysis', async () => {
    const gate = deferred<void>()
    vi.mocked(getRhythm).mockResolvedValueOnce(null).mockResolvedValueOnce(makeInfo({ bpm: 100 }))
    vi.mocked(reanalyze).mockImplementation(async (_id, onProgress) => {
      onProgress('Downloading audio...')
      await gate.promise
    })
    const reloadSong = vi.fn(async () => {})

    // While playing, a song that has no beats is not fetched and offers no action.
    const { rerender } = render(<RhythmPanel {...panelProps('a', { reloadSong, running: true })} />)
    expect(getRhythm).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Analyse rhythm' })).toBeNull()

    rerender(<RhythmPanel {...panelProps('a', { reloadSong, running: false })} />)
    await screen.findByRole('button', { name: 'Analyse rhythm' })
    expect(getRhythm).toHaveBeenCalledTimes(1)

    rerender(<RhythmPanel {...panelProps('a', { reloadSong, running: true })} />)
    expect(screen.getByRole('button', { name: 'Analyse rhythm' })).toBeDisabled()
    rerender(<RhythmPanel {...panelProps('a', { reloadSong, running: false })} />)

    // Cancel changes nothing; Confirm starts the analysis and shows its progress.
    fireEvent.click(screen.getByRole('button', { name: 'Analyse rhythm' }))
    expect(screen.getByText(CONFIRM)).toBeInTheDocument()
    rerender(<RhythmPanel {...panelProps('a', { reloadSong, running: true })} />)
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(reanalyze).not.toHaveBeenCalled()
    rerender(<RhythmPanel {...panelProps('a', { reloadSong, running: false })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(CONFIRM)).toBeNull()
    expect(reanalyze).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Analyse rhythm' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(reanalyze).toHaveBeenCalledWith('a', expect.any(Function))
    expect(await screen.findByRole('status')).toHaveTextContent('Downloading audio...')

    await act(async () => {
      gate.resolve()
    })
    await screen.findByText('About 100 BPM, 4/4')
    expect(reloadSong).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('status')).toBeNull()
  })
  it('blocks reanalysis during a save or with unsaved fixes', async () => {
    vi.mocked(getRhythm).mockResolvedValue(makeInfo())
    const save = deferred<RhythmInfo>()
    vi.mocked(saveRhythm).mockReturnValueOnce(save.promise)
    const reloadSong = vi.fn(async () => {})
    render(<RhythmPanel {...panelProps('a', { reloadSong })} />)
    await screen.findByText('About 120 BPM, 4/4')

    fireEvent.click(screen.getByRole('button', { name: 'Analyse again' }))
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled()

    fireEvent.change(screen.getByLabelText('Tempo'), { target: { value: '2' } })
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled()
    expect(screen.getByText('Apply or undo your fixes before analysing again.')).toBeInTheDocument()

    fireEvent.click(apply())
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled()
    expect(screen.getByLabelText('Tempo')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(reanalyze).not.toHaveBeenCalled()

    await act(async () => {
      save.resolve(makeInfo({ corrections: { ...DEFAULTS, tempo_factor: 2 } }))
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled())
    expect(reanalyze).not.toHaveBeenCalled()
  })
  it('removes a hand change when it is undone', async () => {
    vi.mocked(getRhythm).mockResolvedValue(
      makeInfo({
        corrections: { ...DEFAULTS, hands: { n5: 'left' } },
        notes: NOTES.map((note) => (note.id === 'n5' ? { ...note, hand: 'left' as const } : note)),
      })
    )
    render(<RhythmPanel {...panelProps('a')} />)
    await screen.findByText('About 120 BPM, 4/4')

    // n0 has no saved change: two clicks put it back, so Apply has nothing to save.
    fireEvent.click(screen.getByRole('button', { name: 'C3, beat 1: left hand' }))
    fireEvent.click(screen.getByRole('button', { name: 'C3, beat 1: right hand' }))
    expect(apply()).toBeDisabled()

    // n5 has a saved change to left: two clicks restore it, so Apply is still disabled.
    fireEvent.click(screen.getByRole('button', { name: 'Next bar' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next bar' }))
    fireEvent.click(screen.getByRole('button', { name: 'C4, beat 2: left hand' }))
    fireEvent.click(screen.getByRole('button', { name: 'C4, beat 2: right hand' }))
    expect(apply()).toBeDisabled()
  })
  it('lets the bar number be retyped', async () => {
    const notes: RhythmNote[] = Array.from({ length: 30 }, (_, i) => ({
      id: `b${i}`,
      midi: 60,
      bar: i,
      beat: 0,
      hand: 'right' as const,
    }))
    vi.mocked(getRhythm).mockResolvedValue(makeInfo({ notes }))
    render(<RhythmPanel {...panelProps('a')} />)
    await screen.findByText('About 120 BPM, 4/4')
    const bar = screen.getByLabelText('Bar')

    fireEvent.change(bar, { target: { value: '' } })
    expect(bar).toHaveValue(null)

    fireEvent.change(bar, { target: { value: '25' } })
    fireEvent.blur(bar)
    expect(bar).toHaveValue(25)

    fireEvent.click(screen.getByRole('button', { name: 'Next bar' }))
    expect(screen.getByLabelText('Bar')).toHaveValue(26)
  })
  it('enables the rhythm control after choosing Detect', async () => {
    const sixEight = { numerator: 6, denominator: 8 }
    vi.mocked(getRhythm).mockResolvedValue(
      makeInfo({ meter: sixEight, corrections: { ...DEFAULTS, meter: sixEight } })
    )
    render(<RhythmPanel {...panelProps('a')} />)
    await screen.findByText('About 120 BPM, 6/8')
    expect(screen.getByLabelText('Rhythm')).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Time signature'), { target: { value: 'detect' } })

    expect(screen.getByLabelText('Rhythm')).toBeEnabled()
  })
  it('keeps the score in step when loading new beats fails', async () => {
    vi.mocked(getRhythm)
      .mockResolvedValueOnce(makeInfo())
      .mockRejectedValueOnce(new Error('The beats could not be read.'))
    vi.mocked(reanalyze).mockResolvedValue(undefined)
    const reloadSong = vi.fn(async () => {})
    render(<RhythmPanel {...panelProps('a', { reloadSong })} />)
    await screen.findByText('About 120 BPM, 4/4')

    fireEvent.click(screen.getByRole('button', { name: 'Analyse again' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(reloadSong).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('shows a failed reload after the first analysis', async () => {
    vi.mocked(getRhythm).mockResolvedValueOnce(null).mockResolvedValueOnce(makeInfo())
    vi.mocked(reanalyze).mockResolvedValue(undefined)
    const reloadSong = vi.fn(async () => {
      throw new Error('reload failed')
    })
    render(<RhythmPanel {...panelProps('a', { reloadSong })} />)
    await screen.findByRole('button', { name: 'Analyse rhythm' })

    fireEvent.click(screen.getByRole('button', { name: 'Analyse rhythm' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    const notice = await screen.findByText(
      'The new beats were saved, but the score did not reload. Select the song again.'
    )
    expect(notice.closest('details')).toBeNull()
  })
})
