import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { render, waitFor } from '@testing-library/react'
import { BasicPitchDetector } from '../../src/audio/basic-pitch-detector'
import { Orpheus } from '../../src/ui/Orpheus'
import { songServer, stubFetch } from '../helpers/songServer'

// The real detector class, with spies. A module mock cannot supply the second
// instance that StrictMode creates, so this file checks the real class instead.
describe('detector under StrictMode', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('disposes an abandoned detector in StrictMode', async () => {
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    stubFetch(songServer().handle)
    const preload = vi.spyOn(BasicPitchDetector.prototype, 'preload')
    const dispose = vi.spyOn(BasicPitchDetector.prototype, 'dispose')
    const onEvent = vi.spyOn(BasicPitchDetector.prototype, 'onEvent')

    render(
      <StrictMode>
        <Orpheus />
      </StrictMode>
    )
    await waitFor(() => expect(dispose).toHaveBeenCalledTimes(1))
    expect(preload).toHaveBeenCalledTimes(1)
    // one detector is abandoned and disposed; the live one is connected once, and it is the one preloaded
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(dispose.mock.contexts[0]).not.toBe(preload.mock.contexts[0])
    expect(onEvent.mock.contexts[0]).toBe(preload.mock.contexts[0])
  })
})
