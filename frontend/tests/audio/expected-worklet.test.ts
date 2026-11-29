import { afterEach, describe, expect, it, vi } from 'vitest'

const RATE = 44100
const MIDI = 60
const BLOCK = 128

interface Port {
  onmessage: ((e: { data: unknown }) => void) | null
  postMessage: ReturnType<typeof vi.fn>
}

interface FakeProcessor {
  process(inputs: Float32Array[][]): boolean
  port: Port
}

class FakeBase {
  readonly port: Port = { onmessage: null, postMessage: vi.fn() }
}

/** Imports the real worklet with fake globals, then returns one processor. */
async function loadProcessor(): Promise<FakeProcessor> {
  vi.resetModules()
  const register = vi.fn()
  vi.stubGlobal('AudioWorkletProcessor', FakeBase)
  vi.stubGlobal('registerProcessor', register)
  vi.stubGlobal('sampleRate', RATE)
  vi.stubGlobal('currentFrame', 0)
  await import('../../src/audio/expected.worklet')
  expect(register).toHaveBeenCalledWith(
    'orpheus-expected',
    expect.any(Function)
  )
  const Ctor = register.mock.calls[0]?.[1] as new () => FakeProcessor
  return new Ctor()
}

/** Quiet noise, then a C4 attack, in blocks of 128 frames. */
function feedNote(proc: FakeProcessor, seconds: number): void {
  let seed = 3
  let frame = 0
  for (let at = 0; at < seconds * RATE; at += BLOCK) {
    const block = new Float32Array(BLOCK)
    for (let i = 0; i < BLOCK; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const noise = ((seed / 4294967296) * 2 - 1) * 0.0001
      const t = (at + i - 0.3 * RATE) / RATE
      let note = 0
      if (t >= 0) {
        const f0 = 440 * 2 ** ((MIDI - 69) / 12)
        for (let h = 1; h <= 8; h++) {
          note += (0.1 / h) * Math.sin(2 * Math.PI * h * f0 * t)
        }
        note *= Math.min(1, t / 0.002) * Math.exp(-3 * t)
      }
      block[i] = noise + note
    }
    vi.stubGlobal('currentFrame', frame)
    proc.process([[block]])
    frame += BLOCK
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('expected-note worklet', () => {
  it('keeps audio alive after bad messages and missing input', async () => {
    const proc = await loadProcessor()
    const send = (data: unknown) => proc.port.onmessage?.({ data })

    expect(() => {
      send(null)
      send(undefined)
      send({ type: 'bogus' })
      send({ type: 'expected', midis: 'not a list' })
      send({ type: 'gate', rms: Number.NaN })
      send({ type: 'gate', rms: 5 })
    }).not.toThrow()
    expect(proc.process([])).toBe(true)
    expect(proc.process([[]])).toBe(true)
    expect(proc.process([[new Float32Array(0)]])).toBe(true)
  })

  it('posts a hit for an expected note', async () => {
    const proc = await loadProcessor()
    proc.port.onmessage?.({ data: { type: 'expected', midis: [60] } })
    feedNote(proc, 1)

    const hits = proc.port.postMessage.mock.calls.map(
      (c) => c[0] as { type: string; midi: number }
    )
    expect(hits.filter((h) => h.type === 'hit').map((h) => h.midi)).toEqual([
      60,
    ])
  })
})
