import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { RunLog } from '../../../src/game/engine'
import type { Verdict, VerdictEntry } from '../../../src/game/judge'
import { ResultsPanel } from '../../../src/ui/panels/ResultsPanel'
import type { PanelProps } from '../../../src/ui/panels/types'
import type { Song } from '../../../src/songs/types'
import { testSong } from '../../helpers/song'

/** Calls back the run-end listeners that the panel registered, so tests can end runs. */
class FakeRunEngine {
  readonly listeners = new Set<(log: RunLog) => void>()
  onRunEnd(cb: (log: RunLog) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }
  end(log: RunLog): void {
    for (const cb of [...this.listeners]) cb(log)
  }
}

function entry(verdict: Verdict, beat: number, offsetMs: number | null = null): VerdictEntry {
  const noteId = verdict === 'extra' || verdict === 'unsure' ? null : `n${beat}`
  return { verdict, midi: 60, beat, noteId, offsetMs, lap: 0 }
}

function logOf(entries: VerdictEntry[], patch: Partial<RunLog> = {}): RunLog {
  return {
    mode: 'timed',
    entries,
    totalNotes: entries.length,
    laps: 1,
    timingReliable: false,
    completed: true,
    ...patch,
  }
}

/** Two 4/4 bars: bar 1 on beats 0 to 4, bar 2 on beats 4 to 8. */
function twoBarSong(): Song {
  return testSong(Array.from({ length: 8 }, (_, i) => ({ midi: 60, startBeat: i, beats: 1 })))
}

function setup(song: Song | null = twoBarSong(), running = false) {
  const engine = new FakeRunEngine()
  const practiseRange = vi.fn()
  const props = (s: Song | null, r = running) =>
    ({
      engine,
      clock: {},
      getDetector: vi.fn(),
      song: s,
      songId: null,
      running: r,
      reloadSong: vi.fn(async () => {}),
      practiseRange,
    }) as unknown as PanelProps
  const view = render(<ResultsPanel {...props(song)} />)
  return {
    engine,
    practiseRange,
    rerender: (s: Song | null, r = false) => view.rerender(<ResultsPanel {...props(s, r)} />),
    unmount: view.unmount,
  }
}

/** The number shown beside a label, such as Correct. */
function countOf(label: string): string | null {
  return screen.getByText(label).nextElementSibling?.textContent ?? null
}

describe('ResultsPanel', () => {
  it('shows results only for the current song', () => {
    const songA = twoBarSong()
    const songB = twoBarSong()
    const { engine, rerender } = setup(songA)
    act(() => engine.end(logOf([entry('hit', 0), entry('missed', 1)], { totalNotes: 2 })))
    expect(screen.getByRole('heading', { name: 'Results' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Accuracy 50%')

    // A new song drops the result, and returning to the first song does not bring it back.
    rerender(songB)
    expect(screen.queryByRole('region')).toBeNull()
    expect(screen.queryByRole('heading')).toBeNull()
    rerender(songA)
    expect(screen.queryByRole('heading')).toBeNull()

    // A partial run is shown for the song it was played on.
    act(() =>
      engine.end(logOf([entry('hit', 0)], { totalNotes: 2, completed: false }))
    )
    expect(screen.getByRole('heading', { name: 'Practice so far' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Accuracy 100%')

    // Hidden while playing, and a run with no entries shows nothing.
    rerender(songA, true)
    expect(screen.queryByRole('heading')).toBeNull()
    rerender(songA, false)
    act(() => engine.end(logOf([])))
    expect(screen.queryByRole('heading')).toBeNull()
  })

  it('does not claim uncalibrated timing', () => {
    const { engine } = setup()
    act(() =>
      engine.end(
        logOf([entry('hit', 0, 0), entry('early', 1, -200), entry('late', 2, 200)], {
          totalNotes: 3,
        })
      )
    )
    // Without calibration, early and late notes count as correct.
    expect(countOf('Correct')).toBe('3')
    expect(screen.queryByText('Early')).toBeNull()
    expect(screen.queryByText('Late')).toBeNull()
    expect(screen.queryByText(/Usually/)).toBeNull()
    expect(screen.queryByText(/Timing:/)).toBeNull()
    expect(screen.getByText('Set up the microphone to see early and late notes.')).toBeInTheDocument()
  })

  it('does not ask for calibration in Wait mode', () => {
    const { engine } = setup()
    act(() => engine.end(logOf([entry('hit', 0), entry('hit', 1)], { mode: 'wait', totalNotes: 2 })))
    expect(countOf('Correct')).toBe('2')
    expect(screen.queryByText(/Set up the microphone/)).toBeNull()
  })

  it('explains uncertainty without calling it wrong', () => {
    const { engine } = setup()
    act(() =>
      engine.end(
        logOf([entry('hit', 0), entry('unsure', 1), entry('unknown', 2), entry('extra', 3)], {
          totalNotes: 3,
        })
      )
    )
    expect(screen.getByText('1 uncertain sound was not counted.')).toBeInTheDocument()
    expect(screen.getByText('1 note could not be checked because audio was skipped.')).toBeInTheDocument()
    // The uncertain and skipped notes are not mistakes.
    expect(countOf('Missed')).toBe('0')
    expect(screen.getByRole('heading', { name: 'Results' })).toBeInTheDocument()
    expect(screen.getByText('No weak bars in this run.')).toBeInTheDocument()

    act(() =>
      engine.end(
        logOf([entry('unsure', 0), entry('unsure', 1), entry('unknown', 2), entry('unknown', 3), entry('hit', 4)], {
          totalNotes: 5,
        })
      )
    )
    expect(screen.getByText('2 uncertain sounds were not counted.')).toBeInTheDocument()
    expect(screen.getByText('2 notes could not be checked because audio was skipped.')).toBeInTheDocument()
  })

  it('starts weak-bar practice from the tap', () => {
    // Played order: bars 1 and 2, then the same numbers again as a repeat.
    const base = twoBarSong()
    const song: Song = {
      ...base,
      measures: [
        { number: '1', startBeat: 0, beats: 4 },
        { number: '2', startBeat: 4, beats: 4 },
        { number: '1', startBeat: 8, beats: 4 },
        { number: '2', startBeat: 12, beats: 4 },
      ],
    }
    const { engine, practiseRange } = setup(song)
    act(() =>
      engine.end(
        logOf([entry('missed', 1), entry('missed', 9), entry('missed', 13), entry('hit', 5)], {
          totalNotes: 4,
        })
      )
    )
    expect(screen.getByText('Bar 1: 0 of 1 correct')).toBeInTheDocument()
    expect(screen.getByText('Bar 1 (repeat): 0 of 1 correct')).toBeInTheDocument()
    expect(screen.getByText('Bar 2 (repeat): 0 of 1 correct')).toBeInTheDocument()

    const button = screen.getByRole('button', { name: 'Practise bar 1 (repeat)' })
    fireEvent.click(button)
    // The call happens inside the tap, before the handler returns.
    expect(practiseRange).toHaveBeenCalledTimes(1)
    expect(practiseRange).toHaveBeenCalledWith(8, 12)
    fireEvent.click(screen.getByRole('button', { name: 'Practise bar 1' }))
    expect(practiseRange).toHaveBeenLastCalledWith(0, 4)
  })

  it('names a bar without a number by its position', () => {
    const song: Song = {
      ...twoBarSong(),
      measures: [
        { number: '', startBeat: 0, beats: 4 },
        { number: '', startBeat: 4, beats: 4 },
      ],
    }
    const { engine, practiseRange } = setup(song)
    act(() => engine.end(logOf([entry('missed', 1), entry('missed', 5)])))
    expect(screen.getByText('Bar 1: 0 of 1 correct')).toBeInTheDocument()
    expect(screen.getByText('Bar 2: 0 of 1 correct')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Practise bar 2' }))
    expect(practiseRange).toHaveBeenCalledWith(4, 8)
  })

  it('shows extra notes in a bar with nothing judged', () => {
    const { engine, practiseRange } = setup()
    act(() =>
      engine.end(logOf([entry('extra', 5), entry('extra', 6), entry('hit', 0)], { totalNotes: 1 }))
    )
    expect(screen.getByText('Bar 2: 2 extra')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Practise bar 2' }))
    expect(practiseRange).toHaveBeenCalledWith(4, 8)
  })

  it('reports timing once calibrated', () => {
    const { engine } = setup()
    act(() =>
      engine.end(
        logOf([entry('hit', 0, 5), entry('late', 1, 40), entry('late', 2, 50), entry('early', 3, -30)], {
          totalNotes: 4,
          timingReliable: true,
        })
      )
    )
    expect(countOf('Correct')).toBe('1')
    expect(countOf('Early')).toBe('1')
    expect(countOf('Late')).toBe('2')
    // The median of 5, 40, 50 and -30 is (5 + 40) / 2 = 22.5, which rounds to 23.
    expect(screen.getByText('Usually 23 ms late')).toBeInTheDocument()
    expect(screen.queryByText(/Set up the microphone/)).toBeNull()
  })

  it('reports on the beat when the median is small', () => {
    const { engine } = setup()
    act(() =>
      engine.end(logOf([entry('hit', 0, 5), entry('hit', 1, -10)], { totalNotes: 2, timingReliable: true }))
    )
    expect(screen.getByText('Timing: on the beat')).toBeInTheDocument()
  })

  it('says when nothing could be scored', () => {
    const { engine } = setup()
    act(() => engine.end(logOf([entry('unknown', 0)], { totalNotes: 1 })))
    expect(screen.getByRole('status')).toHaveTextContent('Not enough notes to score')
    expect(screen.queryByText('No weak bars in this run.')).toBeNull()
  })

  it('unsubscribes from completed runs', () => {
    const { engine, unmount } = setup()
    expect(engine.listeners.size).toBe(1)
    unmount()
    expect(engine.listeners.size).toBe(0)
  })

  it('lists each weak bar once, with its own practice button', () => {
    const { engine } = setup()
    act(() => engine.end(logOf([entry('missed', 1)], { totalNotes: 1 })))
    const list = screen.getByRole('list')
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByRole('button', { name: 'Practise bar 1' })).toBeInTheDocument()
  })
})
