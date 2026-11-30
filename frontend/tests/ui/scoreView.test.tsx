import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { StrictMode } from 'react'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { library } from '../../src/songs/library'
import { GameEngine } from '../../src/game/engine'
import type { Song } from '../../src/songs/types'
import { songServer, stubFetch } from '../helpers/songServer'
import { testSong } from '../helpers/song'

// A stand-in for the Verovio view: it records what the page asks of it.
const fake = vi.hoisted(() => {
  interface Hold {
    resolve(): void
    reject(err: Error): void
  }
  class FakeScoreView {
    static zooms: number[] = []
    static resets = 0
    static clears = 0
    /** When true, loads wait in `holds` for the test to settle them. */
    static hold = false
    static holds: Hold[] = []
    mount(): void {}
    unmount(): void {}
    update(): void {}
    setNoteState(): void {}
    resetStates(): void {
      FakeScoreView.resets++
    }
    clear(): void {
      FakeScoreView.clears++
    }
    setZoom(percent: number): Promise<void> {
      FakeScoreView.zooms.push(percent)
      return Promise.resolve()
    }
    load(song: Song): Promise<void> {
      if (song.notation?.xml.includes('bad')) return Promise.reject(new Error('Verovio failed'))
      if (!FakeScoreView.hold) return Promise.resolve()
      return new Promise<void>((resolve, reject) => {
        FakeScoreView.holds.push({ resolve, reject })
      })
    }
  }
  return { FakeScoreView }
})

vi.mock('../../src/render/score-view', () => ({ ScoreView: fake.FakeScoreView }))

const WARNING = 'Da capo and coda jumps are not played.'
const PLAIN = '<score-partwise>plain</score-partwise>'
const WARNED = '<score-partwise>warn</score-partwise>'
const BROKEN = '<score-partwise>bad</score-partwise>'

// The parser is not what these tests check, so it returns a song with the notation and warnings the test names.
vi.mock('../../src/songs/musicxml', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/songs/musicxml')>()
  return {
    ...real,
    parseMusicXML: (text: string): Song => ({
      ...testSong([{ midi: 60, startBeat: 0, beats: 1 }]),
      source: 'musicxml',
      notation: { xml: text },
      warnings: text.includes('warn') ? [WARNING, WARNING] : [],
    }),
  }
})

function optionFor(name: string): HTMLOptionElement {
  const select = screen.getByLabelText(/Song/i) as HTMLSelectElement
  const option = Array.from(select.options).find((o) => o.textContent === name)
  if (!option) throw new Error(`no song named ${name}`)
  return option
}

/** Picks a song by its menu name. The menu fills in after the list has loaded, so this waits for it. */
async function choose(name: string): Promise<void> {
  const select = screen.getByLabelText(/Song/i) as HTMLSelectElement
  let value = ''
  await waitFor(() => {
    value = optionFor(name).value
  })
  fireEvent.change(select, { target: { value } })
}

function staffCanvas(container: HTMLElement): HTMLElement {
  const canvas = container.querySelector('canvas.staff-canvas')
  if (!(canvas instanceof HTMLElement)) throw new Error('no staff canvas')
  return canvas
}

function scoreHost(container: HTMLElement): HTMLElement {
  const host = container.querySelector('.score-host')
  if (!(host instanceof HTMLElement)) throw new Error('no score host')
  return host
}

describe('the score in the page', () => {
  beforeEach(() => {
    window.localStorage.clear()
    for (const id of ['song1', 'song2', 'song3']) library.invalidate(id)
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    fake.FakeScoreView.zooms = []
    fake.FakeScoreView.resets = 0
    fake.FakeScoreView.clears = 0
    fake.FakeScoreView.hold = false
    fake.FakeScoreView.holds = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function serveSongs(): ReturnType<typeof songServer> {
    const server = songServer()
    stubFetch(server.handle)
    return server
  }

  it('chooses notation or the simple staff', async () => {
    const server = serveSongs()
    server.handle('/api/scores?title=Plain', { method: 'POST', body: PLAIN })
    // What the engine is given decides what is drawn: the view for notation, nothing for the staff.
    const attach = vi.spyOn(GameEngine.prototype, 'setScoreView')
    const { container } = render(<Orpheus />)
    // The built-in song has no notation, so the staff is shown.
    expect(staffCanvas(container).hidden).toBe(false)
    expect(scoreHost(container).hidden).toBe(true)
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull()

    await choose('Plain')
    await waitFor(() => expect(scoreHost(container).hidden).toBe(false))
    expect(staffCanvas(container).hidden).toBe(true)
    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeTruthy()
    expect(fake.FakeScoreView.resets).toBe(1)
    expect(attach.mock.lastCall?.[0]).toBeInstanceOf(fake.FakeScoreView)

    const builtin = Array.from((screen.getByLabelText(/Song/i) as HTMLSelectElement).options).find(
      (o) => o.value.startsWith('builtin:')
    )
    if (!builtin) throw new Error('no built-in song')
    fireEvent.change(screen.getByLabelText(/Song/i), { target: { value: builtin.value } })
    await waitFor(() => expect(staffCanvas(container).hidden).toBe(false))
    expect(scoreHost(container).hidden).toBe(true)
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull()
    expect(fake.FakeScoreView.clears).toBeGreaterThan(0)
    expect(attach.mock.lastCall?.[0]).toBeNull()
    attach.mockRestore()
  })

  it('falls back without blocking practice', async () => {
    const server = serveSongs()
    server.handle('/api/scores?title=Broken', { method: 'POST', body: BROKEN })
    const { container } = render(<Orpheus />)
    await choose('Broken')
    expect(
      await screen.findByText(
        'The full score could not be shown, so the simple staff is being used.'
      )
    ).toBeTruthy()
    expect(staffCanvas(container).hidden).toBe(false)
    expect(scoreHost(container).hidden).toBe(true)
    expect((screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  })

  it('ignores a score for the previous song', async () => {
    const server = serveSongs()
    server.handle('/api/scores?title=Plain', { method: 'POST', body: PLAIN })
    server.handle('/api/scores?title=Warned', { method: 'POST', body: WARNED })
    fake.FakeScoreView.hold = true
    const { container } = render(
      <StrictMode>
        <Orpheus />
      </StrictMode>
    )
    await choose('Plain')
    await waitFor(() => expect(fake.FakeScoreView.holds.length).toBe(1))
    await choose('Warned')
    await waitFor(() => expect(fake.FakeScoreView.holds.length).toBe(2))
    const [first, second] = fake.FakeScoreView.holds
    if (!first || !second) throw new Error('two loads expected')

    // The newer song finishes first and is the one that is attached.
    await act(async () => second.resolve())
    await waitFor(() => expect(scoreHost(container).hidden).toBe(false))
    const resets = fake.FakeScoreView.resets
    // The older song finishes last: it must not attach its score or change the page.
    await act(async () => first.resolve())
    expect(fake.FakeScoreView.resets).toBe(resets)
    expect(scoreHost(container).hidden).toBe(false)
    expect(screen.queryByText('Loading score...')).toBeNull()
  })

  it('restores zoom and shows score warnings', async () => {
    window.localStorage.setItem('orpheus.scoreZoom.v1', '60')
    const server = serveSongs()
    server.addDraft('Drafted', WARNED)
    render(<Orpheus />)
    // The saved zoom is applied to the view when the page starts.
    expect(fake.FakeScoreView.zooms).toEqual([60])

    await choose('Drafted (draft)')
    expect(await screen.findByText('Draft score: check the rhythm before practising.')).toBeTruthy()
    // Two identical warnings are shown once.
    expect(screen.getAllByText(WARNING)).toHaveLength(1)

    // The buttons appear once the score is attached, which is after the draft note.
    fireEvent.click(await screen.findByRole('button', { name: 'Zoom in' }))
    expect(fake.FakeScoreView.zooms).toEqual([60, 65])
    expect(window.localStorage.getItem('orpheus.scoreZoom.v1')).toBe('65')
  })

  it('uses the default zoom for an invalid saved value', () => {
    window.localStorage.setItem('orpheus.scoreZoom.v1', 'lots')
    serveSongs()
    render(<Orpheus />)
    expect(fake.FakeScoreView.zooms).toEqual([45])
  })
})
