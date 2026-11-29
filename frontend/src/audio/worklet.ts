export const CAPTURE_BATCH = 512

export interface CaptureBatch {
  readonly frame: number // context frame of samples[0]
  readonly samples: Float32Array // exactly CAPTURE_BATCH values
}

/**
 * A string, because an AudioWorklet module cannot import. Registers 'orpheus-capture'.
 * A gap or a change of block size restarts the batch, so the next batch has its own frame.
 */
export const CAPTURE_WORKLET_SRC = `
const BATCH = ${CAPTURE_BATCH};
class OrpheusCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(BATCH);
    this.fill = 0;
    this.frame = 0;
    this.expected = -1;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) { this.fill = 0; this.expected = -1; return true; }
    const start = currentFrame;
    if (start !== this.expected) this.fill = 0;
    if (this.fill === 0) this.frame = start;
    this.expected = start + ch.length;
    let at = 0;
    while (at < ch.length) {
      const n = Math.min(BATCH - this.fill, ch.length - at);
      for (let i = 0; i < n; i++) this.samples[this.fill + i] = ch[at + i];
      this.fill += n;
      at += n;
      if (this.fill === BATCH) {
        this.port.postMessage({ frame: this.frame, samples: this.samples }, [this.samples.buffer]);
        this.samples = new Float32Array(BATCH);
        this.fill = 0;
        this.frame = start + at;
      }
    }
    return true;
  }
}
registerProcessor('orpheus-capture', OrpheusCapture);
`
