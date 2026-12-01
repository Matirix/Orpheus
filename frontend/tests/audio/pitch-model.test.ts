import * as tf from '@tensorflow/tfjs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  MODEL_FRAMES,
  MODEL_PITCHES,
  MODEL_WINDOW,
  PitchModel,
  type GraphModelLike,
} from '../../src/audio/pitch-model'

beforeAll(async () => {
  await tf.setBackend('cpu')
  await tf.ready()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/**
 * A fake graph. Each execute makes two real [1, 172, 88] outputs. While `hold` is set,
 * reading them waits for it, so a test can keep a run in progress.
 */
function fakeGraph(options: { outputs?: () => tf.Tensor[] } = {}) {
  const hold: { gate: Promise<void> | null } = { gate: null }
  const execute = vi.fn<(input: tf.Tensor, names: string[]) => tf.Tensor[]>(
    () => {
      const outs = options.outputs
        ? options.outputs()
        : [
            tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
            tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
          ]
      const gate = hold.gate
      if (gate) {
        for (const t of outs) {
          t.data = (async () => {
            await gate
            return new Float32Array(MODEL_FRAMES * MODEL_PITCHES)
          }) as tf.Tensor['data']
        }
      }
      return outs
    }
  )
  const graph: GraphModelLike & {
    execute: typeof execute
    dispose: ReturnType<typeof vi.fn>
  } = {
    execute,
    dispose: vi.fn(),
  }
  return { graph, hold }
}

const silence = () => new Float32Array(MODEL_WINDOW)

describe('PitchModel', () => {
  it('runs the graph once for frames and onsets', async () => {
    const { graph } = fakeGraph()
    const model = new PitchModel(async () => graph)
    await model.load()
    graph.execute.mockClear()

    const out = await model.run(silence())

    expect(graph.execute).toHaveBeenCalledTimes(1)
    const [input, names] = graph.execute.mock.calls[0] ?? []
    expect(input?.shape).toEqual([1, MODEL_WINDOW, 1])
    expect(names).toEqual(['Identity_1', 'Identity_2'])
    expect(out.frames).toHaveLength(MODEL_FRAMES * MODEL_PITCHES)
    expect(out.onsets).toHaveLength(MODEL_FRAMES * MODEL_PITCHES)
  })

  it('keeps the tensor count flat over 200 runs', async () => {
    const { graph } = fakeGraph()
    const model = new PitchModel(async () => graph)
    await model.load()
    const before = tf.memory().numTensors

    for (let i = 0; i < 200; i++) {
      await model.run(silence())
    }

    expect(tf.memory().numTensors).toBe(before)
    model.dispose()
  })

  it('frees tensors after bad output', async () => {
    const { graph } = fakeGraph()
    const model = new PitchModel(async () => graph)
    await model.load()
    const before = tf.memory().numTensors
    const extra: tf.Tensor[] = []
    graph.execute.mockImplementationOnce(() => {
      extra.push(tf.zeros([1, 10]), tf.zeros([1, 10]), tf.zeros([1, 10]))
      return extra
    })

    await expect(model.run(silence())).rejects.toThrow(
      'Model returned 3 outputs, expected 2.'
    )

    expect(tf.memory().numTensors).toBe(before)
    expect(extra.every((t) => t.isDisposed)).toBe(true)

    // Two outputs of the wrong size.
    const small = [tf.zeros([1, 10]), tf.zeros([1, 10])]
    graph.execute.mockImplementationOnce(() => small)
    await expect(model.run(silence())).rejects.toThrow(
      'Model output has 10 values'
    )
    expect(small.every((t) => t.isDisposed)).toBe(true)
    expect(tf.memory().numTensors).toBe(before)
    model.dispose()
  })

  it('frees tensors after a failed read', async () => {
    const { graph } = fakeGraph()
    const model = new PitchModel(async () => graph)
    await model.load()
    const before = tf.memory().numTensors
    const outs = [
      tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
      tf.zeros([1, MODEL_FRAMES, MODEL_PITCHES]),
    ]
    vi.spyOn(outs[0] as tf.Tensor, 'data').mockRejectedValue(
      new Error('read failed')
    )
    graph.execute.mockImplementationOnce(() => outs)

    await expect(model.run(silence())).rejects.toThrow('read failed')

    expect(tf.memory().numTensors).toBe(before)
    expect(outs.every((t) => t.isDisposed)).toBe(true)
    model.dispose()
  })

  it('rejects invalid and overlapping runs', async () => {
    const { graph, hold } = fakeGraph()
    const model = new PitchModel(async () => graph)
    await model.load()

    await expect(model.run(new Float32Array(10))).rejects.toThrow(RangeError)

    const gate = deferred<void>()
    hold.gate = gate.promise
    const first = model.run(silence())
    await expect(model.run(silence())).rejects.toThrow(
      'A model run is already in progress.'
    )
    gate.resolve()
    await first
    model.dispose()

    await expect(model.run(silence())).rejects.toThrow('Model is not loaded.')
  })

  it('shares loading and retries after failure', async () => {
    const { graph } = fakeGraph()
    const loader = vi
      .fn<() => Promise<GraphModelLike>>()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue(graph)
    const model = new PitchModel(loader)

    const a = model.load()
    const b = model.load()
    expect(a).toBe(b)
    await expect(a).rejects.toThrow('network down')

    await model.load()
    expect(loader).toHaveBeenCalledTimes(2)
    // The warm-up ran once, on the successful load.
    expect(graph.execute).toHaveBeenCalledTimes(1)
    model.dispose()
  })

  it('disposes safely during loading', async () => {
    const { graph } = fakeGraph()
    const gate = deferred<GraphModelLike>()
    const loader = vi
      .fn<() => Promise<GraphModelLike>>()
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValue(graph)
    const model = new PitchModel(loader)

    const pending = model.load()
    model.dispose()
    gate.resolve(graph)

    await expect(pending).rejects.toThrow('Model was disposed while loading.')
    expect(graph.dispose).toHaveBeenCalledTimes(1)
    expect(graph.execute).not.toHaveBeenCalled()

    await model.load()
    expect(loader).toHaveBeenCalledTimes(2)
    model.dispose()
  })

  it('waits for an active run before disposing', async () => {
    const { graph, hold } = fakeGraph()
    const model = new PitchModel(async () => graph)
    await model.load()

    const gate = deferred<void>()
    hold.gate = gate.promise
    const run = model.run(silence())
    model.dispose()

    expect(graph.dispose).not.toHaveBeenCalled()
    await expect(model.run(silence())).rejects.toThrow('Model is not loaded.')

    gate.resolve()
    await run
    expect(graph.dispose).toHaveBeenCalledTimes(1)

    model.dispose()
    expect(graph.dispose).toHaveBeenCalledTimes(1)
  })
})
