import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Midi } from '@tonejs/midi'
import { Orpheus } from '../../src/ui/Orpheus'
import { library } from '../../src/songs/library'
import { parseMidi } from '../../src/songs/midi'
import { json, stubFetch } from '../helpers/songServer'

// Wrap the real parser so the test can see what the view asked for and what it got.
vi.mock('../../src/songs/midi', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/songs/midi')>()
  return { parseMidi: vi.fn(real.parseMidi) }
})

function midiBytes(): ArrayBuffer {
  const midi = new Midi()
  midi.header.setTempo(90)
  midi.addTrack().addNote({ midi: 60, time: 0, duration: 1 })
  return midi.toArray().buffer as ArrayBuffer
}

/** A finished job is a library song under the job's id: raw MIDI, as the server keeps it. */
function transcriptionServer(jobId: string) {
  let finished = false
  const bytes = new Uint8Array(midiBytes())
  return (input: RequestInfo | URL, init?: RequestInit): Response | null => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
    const method = init?.method ?? 'GET'
    if (path === '/api/jobs' && method === 'POST') return json({ id: jobId })
    if (path === '/api/transcribe' && method === 'POST') return json({ id: jobId })
    if (path === `/api/jobs/${jobId}`) {
      finished = true
      return json({ status: 'done', message: 'Done', title: 'Tune' })
    }
    if (path === '/api/songs' && method === 'GET') {
      return json(
        finished ? [{ id: jobId, title: 'Tune', created: null, kind: 'midi', draft: false }] : []
      )
    }
    if (path === `/api/songs/${jobId}`) {
      return new Response(bytes, { headers: { 'Content-Type': 'audio/midi' } })
    }
    return null
  }
}

describe('a converted song', () => {
  beforeEach(() => {
    window.localStorage.clear()
    // The library is one module-wide cache; a song loaded by an earlier test must not be reused.
    library.invalidate('job1')
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    stubFetch(transcriptionServer('job1'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(parseMidi).mockClear()
  })

  it('is parsed as a transcription, so its tempo is not trusted', async () => {
    render(<Orpheus />)
    fireEvent.change(screen.getByLabelText(/YouTube/i), {
      target: { value: 'https://youtu.be/dQw4w9WgXcQ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Convert' }))
    await waitFor(() => expect(screen.getByText('Loaded "Tune"')).toBeTruthy())

    expect(parseMidi).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'transcription')
    const result = await vi.mocked(parseMidi).mock.results[0]?.value
    expect(result?.source).toBe('transcription')
    expect(result?.bpmTrusted).toBe(false)
  })

  it('is parsed as a transcription when it is an uploaded recording', async () => {
    render(<Orpheus />)
    const recording = new File([new Uint8Array([1, 2, 3])], 'take.wav', { type: 'audio/wav' })
    fireEvent.change(screen.getByLabelText('Load file'), { target: { files: [recording] } })
    await waitFor(() => expect(screen.getByText('Loaded "Tune"')).toBeTruthy())

    expect(parseMidi).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'transcription')
    const result = await vi.mocked(parseMidi).mock.results[0]?.value
    expect(result?.source).toBe('transcription')
    expect(result?.bpmTrusted).toBe(false)
  })
})
