import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { render, waitFor } from '@testing-library/react'
import { BasicPitchDetector } from '../../src/audio/basic-pitch-detector'
import { Orpheus } from '../../src/ui/Orpheus'
import { songServer, stubFetch } from '../helpers/songServer'

// The real detector class, with spies: StrictMode runs the mount effects twice,
// so one detector is abandoned and disposed, and the other is preloaded and kept.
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

    render(
      <StrictMode>
        <Orpheus />
      </StrictMode>
    )
    await waitFor(() => expect(dispose).toHaveBeenCalledTimes(1))
    expect(preload).toHaveBeenCalledTimes(1)
  })
})
