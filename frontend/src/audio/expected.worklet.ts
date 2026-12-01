import { ExpectedNoteCore } from './expected-core'
import type {
  ExpectedWorkletInput,
  ExpectedWorkletOutput,
} from './expected-messages'

// Only the worklet globals used here. The DOM lib does not declare them.
declare class AudioWorkletProcessor {
  readonly port: MessagePort
  constructor()
}
declare function registerProcessor(
  name: string,
  ctor: new () => AudioWorkletProcessor
): void
declare const sampleRate: number
declare const currentFrame: number

class OrpheusExpected extends AudioWorkletProcessor {
  private readonly core = new ExpectedNoteCore(sampleRate)
  private readonly onHit = (
    midi: number,
    frame: number,
    confidence: number
  ): void => {
    const out: ExpectedWorkletOutput = { type: 'hit', midi, frame, confidence }
    this.port.postMessage(out)
  }

  constructor() {
    super()
    this.port.onmessage = (e: MessageEvent<ExpectedWorkletInput>) =>
      this.receive(e.data)
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0]
    if (channel) this.core.process(channel, currentFrame, this.onHit)
    return true
  }

  private receive(data: ExpectedWorkletInput): void {
    try {
      if (data.type === 'expected') this.core.setExpected(data.midis)
      else if (data.type === 'gate') this.core.setGate(data.rms)
    } catch {
      // Invalid messages are ignored so that audio keeps running.
    }
  }
}

registerProcessor('orpheus-expected', OrpheusExpected)
