import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiBase } from '../../src/api/client'
import {
  getJob,
  importYouTube,
  startJob,
  waitForJob,
} from '../../src/api/youtube'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const fetchMock = vi.fn()

/** The import is finished when the job is done: nothing downloads a MIDI file. */
function requestedMidi(): boolean {
  return fetchMock.mock.calls.some(([url]) => String(url).includes('/midi'))
}

describe('YouTube job client', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('points at the backend origin in dev', () => {
    // jsdom runs the dev build: the app is on 5173, the backend on 8000.
    expect(apiBase()).toBe('http://localhost:8000')
  })

  it('posts the url and returns the job id', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 'abc123' }))

    await expect(startJob('https://youtu.be/dQw4w9WgXcQ')).resolves.toBe('abc123')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [requestUrl, init] = fetchMock.mock.calls[0]
    expect(requestUrl).toBe(`${apiBase()}/api/jobs`)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      url: 'https://youtu.be/dQw4w9WgXcQ',
    })
  })

  it('surfaces the message the server rejected it with', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ detail: 'Please paste a YouTube link.' }, 400)
    )

    await expect(startJob('not a url')).rejects.toThrow('Please paste a YouTube link.')
  })

  it('says the backend is unreachable when the fetch itself fails', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await expect(startJob('https://youtu.be/x')).rejects.toThrow(
      /Backend not reachable/
    )
  })

  it('reports server progress and returns the song when done, without a midi download', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'job1' }))
      .mockResolvedValueOnce(
        json({ status: 'done', message: 'Done', title: 'My Song' })
      )
    const progress: string[] = []

    const result = await importYouTube('https://youtu.be/x', (m) =>
      progress.push(m)
    )

    expect(progress).toEqual(['Queued', 'Done'])
    expect(result).toEqual({ id: 'job1', title: 'My Song' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(requestedMidi()).toBe(false)
  })

  it('keeps polling while the job is still running', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'job1' }))
      .mockResolvedValueOnce(
        json({ status: 'running', message: 'Downloading audio...', title: null })
      )
      .mockResolvedValueOnce(
        json({ status: 'running', message: 'Transcribing...', title: 'T' })
      )
      .mockResolvedValueOnce(
        json({ status: 'done', message: 'Done', title: 'T' })
      )
    const progress: string[] = []

    const result = await importYouTube(
      'https://youtu.be/x',
      (m) => progress.push(m),
      0
    )

    expect(progress).toEqual([
      'Queued',
      'Downloading audio...',
      'Transcribing...',
      'Done',
    ])
    expect(result).toEqual({ id: 'job1', title: 'T' })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(requestedMidi()).toBe(false)
  })

  it('names the song with the fallback title when the job has none', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'done', message: 'Done', title: null })
    )

    await expect(waitForJob('job1', () => {}, 0, 'Practice take')).resolves.toEqual({
      id: 'job1',
      title: 'Practice take',
    })
    fetchMock.mockResolvedValueOnce(json({ status: 'done', message: 'Done', title: null }))
    await expect(waitForJob('job2', () => {}, 0)).resolves.toEqual({
      id: 'job2',
      title: 'YouTube song',
    })
  })

  it('fails with the message the server reported', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'job1' }))
      .mockResolvedValueOnce(
        json({
          status: 'error',
          message: 'Video is longer than 15 minutes.',
          title: null,
        })
      )

    await expect(
      importYouTube('https://youtu.be/x', () => {}, 0)
    ).rejects.toThrow('Video is longer than 15 minutes.')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('reads job status fields defensively', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ status: 'running', message: 42, title: null })
    )

    const job = await getJob('job1')
    expect(job).toEqual({ status: 'running', message: '', title: null })
  })
})
