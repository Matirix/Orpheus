import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { songServer, stubFetch } from '../helpers/songServer'

const seen = vi.hoisted(() => ({ props: {} as Record<string, Record<string, unknown>> }))

// Each panel records the props it was given; the panels themselves are placeholders for now.
vi.mock('../../src/ui/panels/ResultsPanel', () => ({
  ResultsPanel: (p: Record<string, unknown>) => {
    seen.props.ResultsPanel = p
    return null
  },
}))
vi.mock('../../src/ui/panels/MicSetupPanel', () => ({
  MicSetupPanel: (p: Record<string, unknown>) => {
    seen.props.MicSetupPanel = p
    return null
  },
}))
vi.mock('../../src/ui/panels/RhythmPanel', () => ({
  RhythmPanel: (p: Record<string, unknown>) => {
    seen.props.RhythmPanel = p
    return null
  },
}))

import { Orpheus } from '../../src/ui/Orpheus'

describe('panels', () => {
  beforeEach(() => {
    window.localStorage.clear()
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null
    ) as unknown as HTMLCanvasElement['getContext']
    stubFetch(songServer().handle)
    seen.props = {}
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('gives every panel the shared services', async () => {
    render(<Orpheus />)
    const names = ['ResultsPanel', 'MicSetupPanel', 'RhythmPanel'] as const
    for (const name of names) {
      expect(seen.props[name], name).toBeDefined()
    }
    const [a, b, c] = names.map((n) => seen.props[n] as Record<string, unknown>)
    // the same engine, clock and detector accessor everywhere
    expect(a?.engine).toBe(b?.engine)
    expect(b?.engine).toBe(c?.engine)
    expect(a?.clock).toBe(c?.clock)
    expect(a?.getDetector).toBe(b?.getDetector)
    expect(b?.getDetector).toBe(c?.getDetector)
    // and that accessor always gives the same live detector
    const get = a?.getDetector as () => Promise<unknown>
    expect(await get()).toBe(await get())
    expect(a?.song).not.toBeNull()
  })
})
