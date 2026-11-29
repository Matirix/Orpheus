import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Midi } from '@tonejs/midi'
import { Orpheus } from '../../src/ui/Orpheus'
import { parseMidi } from '../../src/songs/midi'
import { json, songServer, stubFetch } from '../helpers/songServer'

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

describe('a converted song', () => {
  beforeEach(() => {
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    const bytes = new Uint8Array(midiBytes())
    stubFetch(songServer().handle, (input, init) => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, '').split('?')[0]
      const method = init?.method ?? 'GET'
      if (path === '/api/jobs' && method === 'POST') return json({ id: 'job1' })
      if (path === '/api/transcribe' && method === 'POST') return json({ id: 'job1' })
      if (path === '/api/jobs/job1/midi') return new Response(bytes)
      if (path === '/api/jobs/job1') return json({ status: 'done', message: 'Done', title: 'Tune' })
      return null
    })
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
