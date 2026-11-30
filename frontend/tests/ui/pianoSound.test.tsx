import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { loadVoice } from '../../src/playback/sampler'
import type { PianoVoice } from '../../src/playback/clock'
import { songServer, stubFetch } from '../helpers/songServer'

const { setContext } = vi.hoisted(() => ({ setContext: vi.fn() }))
// Tone is replaced: the page only needs it attached to the native context.
vi.mock('tone', () => ({ setContext }))
vi.mock('../../src/playback/sampler', () => ({ loadVoice: vi.fn() }))

function voice(): PianoVoice & {
  releaseAll: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
} {
  return {
    triggerAttackRelease: vi.fn(),
    releaseAll: vi.fn(),
    dispose: vi.fn(),
  }
}

/** Counts how often the page resumes the audio context, so a test can see it happen inside the tap. */
class FakeAudioContext {
  static resumes = 0
  currentTime = 0
  destination = {}
  state = 'suspended'
  resume(): Promise<void> {
    FakeAudioContext.resumes++
    this.state = 'running'
    return Promise.resolve()
  }
}

describe('piano sound', () => {
  beforeEach(() => {
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    FakeAudioContext.resumes = 0
    vi.stubGlobal('AudioContext', FakeAudioContext)
    setContext.mockClear()
    vi.mocked(loadVoice).mockReset()
    stubFetch(songServer().handle)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('retries the piano without reloading', async () => {
    const simple = voice()
    const piano = voice()
    vi.mocked(loadVoice)
      .mockResolvedValueOnce({ voice: simple, sampled: false, error: 'missing' })
      .mockResolvedValueOnce({ voice: piano, sampled: true })

    render(<Orpheus />)
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }))
    await waitFor(() => expect(screen.getByText(/could not be loaded/)).toBeTruthy())
    // Retry is disabled during playback, so stop first.
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Retry piano sounds' }))

    await waitFor(() => expect(screen.getByText('Piano sound')).toBeTruthy())
    expect(loadVoice).toHaveBeenCalledTimes(2)
    expect(simple.dispose).toHaveBeenCalledTimes(1)
    expect(piano.dispose).not.toHaveBeenCalled()
  })

  it('keeps a working sound when retry fails', async () => {
    const first = voice()
    const second = voice()
    vi.mocked(loadVoice)
      .mockResolvedValueOnce({ voice: first, sampled: false, error: 'missing' })
      .mockResolvedValueOnce({ voice: second, sampled: false, error: 'still missing' })

    render(<Orpheus />)
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }))
    await waitFor(() => expect(screen.getByText(/could not be loaded/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Retry piano sounds' }))

    await waitFor(() => expect(second.dispose).toHaveBeenCalledTimes(1))
    expect(first.dispose).not.toHaveBeenCalled()
    expect(screen.getByText(/could not be loaded/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry piano sounds' })).toBeEnabled()
  })

  it('loads one voice inside the user gesture', async () => {
    const piano = voice()
    let finish: (value: { voice: PianoVoice; sampled: boolean }) => void = () => {}
    vi.mocked(loadVoice).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      })
    )

    render(<Orpheus />)
    const listen = screen.getByRole('button', { name: 'Listen' })
    fireEvent.click(listen)
    // The audio resumes during the click, before the first wait.
    expect(FakeAudioContext.resumes).toBe(1)
    // A second Listen while the first is loading shares that request.
    fireEvent.click(listen)
    await waitFor(() => expect(loadVoice).toHaveBeenCalledTimes(1))
    finish({ voice: piano, sampled: true })

    await waitFor(() => expect(screen.getByText('Piano sound')).toBeTruthy())
    expect(loadVoice).toHaveBeenCalledTimes(1)

    // From the synth fallback: Retry starts one load, and a Listen while it is pending shares it.
    cleanup()
    FakeAudioContext.resumes = 0
    vi.mocked(loadVoice).mockReset()
    vi.mocked(loadVoice).mockResolvedValueOnce({ voice: voice(), sampled: false, error: 'missing' })
    let finishRetry: (value: { voice: PianoVoice; sampled: boolean }) => void = () => {}
    vi.mocked(loadVoice).mockReturnValueOnce(
      new Promise((resolve) => {
        finishRetry = resolve
      })
    )
    render(<Orpheus />)
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }))
    await waitFor(() => expect(screen.getByText(/could not be loaded/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))

    FakeAudioContext.resumes = 0
    fireEvent.click(screen.getByRole('button', { name: 'Retry piano sounds' }))
    // The audio resumes during the Retry click, before its first wait.
    expect(FakeAudioContext.resumes).toBe(1)
    await waitFor(() => expect(loadVoice).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }))
    finishRetry({ voice: voice(), sampled: true })

    await waitFor(() => expect(screen.getByText('Piano sound')).toBeTruthy())
    expect(loadVoice).toHaveBeenCalledTimes(2)
  })

  it('disposes a voice loaded after unmount', async () => {
    const late = voice()
    let finish: (value: { voice: PianoVoice; sampled: boolean }) => void = () => {}
    vi.mocked(loadVoice).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      })
    )

    const { unmount } = render(<Orpheus />)
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }))
    await waitFor(() => expect(loadVoice).toHaveBeenCalledTimes(1))
    unmount()
    finish({ voice: late, sampled: true })

    await waitFor(() => expect(late.dispose).toHaveBeenCalledTimes(1))
    expect(late.triggerAttackRelease).not.toHaveBeenCalled()
  })
})
