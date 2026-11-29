import { afterEach, describe, expect, it, vi } from 'vitest'
import { CAPTURE_BATCH, CAPTURE_WORKLET_SRC } from '../../src/audio/worklet'

interface Batch {
  frame: number
  samples: Float32Array
}

interface FakeProcessor {
  process(inputs: Float32Array[][]): boolean
  port: { postMessage: ReturnType<typeof vi.fn> }
}

class FakeBase {
  readonly port = { postMessage: vi.fn() }
}

/** Loads the real worklet source with fake AudioWorklet globals and returns one processor. */
function makeProcessor(): FakeProcessor {
  const register = vi.fn()
  new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    CAPTURE_WORKLET_SRC
  )(FakeBase, register)
  expect(register).toHaveBeenCalledWith('orpheus-capture', expect.any(Function))
  const Ctor = register.mock.calls[0]?.[1] as new () => FakeProcessor
  return new Ctor()
}

/** Feeds one block of `length` samples whose values are its absolute sample numbers. */
function feed(
  proc: FakeProcessor,
  frame: number,
  length: number,
  first: number
): number {
  vi.stubGlobal('currentFrame', frame)
  const block = new Float32Array(length)
  for (let i = 0; i < length; i++) block[i] = first + i
  proc.process([[block]])
  return first + length
}

/** Batches posted so far, in order. */
function posted(proc: FakeProcessor): Batch[] {
  return proc.port.postMessage.mock.calls.map((call) => call[0] as Batch)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('capture worklet', () => {
  it('posts contiguous 512-sample batches', () => {
    const proc = makeProcessor()
    let value = 0
    for (let b = 0; b < 8; b++) {
      value = feed(proc, 1000 + b * 128, 128, value)
    }

    const batches = posted(proc)
    expect(batches.map((batch) => batch.frame)).toEqual([1000, 1512])
    expect(
      batches.every((batch) => batch.samples.length === CAPTURE_BATCH)
    ).toBe(true)
    // Values were numbered across blocks, so batch k starts at sample 512k.
    expect(batches[1]?.samples[0]).toBe(512)
    expect(batches[1]?.samples[511]).toBe(1023)
  })

  it('restarts an incomplete batch after a discontinuity', () => {
    const proc = makeProcessor()
    let value = 0
    for (let b = 0; b < 3; b++) {
      value = feed(proc, b * 128, 128, value)
    }
    // Frame 5000 follows no earlier block, so the 384 samples before it are dropped.
    value = 5000
    for (let b = 0; b < 4; b++) {
      value = feed(proc, 5000 + b * 128, 128, value)
    }

    const batches = posted(proc)
    expect(batches).toHaveLength(1)
    expect(batches[0]?.frame).toBe(5000)
    expect(batches[0]?.samples[0]).toBe(5000)
  })

  it('supports other block sizes', () => {
    const proc = makeProcessor()
    const sizes = [100, 300, 50, 62, 200, 312]
    let frame = 0
    let value = 0
    for (const size of sizes) {
      value = feed(proc, frame, size, value)
      frame += size
    }

    const batches = posted(proc)
    expect(batches.map((batch) => batch.frame)).toEqual([0, 512])
    expect(batches[0]?.samples[511]).toBe(511)
    expect(batches[1]?.samples[0]).toBe(512)
    expect(batches[1]?.samples[511]).toBe(1023)
  })

  it('transfers each batch buffer', () => {
    const proc = makeProcessor()
    let value = 0
    for (let b = 0; b < 8; b++) {
      value = feed(proc, b * 128, 128, value)
    }

    const [first, second] = proc.port.postMessage.mock.calls
    const [firstMessage, firstTransfer] = first ?? []
    const [secondMessage, secondTransfer] = second ?? []
    expect(firstTransfer).toEqual([(firstMessage as Batch).samples.buffer])
    expect(secondTransfer).toEqual([(secondMessage as Batch).samples.buffer])
    expect((secondMessage as Batch).samples.buffer).not.toBe(
      (firstMessage as Batch).samples.buffer
    )
  })
})
