import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { library } from '../../src/songs/library'
import { json, stubFetch } from '../helpers/songServer'
import { testSong } from '../helpers/song'

const CONVERTED = testSong([{ midi: 60, startBeat: 0, beats: 1 }], 90)

// The point of this test is the wiring, not MIDI parsing.
vi.mock('../../src/songs/midi', () => ({
  parseMidi: async () => CONVERTED,
}))

let job: { status: string; message: string; title: string | null }
// The library lists the finished job's song under the job's own id.
let listed: Array<{ id: string; title: string; created: null; kind: 'midi'; draft: boolean }>

function jobs(input: RequestInfo | URL, init?: RequestInit): Response | null {
  const path = String(input)
    .replace(/^https?:\/\/[^/]+/, '')
    .split('?')[0]
  const method = init?.method ?? 'GET'
  if (path === '/api/jobs' && method === 'POST') return json({ id: 'job1' })
  if (path === '/api/jobs/job1') return json(job)
  if (path === '/api/songs' && method === 'GET') return json(listed)
  if (path === '/api/songs/job1') return new Response(new Uint8Array([1, 2, 3]))
  return null
}

describe('importing a song from YouTube', () => {
  let fetchMock: ReturnType<typeof stubFetch>

  beforeEach(() => {
    window.localStorage.clear()
    // The library is one module-wide cache; a song loaded by an earlier test must not be reused.
    library.invalidate('job1')
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    job = { status: 'done', message: 'Done', title: 'Clair de Lune' }
    listed = [{ id: 'job1', title: 'Clair de Lune', created: null, kind: 'midi', draft: false }]
    fetchMock = stubFetch(jobs)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps Convert disabled until there is a url', () => {
    render(<Orpheus />)
    const convert = screen.getByRole('button', { name: 'Convert' })
    expect(convert).toBeDisabled()

    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/dQw4w9WgXcQ' },
    })

    expect(screen.getByRole('button', { name: 'Convert' })).toBeEnabled()
  })

  it('turns a url into a song in the menu and selects it', async () => {
    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/abc' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))

    await waitFor(() => expect(screen.getByLabelText(/Song/i)).toHaveValue('job1'))
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Clair de Lune')
    expect(screen.getByText('Loaded "Clair de Lune"')).toBeTruthy()
    // The song is not stored a second time: the server already keeps it under the job id.
    const posted = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST'
    )
    expect(posted.some(([url]) => String(url).includes('/api/songs'))).toBe(false)
    // And the field is cleared, ready for the next one.
    expect(screen.getByLabelText(/YouTube/i)).toHaveValue('')
  })

  it('loads the imported library song', async () => {
    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/abc' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))

    await waitFor(() => expect(screen.getByLabelText(/Song/i)).toHaveValue('job1'))
    // It loads the song from the library by its id. It never asks for the MIDI route.
    const requested = fetchMock.mock.calls.map(([url]) => String(url))
    expect(requested.some((url) => url.includes('/api/songs/job1'))).toBe(true)
    expect(requested.some((url) => url.includes('/midi'))).toBe(false)
  })

  it('does not replace a newer selection', async () => {
    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/abc' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))
    // The user picks a built-in song before the import has finished.
    const select = screen.getByLabelText(/Song/i) as HTMLSelectElement
    const builtin = Array.from(select.options).find((o) => o.value.startsWith('builtin:'))
    expect(builtin).toBeTruthy()
    fireEvent.change(select, { target: { value: builtin?.value ?? '' } })

    await waitFor(() => expect(screen.getByText('Added "Clair de Lune"')).toBeTruthy())
    expect(screen.getByLabelText(/Song/i)).toHaveValue(builtin?.value ?? '')
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent('Clair de Lune')
  })

  it('offers a retry when an import is not listed', async () => {
    // The server has finished the job, but the list does not show it yet.
    listed = []
    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/abc' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))

    await waitFor(() =>
      expect(screen.getByText(/The import finished, but the song is not in the library yet/)).toBeTruthy()
    )
    expect(screen.getByLabelText(/Song/i)).not.toHaveValue('job1')

    listed = [{ id: 'job1', title: 'Clair de Lune', created: null, kind: 'midi', draft: false }]
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByLabelText(/Song/i)).toHaveValue('job1'))
    expect(screen.getByText('Loaded "Clair de Lune"')).toBeTruthy()
  })

  it('cuts a long title on a word boundary, never mid-bracket', async () => {
    const title = 'Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)'
    const expected = 'Rick Astley - Never Gonna Give You Up (Official Video)'
    job = { status: 'done', message: 'Done', title }
    listed = [{ id: 'job1', title, created: null, kind: 'midi', draft: false }]

    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/x' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))

    await waitFor(() => expect(screen.getByLabelText(/Song/i)).toHaveValue('job1'))
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(expected)
  })

  it('shows the server error in the status line', async () => {
    job = {
      status: 'error',
      message: 'Video is longer than 15 minutes.',
      title: null,
    }

    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/x' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))

    await waitFor(() =>
      expect(
        screen.getByText(/YouTube import failed: Video is longer than 15 minutes\./)
      ).toBeTruthy()
    )
    // Play and Listen stay usable: a conversion is not a reason to lock the app.
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Listen' })).toBeEnabled()
  })

  it('leaves the status line alone when the backend is down', async () => {
    stubFetch(() => {
      throw new TypeError('Failed to fetch')
    })

    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/x' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))

    await waitFor(() =>
      expect(screen.getByText(/YouTube import failed: Backend not reachable/)).toBeTruthy()
    )
    expect(screen.getByRole('button', { name: 'Convert' })).toBeEnabled()
  })
})
