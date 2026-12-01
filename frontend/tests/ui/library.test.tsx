import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { GameEngine } from '../../src/game/engine'
import { library } from '../../src/songs/library'
import { loadVoice } from '../../src/playback/sampler'
import type { PianoVoice } from '../../src/playback/clock'
import type { PanelProps } from '../../src/ui/panels/types'
import { createSong } from '../../src/songs/model'
import { json } from '../helpers/songServer'
import { testSong } from '../helpers/song'

// The panels are placeholders here; the page's props for them are what these tests check.
const holder = vi.hoisted(() => ({
  props: undefined as PanelProps | undefined,
  mic: undefined as PanelProps | undefined,
  rhythm: undefined as PanelProps | undefined,
}))
vi.mock('../../src/ui/panels/ResultsPanel', () => ({
  ResultsPanel: (props: PanelProps) => {
    holder.props = props
    return null
  },
}))
vi.mock('../../src/ui/panels/MicSetupPanel', () => ({
  MicSetupPanel: (props: PanelProps) => {
    holder.mic = props
    return null
  },
}))
vi.mock('../../src/ui/panels/RhythmPanel', () => ({
  RhythmPanel: (props: PanelProps) => {
    holder.rhythm = props
    return null
  },
}))

const { setContext } = vi.hoisted(() => ({ setContext: vi.fn() }))
vi.mock('tone', () => ({ setContext }))
vi.mock('../../src/playback/sampler', () => ({ loadVoice: vi.fn() }))

interface Row {
  id: string
  title: string
  draft: boolean
  body: unknown
}

/** A small stand-in for the song library: every request is recorded, and any step can be held or failed. */
function makeServer(rows: Row[]) {
  const server = {
    rows,
    requested: [] as string[],
    down: false,
    failSave: false,
    failLoad: new Set<string>(),
    gates: new Map<string, Promise<void>>(),
    handle: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (server.down) throw new TypeError('Failed to fetch')
      const path = String(input).replace(/^https?:\/\/[^/]+/, '').split('?')[0] ?? ''
      const method = init?.method ?? 'GET'
      server.requested.push(`${method} ${path}`)
      if (path === '/api/songs' && method === 'GET') {
        return json(
          server.rows.map((r) => ({ id: r.id, title: r.title, created: null, kind: 'song', draft: r.draft }))
        )
      }
      if (path === '/api/songs' && method === 'POST') {
        if (server.failSave) return json({ detail: 'disk full' }, 500)
        const id = `saved${server.rows.length + 1}`
        server.rows.push({ id, title: 'Saved', draft: false, body: init?.body ? JSON.parse(String(init.body)) : null })
        return json({ id })
      }
      const match = path.match(/^\/api\/songs\/(.+)$/)
      if (match && method === 'GET') {
        const id = decodeURIComponent(match[1] ?? '')
        // The score is read when the request arrives, so a later change does not reach it.
        const row = server.rows.find((r) => r.id === id)
        await server.gates.get(id)
        if (server.failLoad.has(id)) return json({ detail: 'boom' }, 500)
        if (!row) return json({ detail: 'Song not found' }, 404)
        return json(row.body)
      }
      throw new Error(`unexpected request ${method} ${path}`)
    },
  }
  vi.stubGlobal('fetch', vi.fn(server.handle))
  return server
}

function voice(): PianoVoice & { releaseAll: ReturnType<typeof vi.fn> } {
  return { triggerAttackRelease: vi.fn(), releaseAll: vi.fn(), dispose: vi.fn() }
}

function songOption(name: string): HTMLOptionElement | undefined {
  return Array.from((screen.getByLabelText(/Song/i) as HTMLSelectElement).options).find(
    (o) => o.textContent === name
  )
}

async function pick(value: string): Promise<void> {
  fireEvent.change(screen.getByLabelText(/Song/i), { target: { value } })
}

const ALPHA = testSong([{ midi: 60, startBeat: 0, beats: 1 }], 90)
const BETA = testSong([{ midi: 62, startBeat: 0, beats: 2 }], 100)
// A two-hand song, so the Practise menu has hands to choose.
const DUO = createSong({
  source: 'musicxml',
  bpm: 80,
  bpmTrusted: true,
  parts: [
    { name: 'Right', notes: [{ midi: 64, startBeat: 1, beats: 1, hand: 'right' }] },
    { name: 'Left', notes: [{ midi: 60, startBeat: 0, beats: 1, hand: 'left' }] },
  ],
})

describe('song library', () => {
  let server: ReturnType<typeof makeServer>

  beforeEach(() => {
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    // The library is one module-wide cache: forget songs an earlier test loaded under these ids.
    for (const id of ['alpha', 'beta', 'broken', 'draft1', 'duo']) library.invalidate(id)
    holder.props = undefined
    holder.mic = undefined
    holder.rhythm = undefined
    server = makeServer([
      { id: 'alpha', title: 'Alpha', draft: false, body: ALPHA },
      { id: 'beta', title: 'Beta', draft: false, body: BETA },
    ])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(loadVoice).mockReset()
  })

  it('does not download songs at startup', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
    expect(songOption('Beta')).toBeTruthy()
    // Only the list was asked for. No song file was requested.
    expect(server.requested.filter((r) => r.startsWith('GET /api/songs/'))).toEqual([])
  })

  it('keeps other songs available when one is broken', async () => {
    server.rows.push({ id: 'broken', title: 'Broken', draft: false, body: { nope: true } })
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Broken')).toBeTruthy())

    await pick('broken')
    await waitFor(() => expect(screen.getByText('That song could not be opened.')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()

    await pick('alpha')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
  })

  it('keeps built-in songs when the server is unavailable', async () => {
    server.down = true
    render(<Orpheus />)
    await waitFor(() =>
      expect(screen.getByText('Your saved songs could not be listed.')).toBeTruthy()
    )
    // The built-in songs are still on the menu and still play.
    expect(songOption('Ode to Joy')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    expect(songOption('Alpha')).toBeUndefined()

    server.down = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
  })

  it('lists songs after migration fails', async () => {
    // A legacy song that the server refuses to store makes the migration fail.
    window.localStorage.setItem('pl_songs', JSON.stringify({ Legacy: ALPHA }))
    server.failSave = true
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
    expect(screen.queryByText('Your saved songs could not be listed.')).toBeNull()
  })

  it('ignores an older song load', async () => {
    let release: () => void = () => {}
    server.gates.set('alpha', new Promise<void>((resolve) => (release = resolve)))
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
    // Only the songs passed on from here on are of interest.
    const setSong = vi.spyOn(GameEngine.prototype, 'setSong')

    await pick('alpha')
    expect(screen.getByText('Loading song...')).toBeTruthy()
    await pick('beta')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Beta'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())

    release()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Beta')
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    // The engine never got Alpha, and the last song it got is Beta.
    expect(setSong.mock.calls.map(([song]) => song.bpm)).not.toContain(ALPHA.bpm)
    expect(setSong.mock.lastCall?.[0].bpm).toBe(BETA.bpm)
    setSong.mockRestore()
  })

  it('reloads a changed song safely', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
    await pick('alpha')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())

    // The score changed on the server: a reload gets the new data.
    const setSong = vi.spyOn(GameEngine.prototype, 'setSong')
    server.rows[0] = { ...server.rows[0], body: BETA } as Row
    await act(async () => {
      await holder.props?.reloadSong()
    })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha')
    // The engine was given the reloaded song, not the old one.
    expect(setSong.mock.lastCall?.[0].bpm).toBe(BETA.bpm)
    setSong.mockRestore()

    // The server fails: the reload rejects and the working song stays.
    server.failLoad.add('alpha')
    await act(async () => {
      await expect(holder.props?.reloadSong()).rejects.toThrow('Could not load it (500).')
    })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha')
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()

    // A reload still running when another song is picked must not change the app.
    server.failLoad.clear()
    let release: () => void = () => {}
    server.gates.set('alpha', new Promise<void>((resolve) => (release = resolve)))
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = holder.props?.reloadSong() ?? Promise.resolve()
    })
    await pick('beta')
    release()
    await act(async () => {
      await pending
    })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Beta')
  })

  it('keeps the newest reload', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
    await pick('alpha')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    const setSong = vi.spyOn(GameEngine.prototype, 'setSong')

    // The first reload's response is held. Its score is the old one, read when it was asked for.
    let release: () => void = () => {}
    server.gates.set('alpha', new Promise<void>((resolve) => (release = resolve)))
    let first: Promise<void> = Promise.resolve()
    act(() => {
      first = holder.props?.reloadSong() ?? Promise.resolve()
    })
    await waitFor(() =>
      expect(server.requested.filter((r) => r === 'GET /api/songs/alpha')).toHaveLength(2)
    )

    // A second reload, after the score changed, gets the new score and finishes first.
    server.gates.delete('alpha')
    server.rows[0] = { ...server.rows[0], body: BETA } as Row
    await act(async () => {
      await holder.props?.reloadSong()
    })
    expect(setSong.mock.lastCall?.[0].bpm).toBe(BETA.bpm)

    release()
    await act(async () => {
      await first
    })
    // The older reload's song was dropped, so the last one passed on is still the newer one.
    expect(setSong.mock.lastCall?.[0].bpm).toBe(BETA.bpm)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha')
    setSong.mockRestore()
  })

  it('resets practice choices after a reload', async () => {
    server.rows.push({ id: 'duo', title: 'Duo', draft: false, body: DUO })
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Duo')).toBeTruthy())
    await pick('duo')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Duo'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:left' } })
    fireEvent.click(screen.getByRole('button', { name: 'Loop' }))
    expect(holder.props?.engine.getLoop()).not.toBeNull()

    await act(async () => {
      await holder.props?.reloadSong()
    })
    expect(screen.getByLabelText(/Practise/i)).toHaveValue('all')
    expect(screen.getByRole('button', { name: 'Loop' })).toHaveAttribute('aria-pressed', 'false')
    expect(holder.props?.engine.getLoop()).toBeNull()
  })

  it('labels draft songs', async () => {
    server.rows.push({ id: 'draft1', title: 'Draft Tune', draft: true, body: ALPHA })
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Draft Tune (draft)')).toBeTruthy())

    await pick('draft1')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Draft Tune'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent('(draft)')
  })

  it('stops playback once before changing songs', async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        currentTime = 0
        destination = {}
        resume = vi.fn(async () => {})
      }
    )
    const piano = voice()
    vi.mocked(loadVoice).mockResolvedValue({ voice: piano, sampled: true })
    const setSong = vi.spyOn(GameEngine.prototype, 'setSong')

    render(<Orpheus />)
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy())
    await waitFor(() => expect(screen.getByText('Piano sound')).toBeTruthy())
    const stopsBefore = piano.releaseAll.mock.calls.length
    setSong.mockClear()

    await pick('beta')
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Beta'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
    expect(piano.releaseAll.mock.calls.length - stopsBefore).toBe(1)
    expect(setSong).toHaveBeenCalledTimes(1)
    setSong.mockRestore()
  })

  it('passes the server id to the panels, and no id for a built-in song', async () => {
    render(<Orpheus />)
    await waitFor(() => expect(songOption('Alpha')).toBeTruthy())
    expect(holder.props?.songId).toBeNull()
    expect(holder.mic?.songId).toBeNull()
    expect(holder.rhythm?.songId).toBeNull()

    await pick('alpha')
    await waitFor(() => expect(holder.props?.songId).toBe('alpha'))
    expect(holder.mic?.songId).toBe('alpha')
    expect(holder.rhythm?.songId).toBe('alpha')
    // The id is set at once; the song arrives when it has loaded.
    await waitFor(() => expect(holder.props?.song?.bpm).toBe(ALPHA.bpm))
  })
})
