import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSong, listSongs, saveScore, saveSong } from '../../src/api/songs'
import { SongLibrary, type LibraryEntry } from '../../src/songs/library'
import { decodeMusicXML } from '../../src/songs/musicxml'
import { parseMidi } from '../../src/songs/midi'
import { normalizeSong } from '../../src/songs/model'
import { json, songServer, stubFetch } from '../helpers/songServer'
import { testSong } from '../helpers/song'

const SONG = testSong([{ midi: 60, startBeat: 0, beats: 1 }], 90)

// Songs stored as JSON are normalized to the current format; only a
// transcription has to be parsed.
vi.mock('../../src/songs/midi', () => ({
  parseMidi: vi.fn(async () => testSong([], 120)),
}))

/** The menu without the built-in songs, which every listing starts with. */
function served(entries: LibraryEntry[]): LibraryEntry[] {
  return entries.filter((entry) => entry.kind !== 'builtin')
}

/** Requests for one song's bytes, as opposed to listings and saves. */
function isSongGet([url, init]: [RequestInfo | URL, RequestInit?]): boolean {
  return (init?.method ?? 'GET') === 'GET' && String(url).includes('/api/songs/')
}

describe('song client', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.mocked(parseMidi).mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts the name and the song, and takes the id back', async () => {
    const fetchMock = stubFetch(songServer().handle)

    const id = await saveSong('A Song', SONG)

    expect(id).toBe('song1')
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toContain('title=A%20Song')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual(SONG)
  })

  it('lists what the server holds', async () => {
    stubFetch(songServer().handle)
    await saveSong('Clair de Lune', SONG)

    expect(await listSongs()).toEqual([
      { id: 'song1', title: 'Clair de Lune', created: null, kind: 'song', draft: false },
    ])
  })

  it('treats an answer that is not a list as a failure', async () => {
    stubFetch(() => json({ id: 'job1' }))

    await expect(listSongs()).rejects.toThrow('not a song list')
  })

  it('says a song is gone when the server says so', async () => {
    stubFetch(() => json({ detail: 'Song not found' }, 404))

    await expect(fetchSong('vanished')).rejects.toThrow('no longer in the library')
  })
})

describe('song library', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.mocked(parseMidi).mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses ids with unique display names', async () => {
    const server = songServer()
    const fetchMock = stubFetch(server.handle)
    const library = new SongLibrary()

    const builtin = await library.saveSong('Ode to Joy', SONG)
    const first = await library.saveSong('Mine', SONG)
    const second = await library.saveSong('Mine', SONG)

    expect(builtin.name).toBe('Ode to Joy (2)')
    expect([first.name, second.name]).toEqual(['Mine', 'Mine (2)'])
    // A later listing agrees with the names the saves returned.
    expect(served(await library.list()).map((entry) => entry.name)).toEqual([
      'Ode to Joy (2)',
      'Mine',
      'Mine (2)',
    ])

    fetchMock.mockClear()
    expect(await library.load(second.id)).toEqual(SONG)
    const [url] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toContain(`/api/songs/${second.id}`)
    expect(String(url)).not.toContain('Mine')
  })

  it('shares and limits cached songs', async () => {
    const server = songServer()
    let failNext = false
    const fetchMock = stubFetch(
      (input) => {
        if (failNext && String(input).includes('/api/songs/')) {
          failNext = false
          return json({ detail: 'Server is busy' }, 500)
        }
        return null
      },
      server.handle
    )
    const library = new SongLibrary()
    const saved = []
    for (let n = 0; n < 11; n += 1) saved.push(await library.saveSong(`Song ${n}`, SONG))
    const [first, second] = saved

    // Simultaneous loads share one request.
    await Promise.all([library.load(first!.id), library.load(first!.id)])
    expect(fetchMock.mock.calls.filter(isSongGet)).toHaveLength(1)

    // A failed load is not kept, so the retry fetches again.
    failNext = true
    await expect(library.load(second!.id)).rejects.toThrow('Could not load it (500).')
    expect(await library.load(second!.id)).toEqual(SONG)
    expect(fetchMock.mock.calls.filter(isSongGet)).toHaveLength(3)

    // Eleven songs in all: the first one was the least recently used, so it goes.
    for (const entry of saved.slice(2)) await library.load(entry.id)
    const before = fetchMock.mock.calls.filter(isSongGet).length
    expect(await library.load(saved[10]!.id)).toEqual(SONG)
    expect(fetchMock.mock.calls.filter(isSongGet)).toHaveLength(before)
    expect(await library.load(first!.id)).toEqual(SONG)
    expect(fetchMock.mock.calls.filter(isSongGet)).toHaveLength(before + 1)

    // A cache hit makes a song the newest, so the one left out is the one untouched since.
    const lru = new SongLibrary()
    await lru.list()
    for (const entry of saved.slice(0, 10)) await lru.load(entry.id)
    await lru.load(first!.id)
    await lru.load(saved[10]!.id)
    const gets = () => fetchMock.mock.calls.filter(isSongGet).length
    const settled = gets()
    await lru.load(first!.id)
    expect(gets()).toBe(settled)
    await lru.load(second!.id)
    expect(gets()).toBe(settled + 1)
  })

  it('keeps the cause of an unreadable song', async () => {
    stubFetch(
      (input) =>
        String(input).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
          ? json([{ id: 'oops', title: 'Oops', created: null, kind: 'song' }])
          : null,
      () => new Response('{oops')
    )
    const library = new SongLibrary()
    await library.list()

    const failure = await library.load('oops').catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('That song could not be opened.')
    expect((failure as Error).cause).toBeInstanceOf(Error)
  })

  it('does not restore an invalidated song', async () => {
    const fetchMock = stubFetch(songServer().handle)
    const library = new SongLibrary()
    const saved = await library.saveSong('Stale', SONG)

    const inFlight = library.load(saved.id)
    library.invalidate(saved.id)
    expect(await inFlight).toEqual(SONG)

    expect(await library.load(saved.id)).toEqual(SONG)
    expect(fetchMock.mock.calls.filter(isSongGet)).toHaveLength(2)
  })

  it('keeps the newest valid library list', async () => {
    let releaseOld: (res: Response) => void = () => {}
    const oldReply = new Promise<Response>((resolve) => {
      releaseOld = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockReturnValueOnce(oldReply)
        .mockResolvedValueOnce(json([{ id: 'new1', title: 'New', created: null, kind: 'song' }]))
        .mockResolvedValueOnce(json({ detail: 'disk is full' }, 500))
        .mockResolvedValueOnce(json(SONG))
    )
    const library = new SongLibrary()

    const older = library.list()
    const newer = library.list()
    expect(served(await newer).map((entry) => entry.id)).toEqual(['new1'])

    // The older listing arrives last, but it was read before the newer one.
    releaseOld(json([{ id: 'old1', title: 'Old', created: null, kind: 'song' }]))
    expect(served(await older).map((entry) => entry.id)).toEqual(['new1'])

    // A failing listing keeps the index it had.
    await expect(library.list()).rejects.toThrow('disk is full')
    expect(await library.load('new1')).toEqual(SONG)

    // A song saved while a listing is in flight stays when that listing ends without it.
    let releaseLate: (res: Response) => void = () => {}
    const late = new Promise<Response>((resolve) => {
      releaseLate = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValueOnce(late).mockResolvedValueOnce(json({ id: 'saved2' }))
    )
    const inFlight = library.list()
    expect((await library.saveSong('Saved', SONG)).id).toBe('saved2')
    releaseLate(json([{ id: 'new1', title: 'New', created: null, kind: 'song' }]))
    expect(served(await inFlight).map((entry) => entry.id)).toEqual(['new1', 'saved2'])
  })

  it('hands back a stored song exactly as it was saved', async () => {
    stubFetch(songServer().handle)
    const library = new SongLibrary()
    const saved = await library.saveSong('Mine', SONG)

    expect(await library.load(saved.id)).toEqual(SONG)
    expect(parseMidi).not.toHaveBeenCalled()
  })

  it('parses a transcription into something playable', async () => {
    stubFetch(
      (input) =>
        String(input).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
          ? json([{ id: 'm1', title: 'Transcribed', created: null, kind: 'midi' }])
          : null,
      (input) =>
        String(input).includes('/api/songs/m1')
          ? new Response(new Uint8Array([0x4d, 0x54, 0x68, 0x64]))
          : null
    )
    const library = new SongLibrary()
    expect(served(await library.list())).toEqual([
      { id: 'm1', name: 'Transcribed', kind: 'midi', draft: false },
    ])

    expect(await library.load('m1')).toEqual(testSong([], 120))
    expect(parseMidi).toHaveBeenCalledTimes(1)
  })

  it('normalizes stored songs', async () => {
    // Saved before v2: a bar of 3 means 3/4, the only meter the old format had.
    const old = {
      bpm: 90,
      bar: 3,
      parts: [{ name: 'Melody', notes: [{ midi: 60, startBeat: 0, beats: 1 }] }],
    }
    stubFetch(
      (input) =>
        String(input).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
          ? json([{ id: 'old1', title: 'Old', created: null, kind: 'song' }])
          : null,
      () => json(old)
    )
    const library = new SongLibrary()
    await library.list()

    const song = await library.load('old1')

    expect(song).toEqual(normalizeSong(old))
    expect(song?.version).toBe(2)
    expect(song?.meters).toEqual([{ beat: 0, numerator: 3, denominator: 4 }])
  })

  it('marks raw MIDI as a transcription', async () => {
    stubFetch(
      (input) =>
        String(input).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
          ? json([{ id: 'm2', title: 'Raw', created: null, kind: 'midi' }])
          : null,
      () => new Response(new Uint8Array([0x4d, 0x54, 0x68, 0x64]))
    )
    const library = new SongLibrary()
    await library.list()
    await library.load('m2')

    expect(vi.mocked(parseMidi).mock.calls[0]?.[1]).toBe('transcription')
  })

  it('looks again before deciding a song is missing', async () => {
    const fetchMock = stubFetch(songServer().handle)
    const library = new SongLibrary()
    expect(served(await library.list())).toEqual([])

    // Arrives after the listing, so only a second look can find it.
    const id = await saveSong('Appeared', SONG)

    expect(await library.load(id)).toEqual(SONG)
    const listed = fetchMock.mock.calls.filter(
      ([url]) => String(url).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
    )
    expect(listed.length).toBe(2)
  })

  it('moves the browser copy onto the server, then forgets it', async () => {
    const server = songServer()
    stubFetch(server.handle)
    localStorage.setItem('pl_songs', JSON.stringify({ 'Old One': SONG }))

    await new SongLibrary().migrate()

    expect(server.titles()).toEqual(['Old One'])
    expect(localStorage.getItem('pl_songs')).toBeNull()
  })

  it('fails only the stored MIDI file it cannot parse', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(parseMidi).mockRejectedValueOnce(new Error('Meter 33/4 is not supported'))
    stubFetch((input) => {
      const url = String(input)
      if (url.endsWith('/api/songs')) {
        return json([
          { id: 'bad', title: 'Bad', created: null, kind: 'midi' },
          { id: 'good', title: 'Good', created: null, kind: 'song' },
        ])
      }
      return url.endsWith('/bad') ? new Response(new ArrayBuffer(8)) : json(SONG)
    })
    const library = new SongLibrary()
    await library.list()

    const failure = await library.load('bad').catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('That song could not be opened.')
    expect((failure as Error).cause).toEqual(new Error('Meter 33/4 is not supported'))
    expect(warn).toHaveBeenCalledOnce()
    expect(await library.load('good')).toEqual(SONG)
    warn.mockRestore()
  })

  it('saves a migrated v1 song as v2', async () => {
    const v1 = {
      bpm: 90,
      bar: 3,
      parts: [{ name: 'Melody', notes: [{ midi: 60, startBeat: 0, beats: 1 }] }],
    }
    const fetchMock = stubFetch(songServer().handle)
    localStorage.setItem('pl_songs', JSON.stringify({ 'Old One': v1 }))

    await new SongLibrary().migrate()

    // Check what was posted: loading it again would normalize it and hide a bug.
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body))
    expect(body).toEqual(normalizeSong(v1))
    expect(body.version).toBe(2)
    expect(localStorage.getItem('pl_songs')).toBeNull()
  })

  it('keeps the browser copy when the server refuses', async () => {
    stubFetch(() => json({ detail: 'disk is full' }, 500))
    localStorage.setItem('pl_songs', JSON.stringify({ 'Old One': SONG }))

    await expect(new SongLibrary().migrate()).rejects.toThrow('disk is full')

    expect(localStorage.getItem('pl_songs')).not.toBeNull()
  })

  it('keeps browser songs it cannot convert', async () => {
    const server = songServer()
    stubFetch(server.handle)
    const broken = { bpm: 90, bar: 4, parts: [{ name: 'P', notes: [[60, 0, 1]] }] }
    localStorage.setItem('pl_songs', JSON.stringify({ Good: SONG, Broken: broken }))

    await new SongLibrary().migrate()

    expect(server.titles()).toEqual(['Good'])
    expect(JSON.parse(localStorage.getItem('pl_songs') ?? 'null')).toEqual({ Broken: broken })

    // The kept copy is not saved a second time.
    await new SongLibrary().migrate()
    expect(server.titles()).toEqual(['Good'])
  })

  it('keeps both folders when two titles truncate to the same name', async () => {
    const base = 'Song on the Beach Arcade Fire (from Her) OST Soundtrack'
    stubFetch(
      (input) =>
        String(input).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
          ? json([
              { id: 'up', title: base, created: null, kind: 'song' },
              { id: 'yt', title: `${base} Piano Tutorial`, created: null, kind: 'midi' },
            ])
          : null,
      (input) =>
        String(input).includes('/api/songs/yt')
          ? new Response(new Uint8Array([0x4d, 0x54, 0x68, 0x64]))
          : null
    )

    const library = new SongLibrary()
    expect(served(await library.list()).map((entry) => entry.name)).toEqual([
      base,
      `${base} (2)`,
    ])
    // The second one is the transcription, so it gets parsed rather than
    // handed back as it was stored.
    expect(await library.load('yt')).toEqual(testSong([], 120))
  })

  it('saves under a number when the menu already has the name', async () => {
    const server = songServer()
    stubFetch(
      (input, init) =>
        (init?.method ?? 'GET') === 'GET' &&
        String(input).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
          ? json([{ id: 'existing', title: 'Taken', created: null, kind: 'song' }])
          : null,
      server.handle
    )
    const library = new SongLibrary()
    await library.list()

    expect(await library.saveSong('Taken', SONG)).toEqual({
      id: 'song1',
      name: 'Taken (2)',
      kind: 'song',
      draft: false,
    })
    expect(server.titles()).toEqual(['Taken (2)'])
  })
})

/** UTF-16LE text with a byte-order mark, as a Windows editor saves it. */
function utf16(text: string): Uint8Array {
  return new Uint8Array([0xff, 0xfe, ...Array.from(text).flatMap((ch) => {
    const c = ch.charCodeAt(0)
    return [c & 0xff, c >> 8]
  })])
}

describe('score client', () => {
  const XML = `<?xml version="1.0"?>
<score-partwise>
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1"><measure number="1"><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note></measure></part>
</score-partwise>`

  beforeEach(() => {
    window.localStorage.clear()
    vi.mocked(parseMidi).mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('round-trips MusicXML and draft state', async () => {
    const server = songServer()
    stubFetch(server.handle)
    server.addDraft('Generated', XML)
    const library = new SongLibrary()
    const uploaded = await library.saveScore('Uploaded', new Blob([XML]))
    expect(uploaded).toEqual({ id: 'song2', name: 'Uploaded', kind: 'musicxml', draft: false })
    await library.list()

    expect(await listSongs()).toEqual([
      { id: 'song1', title: 'Generated', created: null, kind: 'musicxml', draft: true },
      { id: 'song2', title: 'Uploaded', created: null, kind: 'musicxml', draft: false },
    ])
    const uploadedSong = await library.load(uploaded.id)
    expect(uploadedSong?.source).toBe('musicxml')
    expect(uploadedSong?.draft).toBe(false)
    expect(uploadedSong?.notation?.xml).toContain('score-partwise')

    const generated = await library.load('song1')
    expect(generated?.draft).toBe(true)
    expect(generated?.source).toBe('transcription')

    // The library decodes the bytes itself: response.text() would read UTF-16 as UTF-8.
    const wide = utf16(XML)
    stubFetch(
      (input) =>
        String(input).replace(/^https?:\/\/[^/]+/, '') === '/api/songs'
          ? json([{ id: 'wide', title: 'Wide', created: null, kind: 'musicxml' }])
          : null,
      () => new Response(wide),
    )
    const wideLibrary = new SongLibrary()
    await wideLibrary.list()
    const wideSong = await wideLibrary.load('wide')
    expect(wideSong?.parts[0]?.notes[0]?.midi).toBe(60)
    expect(wideSong?.draft).toBe(false)
  })

  it('shows the MusicXML message for a score it cannot read', async () => {
    const server = songServer()
    stubFetch(server.handle)
    server.addDraft('Timewise', '<score-timewise></score-timewise>')
    const library = new SongLibrary()
    const [row] = served(await library.list())

    await expect(library.load(row!.id)).rejects.toThrow(
      'Only score-partwise MusicXML is supported.'
    )
  })

  it('sends UTF-16 score bytes unchanged and decodes them', async () => {
    const fetchMock = stubFetch(songServer().handle)
    const bytes = utf16(XML)
    const id = await saveScore('Wide', new Blob([bytes], { type: 'application/vnd.recordare.musicxml+xml' }))

    expect(id).toBe('song1')
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toContain('/api/scores?title=Wide')
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe(
      'application/vnd.recordare.musicxml+xml'
    )
    const sent = init?.body as Blob
    expect(new Uint8Array(await sent.arrayBuffer())).toEqual(bytes)
    expect(decodeMusicXML(bytes.buffer)).toBe(XML)
  })

  it('treats an old row without draft as not a draft', async () => {
    stubFetch(() =>
      json([{ id: 'old', title: 'Old score', created: null, kind: 'musicxml' }])
    )

    expect(await listSongs()).toEqual([
      { id: 'old', title: 'Old score', created: null, kind: 'musicxml', draft: false },
    ])
  })
})
