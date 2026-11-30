import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { setContext } = vi.hoisted(() => ({ setContext: vi.fn() }))
// Tone is replaced: the clock must never ask Tone for the time, so only setContext exists.
vi.mock('tone', () => ({ setContext }))

import { ToneAudioClock } from '../../src/playback/clock'

interface FakeOscillator {
  frequency: { value: number }
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  onended: (() => void) | null
}

interface FakeGain {
  gain: {
    setValueAtTime: ReturnType<typeof vi.fn>
    linearRampToValueAtTime: ReturnType<typeof vi.fn>
    exponentialRampToValueAtTime: ReturnType<typeof vi.fn>
  }
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

class FakeAudioContext {
  static last: FakeAudioContext | null = null
  currentTime = 0
  destination = {}
  state = 'suspended'
  oscillators: FakeOscillator[] = []
  gains: FakeGain[] = []
  resume = vi.fn(async () => {
    this.state = 'running'
  })

  constructor() {
    FakeAudioContext.last = this
  }

  createOscillator(): OscillatorNode {
    const node: FakeOscillator = {
      frequency: { value: 0 },
      start: vi.fn(),
      stop: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      onended: null,
    }
    this.oscillators.push(node)
    return node as unknown as OscillatorNode
  }

  createGain(): GainNode {
    const node: FakeGain = {
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }
    this.gains.push(node)
    return node as unknown as GainNode
  }
}

function contextOf(clock: ToneAudioClock): FakeAudioContext {
  return clock.context() as unknown as FakeAudioContext
}

describe('ToneAudioClock', () => {
  beforeEach(() => {
    setContext.mockClear()
    FakeAudioContext.last = null
    vi.stubGlobal('AudioContext', FakeAudioContext)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('resumes inside the user gesture', async () => {
    const clock = new ToneAudioClock()
    const started = clock.start()
    // resume() must already have been called, before the first await
    expect(FakeAudioContext.last?.resume).toHaveBeenCalledTimes(1)
    await started
    expect(clock.isReady()).toBe(true)
  })

  it('attaches Tone to one native context', async () => {
    const clock = new ToneAudioClock()
    await Promise.all([clock.start(), clock.start()])
    await clock.start()
    expect(setContext).toHaveBeenCalledTimes(1)
    expect(setContext).toHaveBeenCalledWith(clock.context())
  })

  it('has no look-ahead', () => {
    const clock = new ToneAudioClock()
    expect(clock.now()).toBe(0) // no context exists yet
    contextOf(clock).currentTime = 5
    expect(clock.now()).toBe(5)
  })

  it('cleans up metronome clicks', () => {
    const clock = new ToneAudioClock()
    const ctx = contextOf(clock)
    clock.click(1, true)
    const osc = ctx.oscillators[0]
    const gain = ctx.gains[0]
    expect(osc?.frequency.value).toBe(1500)
    expect(osc?.start).toHaveBeenCalledWith(1)
    expect(osc?.stop).toHaveBeenCalledWith(1.035)
    expect(osc?.disconnect).not.toHaveBeenCalled()
    osc?.onended?.()
    expect(osc?.disconnect).toHaveBeenCalledTimes(1)
    expect(gain?.disconnect).toHaveBeenCalledTimes(1)
  })

  it('replaces voices safely', () => {
    const clock = new ToneAudioClock()
    const old = {
      triggerAttackRelease: vi.fn(),
      releaseAll: vi.fn(() => {
        throw new Error('already gone')
      }),
      dispose: vi.fn(),
    }
    const next = { triggerAttackRelease: vi.fn(), releaseAll: vi.fn() }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    clock.setVoice(old)
    clock.setVoice(old) // the same voice again does nothing
    expect(old.dispose).not.toHaveBeenCalled()

    clock.setVoice(next)
    expect(old.releaseAll).toHaveBeenCalledTimes(1)
    expect(old.dispose).toHaveBeenCalledTimes(1) // disposed once, even though releaseAll failed
    expect(warn).toHaveBeenCalled()
    expect(next.releaseAll).not.toHaveBeenCalled()

    clock.triggerAttackRelease(60, 1)
    expect(next.triggerAttackRelease).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('plays a past click now, not in the past', () => {
    const clock = new ToneAudioClock()
    const ctx = contextOf(clock)
    ctx.currentTime = 4
    clock.click(1, false)
    expect(ctx.oscillators[0]?.start).toHaveBeenCalledWith(4)
    expect(ctx.oscillators[0]?.frequency.value).toBe(1000)
  })
})
