import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiBase } from '../../src/api/client'
import { getRhythm, reanalyze, saveRhythm } from '../../src/api/rhythm'
import type { RhythmCorrections, RhythmInfo } from '../../src/api/rhythm'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const CORRECTIONS: RhythmCorrections = {
  tempo_factor: 1,
  downbeat_shift: 0,
  meter: null,
  grid: 'auto',
  hands: {},
}

const INFO: RhythmInfo = {
  version: 1,
  source: 'beat_this',
  bpm: 120,
  meter: { numerator: 4, denominator: 4 },
  meter_confident: true,
  fifths: 0,
  dropped_duplicates: 0,
  corrections: CORRECTIONS,
  notes: [{ id: 'n0', midi: 60, bar: 0, beat: 0, hand: 'right' }],
}

const fetchMock = vi.fn()

describe('rhythm client', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('validates rhythm responses', async () => {
    // A valid body comes back as it was sent.
    fetchMock.mockResolvedValueOnce(json(INFO))
    await expect(getRhythm('song1')).resolves.toEqual(INFO)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${apiBase()}/api/songs/song1/rhythm`)

    // Only a 404 means "no rhythm data". Other errors show the server's message.
    fetchMock.mockResolvedValueOnce(json({ detail: 'This song has no beat analysis.' }, 404))
    await expect(getRhythm('song1')).resolves.toBeNull()
    fetchMock.mockResolvedValueOnce(json({ detail: 'Bad fixes.' }, 400))
    await expect(getRhythm('song1')).rejects.toThrow('Bad fixes.')
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 500 }))
    await expect(getRhythm('song1')).rejects.toThrow('Could not load the rhythm (500).')

    // Damaged bodies are refused before the panel can use them.
    const damaged: unknown[] = [
      { ...INFO, version: 2 },
      { ...INFO, source: 'other' },
      { ...INFO, bpm: 0 },
      { ...INFO, meter: { numerator: 4 } },
      { ...INFO, meter_confident: 'yes' },
      { ...INFO, corrections: { ...CORRECTIONS, tempo_factor: 3 } },
      { ...INFO, corrections: { ...CORRECTIONS, downbeat_shift: 12 } },
      { ...INFO, corrections: { ...CORRECTIONS, grid: 'swing' } },
      { ...INFO, corrections: { ...CORRECTIONS, hands: { n0: 'middle' } } },
      { ...INFO, notes: [{ id: 'n0', midi: 60, bar: 0, beat: 0, hand: 'both' }] },
      { ...INFO, notes: [{ id: 'n0', midi: 200, bar: 0, beat: 0, hand: 'left' }] },
      { ...INFO, notes: 'none' },
      null,
    ]
    for (const body of damaged) {
      fetchMock.mockResolvedValueOnce(json(body))
      await expect(getRhythm('song1')).rejects.toThrow('could not be read')
    }

    // Saving returns the rebuilt rhythm and sends the corrections as JSON.
    fetchMock.mockResolvedValueOnce(json(INFO))
    const fixed: RhythmCorrections = { ...CORRECTIONS, tempo_factor: 2, hands: { n0: 'left' } }
    await expect(saveRhythm('song1', fixed)).resolves.toEqual(INFO)
    const [saveUrl, saveInit] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] ?? []
    expect(String(saveUrl)).toBe(`${apiBase()}/api/songs/song1/rhythm`)
    expect(saveInit?.method).toBe('PUT')
    expect(JSON.parse(String(saveInit?.body))).toEqual(fixed)

    fetchMock.mockResolvedValueOnce(json({ detail: 'This song is being analysed. Try again when it finishes.' }, 409))
    await expect(saveRhythm('song1', CORRECTIONS)).rejects.toThrow('This song is being analysed.')

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(getRhythm('song1')).rejects.toThrow(/Backend not reachable/)
  })

  it('polls reanalysis to completion', async () => {
    // Starts the job, reports each new message once, and stops on done. No MIDI is fetched.
    fetchMock
      .mockResolvedValueOnce(json({ id: 'song1' }))
      .mockResolvedValueOnce(json({ status: 'running', message: 'Downloading audio...', title: null }))
      .mockResolvedValueOnce(json({ status: 'running', message: 'Downloading audio...', title: null }))
      .mockResolvedValueOnce(json({ status: 'running', message: 'Finding beats...', title: null }))
      .mockResolvedValueOnce(json({ status: 'done', message: 'Done', title: null }))
    const progress: string[] = []

    await expect(reanalyze('song1', (m) => progress.push(m), 0)).resolves.toBeUndefined()

    expect(progress).toEqual(['Downloading audio...', 'Finding beats...', 'Done'])
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${apiBase()}/api/songs/song1/reanalyze`)
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST')
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/midi'))).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(5)

    // An error status rejects with the job's own message.
    fetchMock
      .mockResolvedValueOnce(json({ id: 'song1' }))
      .mockResolvedValueOnce(json({ status: 'error', message: 'The download failed.', title: null }))
    await expect(reanalyze('song1', () => {}, 0)).rejects.toThrow('The download failed.')

    // A refused start (409, 429, 404) shows the server's message and polls nothing.
    fetchMock.mockResolvedValueOnce(json({ detail: 'This song is already being analysed.' }, 409))
    await expect(reanalyze('song1', () => {}, 0)).rejects.toThrow('This song is already being analysed.')

    // Gives up after 450 checks.
    fetchMock.mockReset()
    fetchMock.mockResolvedValueOnce(json({ id: 'song1' }))
    fetchMock.mockImplementation(async () => json({ status: 'running', message: 'Working', title: null }))
    await expect(reanalyze('song1', () => {}, 0)).rejects.toThrow('timed out')
    expect(fetchMock).toHaveBeenCalledTimes(451)
  })
})
