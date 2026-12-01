import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { parseMusicXML } from '../../src/songs/musicxml'
import { library } from '../../src/songs/library'
import { json, songServer, stubFetch } from '../helpers/songServer'
import { testSong } from '../helpers/song'

const UPLOADED = testSong([{ midi: 60, startBeat: 0, beats: 1 }], 90)

// The bug under test was the UI never re-reading the song library after an
// upload, not anything about MIDI parsing, so stub the parser.
vi.mock('../../src/songs/midi', () => ({
  parseMidi: async () => UPLOADED,
}))

vi.mock('../../src/songs/musicxml', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/songs/musicxml')>()
  return { ...real, parseMusicXML: vi.fn(() => UPLOADED) }
})

function utf16(text: string, endian: 'le' | 'be'): Uint8Array {
  const out = new Uint8Array(2 + text.length * 2)
  out[0] = endian === 'le' ? 0xff : 0xfe
  out[1] = endian === 'le' ? 0xfe : 0xff
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const at = 2 + i * 2
    out[at] = endian === 'le' ? code & 0xff : code >> 8
    out[at + 1] = endian === 'le' ? code >> 8 : code & 0xff
  }
  return out
}

const SCORE = '<?xml version="1.0"?><score-partwise version="4.0"></score-partwise>'

describe('uploading a song', () => {
  beforeEach(() => {
    window.localStorage.clear()
    // The library is one module-wide cache: a song an earlier test loaded under the same id must not be reused.
    for (const id of ['song1', 'song2', 'up1']) library.invalidate(id)
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    // Saving goes to the server now; without this the test would write into
    // whatever work/ folder the backend is actually using.
    stubFetch(songServer().handle)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(parseMusicXML).mockClear()
  })

  it('adds the uploaded song to the song menu and selects it', async () => {
    const { container } = render(<Orpheus />)
    const select = screen.getByLabelText(/Song/i) as HTMLSelectElement
    const before = Array.from(select.options).map((o) => o.textContent)
    expect(before).not.toContain('my-tune')

    const file = new File([new Uint8Array([0x4d, 0x54, 0x68, 0x64])], 'my-tune.mid', {
      type: 'audio/midi',
    })
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    // The menu is keyed by library id, and shows the name.
    await waitFor(() => {
      const names = Array.from((screen.getByLabelText(/Song/i) as HTMLSelectElement).options).map(
        (o) => o.textContent
      )
      expect(names).toContain('my-tune')
    })
    expect((screen.getByLabelText(/Song/i) as HTMLSelectElement).value).toBe('song1')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('my-tune')
    expect(screen.getByText('Loaded "my-tune"')).toBeTruthy()
  })

  it.each([
    ['score.mxl', '', /Compressed \.mxl files are not supported/],
    ['score.PDF', 'application/pdf', /PDFs and images are not supported/],
    ['photo.heic', '', /PDFs and images are not supported/],
    ['photo', 'image/png', /PDFs and images are not supported/],
  ])('explains why %s cannot be loaded and saves nothing', async (name, type, message) => {
    const fetchMock = stubFetch(songServer().handle)
    const { container } = render(<Orpheus />)
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File([new Uint8Array([0x50, 0x4b])], name, { type })] },
    })

    expect(await screen.findByText(message)).toBeTruthy()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('does not replace a newer selection', async () => {
    const server = songServer()
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    // The save waits until the test lets it finish.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(input).includes('/api/songs?')) await held
        return server.handle(input, init) ?? json({ detail: 'unexpected' }, 500)
      })
    )

    const { container } = render(<Orpheus />)
    const file = new File([new Uint8Array([0x4d, 0x54, 0x68, 0x64])], 'held.mid', {
      type: 'audio/midi',
    })
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    })
    // The user picks a built-in song before the upload has been saved.
    fireEvent.change(screen.getByLabelText(/Song/i), { target: { value: 'builtin:Ode to Joy' } })
    release()

    await waitFor(() => expect(screen.getByText('Added "held"')).toBeTruthy())
    expect(screen.getByLabelText(/Song/i)).toHaveValue('builtin:Ode to Joy')
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent('held')
  })

  it('loads the transcribed library song', async () => {
    // The same audio route as above, checked from the song's side: it comes back from the library by its job id.
    let finished = false
    const jobsHandler = (input: RequestInfo | URL): Response | null => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, '')
      if (path.startsWith('/api/transcribe')) return json({ id: 'up1' })
      if (path === '/api/jobs/up1') {
        finished = true
        return json({ status: 'done', message: 'Done', title: 'practice' })
      }
      if (path === '/api/songs' && finished) {
        return json([{ id: 'up1', title: 'practice', created: null, kind: 'midi', draft: false }])
      }
      if (path === '/api/songs/up1') return new Response(new Uint8Array([0x4d, 0x54, 0x68, 0x64]))
      return null
    }
    const fetchMock = stubFetch(jobsHandler, songServer().handle)

    const { container } = render(<Orpheus />)
    const file = new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'practice.mp3', {
      type: 'audio/mpeg',
    })
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    })

    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('practice'))
    const requested = fetchMock.mock.calls.map(([url]) => String(url))
    expect(requested.some((url) => url.includes('/api/songs/up1'))).toBe(true)
    expect(requested.some((url) => url.includes('/midi'))).toBe(false)
  })

  it('shows the uploaded song tempo at full speed', async () => {
    const { container } = render(<Orpheus />)
    const file = new File([new Uint8Array([0x4d, 0x54, 0x68, 0x64])], 'slow.mid', {
      type: 'audio/midi',
    })
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    // A 90 BPM song is shown at its own tempo: 100% speed, and the BPM is trusted.
    await waitFor(() => expect(screen.getByRole('slider', { name: /Speed/i })).toHaveValue('100'))
    await waitFor(() => expect(screen.getByText('90 BPM')).toBeTruthy())
  })

  it('sends an audio recording to the backend and shows the song it comes back as', async () => {
    // An upload never reaches the parsers in the browser: the bytes go up as
    // a job, and the finished song is then read from the library by its job id.
    let finished = false
    const jobsHandler = (input: RequestInfo | URL): Response | null => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, '')
      if (path.startsWith('/api/transcribe')) return json({ id: 'up1' })
      if (path === '/api/jobs/up1') {
        finished = true
        return json({ status: 'done', message: 'Done', title: 'practice' })
      }
      if (path === '/api/songs' && finished) {
        return json([{ id: 'up1', title: 'practice', created: null, kind: 'midi', draft: false }])
      }
      if (path === '/api/songs/up1') return new Response(new Uint8Array([0x4d, 0x54, 0x68, 0x64]))
      return null
    }
    const fetchMock = stubFetch(jobsHandler, songServer().handle)

    const { container } = render(<Orpheus />)
    const select = screen.getByLabelText(/Song/i) as HTMLSelectElement
    const before = Array.from(select.options).map((o) => o.value)
    expect(before).not.toContain('up1')

    const file = new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'practice.wav', {
      type: 'audio/wav',
    })
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => {
      const values = Array.from((screen.getByLabelText(/Song/i) as HTMLSelectElement).options).map(
        (o) => o.value
      )
      expect(values).toContain('up1')
    })
    expect((screen.getByLabelText(/Song/i) as HTMLSelectElement).value).toBe('up1')
    expect(screen.getByText('Loaded "practice"')).toBeTruthy()

    const posts = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST'
    )
    expect(String(posts[0][0])).toContain('/api/transcribe')
    // the file went up as the raw body, and the song came back from the library
    expect((posts[0][1] as RequestInit).body).toBeInstanceOf(File)
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/songs/up1'))).toBe(true)
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/midi'))).toBe(false)
  })

  it.each([
    ['UTF-8', new TextEncoder().encode(SCORE), 'score.musicxml'],
    ['UTF-16 little endian', utf16(SCORE, 'le'), 'score.musicxml'],
    ['UTF-16 big endian', utf16(SCORE, 'be'), 'score.musicxml'],
    // Without an .xml name, only the bytes tell a score apart.
    ['UTF-16 little endian, no extension', utf16(SCORE, 'le'), 'score'],
    ['UTF-16 big endian, no extension', utf16(SCORE, 'be'), 'score'],
  ])('uploads the original score bytes (%s)', async (_, bytes, name) => {
    const fetchMock = vi.mocked(fetch)
    const { container } = render(<Orpheus />)
    const file = new File([bytes], name, { type: 'application/vnd.recordare.musicxml+xml' })
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    })

    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('score'))
    const posts = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('/api/scores') && (init as RequestInit | undefined)?.method === 'POST'
    )
    expect(posts).toHaveLength(1)
    // the server gets the file exactly as it was chosen, and no JSON copy is saved
    const sent = (posts[0]?.[1] as RequestInit).body as Blob
    expect(Array.from(new Uint8Array(await sent.arrayBuffer()))).toEqual(Array.from(bytes))
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).includes('/api/songs') &&
          !String(url).includes('/api/songs/') &&
          (init as RequestInit | undefined)?.method === 'POST'
      )
    ).toBe(false)
  })

  it('checks a score before saving it', async () => {
    vi.mocked(parseMusicXML).mockImplementationOnce(() => {
      throw new Error('bad score')
    })
    const fetchMock = vi.mocked(fetch)
    const { container } = render(<Orpheus />)
    const file = new File([SCORE], 'broken.xml', { type: 'application/xml' })
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    })

    await waitFor(() => expect(screen.getByText('Conversion failed: bad score')).toBeTruthy())
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/api/scores'))
    ).toBe(false)
  })
})
