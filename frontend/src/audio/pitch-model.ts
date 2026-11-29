import * as tf from '@tensorflow/tfjs'

export const MODEL_SAMPLE_RATE = 22050
export const MODEL_WINDOW = 43844
export const MODEL_HOP = 256
export const MODEL_FRAMES = 172
export const MODEL_PITCHES = 88
export const MODEL_LOW_MIDI = 21

const MODEL_URL = '/model/model.json'
const OUTPUT_NAMES = ['Identity_1', 'Identity_2']
const OUTPUT_SIZE = MODEL_FRAMES * MODEL_PITCHES

/** Row-major [frame * 88 + (midi - 21)]. */
export interface ModelOutput {
  readonly frames: Float32Array
  readonly onsets: Float32Array
}

/** The small part of tf.GraphModel used here, so tests can use a fake. */
export interface GraphModelLike {
  execute(input: tf.Tensor, outputs: string[]): tf.Tensor | tf.Tensor[]
  dispose(): void
}

async function readOutput(tensor: tf.Tensor): Promise<Float32Array> {
  const values = await tensor.data()
  if (values.length !== OUTPUT_SIZE) {
    throw new Error(
      `Model output has ${values.length} values, expected ${OUTPUT_SIZE}.`
    )
  }
  return Float32Array.from(values)
}

export class PitchModel {
  private model: GraphModelLike | null = null
  private loading: Promise<void> | null = null
  private generation = 0
  private running = false
  /** The model dispose() found in use. It is freed when that run ends. */
  private freeAfterRun: GraphModelLike | null = null
  private readonly loadModel: () => Promise<GraphModelLike>

  constructor(
    load: () => Promise<GraphModelLike> = () => tf.loadGraphModel(MODEL_URL)
  ) {
    this.loadModel = load
  }

  load(): Promise<void> {
    if (!this.loading) {
      const attempt: Promise<void> = this.loadAndWarm(this.generation).catch(
        (err: unknown) => {
          if (this.loading === attempt) this.loading = null
          throw err
        }
      )
      this.loading = attempt
    }
    return this.loading
  }

  async run(samples: Float32Array): Promise<ModelOutput> {
    if (samples.length !== MODEL_WINDOW) {
      throw new RangeError(
        `Expected ${MODEL_WINDOW} samples, got ${samples.length}.`
      )
    }
    const model = this.model
    if (!model) throw new Error('Model is not loaded.')
    if (this.running) throw new Error('A model run is already in progress.')
    this.running = true
    try {
      return await this.infer(model, samples)
    } finally {
      this.running = false
      const stale = this.freeAfterRun
      this.freeAfterRun = null
      stale?.dispose()
    }
  }

  dispose(): void {
    this.generation++
    this.loading = null
    const model = this.model
    this.model = null
    if (!model) return
    if (this.running) this.freeAfterRun = model
    else model.dispose()
  }

  private async loadAndWarm(generation: number): Promise<void> {
    let loaded: GraphModelLike | null = null
    try {
      loaded = await this.loadModel()
      if (generation === this.generation) {
        await this.infer(loaded, new Float32Array(MODEL_WINDOW))
      }
      if (generation !== this.generation) {
        throw new Error('Model was disposed while loading.')
      }
      this.model = loaded
    } catch (err) {
      loaded?.dispose()
      throw err
    }
  }

  private async infer(
    model: GraphModelLike,
    samples: Float32Array
  ): Promise<ModelOutput> {
    const tensors: tf.Tensor[] = []
    try {
      const input = tf.tensor(samples, [1, MODEL_WINDOW, 1])
      tensors.push(input)
      const result = model.execute(input, OUTPUT_NAMES)
      const outputs = Array.isArray(result) ? result : [result]
      tensors.push(...outputs)
      if (outputs.length !== 2) {
        throw new Error(`Model returned ${outputs.length} outputs, expected 2.`)
      }
      const [frames, onsets] = await Promise.all(outputs.map(readOutput))
      return { frames: frames as Float32Array, onsets: onsets as Float32Array }
    } finally {
      for (const tensor of new Set(tensors)) {
        if (!tensor.isDisposed) tensor.dispose()
      }
    }
  }
}
