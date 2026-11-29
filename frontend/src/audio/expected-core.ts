/** A likely attack of an expected pitch. `frame` is only approximate. */
export interface ExpectedHit {
  readonly midi: number
  readonly frame: number // estimated context frame of the attack
  readonly confidence: number // 0.5..1
}

/**
 * Finds attacks of the few pitches the player is expected to play now. It is
 * self-contained (no imports, settings are static fields) so it can also run
 * from a Blob URL. Every array is allocated up front; process() allocates nothing.
 */
export class ExpectedNoteCore {
  static readonly LOW_MIDI = 40
  static readonly HIGH_MIDI = 96
  static readonly MAX_EXPECTED = 12
  static readonly FFT_SIZE = 4096
  static readonly HOP = 512
  static readonly REF_HOPS = 6
  static readonly MAX_PARTIAL = 8
  static readonly MAX_HZ = 5000
  static readonly MIN_FLUX = 0.0005
  static readonly NOISE_RATIO = 6
  static readonly NEIGHBOUR_RATIO = 1.5
  static readonly BETWEEN_RATIO = 0.5
  static readonly ODD_RATIO = 0.25
  static readonly COVERAGE_LEVEL = 0.1
  static readonly COVERAGE_SHARE = 0.6
  static readonly CONFIRM_HOPS = 2
  static readonly REFRACTORY_S = 0.2
  static readonly BACKDATE_SAMPLES = 1536
  static readonly DEFAULT_GATE = 0.003
  static readonly NEIGHBOURS: readonly number[] = [-2, -1, 1, 2]
  /** Multiples of f0 that a lower note's harmonics would sit on. */
  static readonly GROUP_LOW: readonly number[] = [1.5, 2.5, 3.5]
  static readonly GROUP_HIGH: readonly number[] = [4 / 3, 5 / 3, 7 / 3]
  /** Check 3 also skips bins this close to another expected partial, because their flux leaks into fluxAround(). */
  static readonly GROUP_MASK_BINS = 2.5

  private readonly rate: number
  private readonly binHz: number
  /** Highest bin index: FFT_SIZE / 2. */
  private readonly top: number
  private readonly window = new Float64Array(ExpectedNoteCore.FFT_SIZE)
  private readonly scale: number
  private readonly cosTable = new Float64Array(ExpectedNoteCore.FFT_SIZE / 2)
  private readonly sinTable = new Float64Array(ExpectedNoteCore.FFT_SIZE / 2)
  private readonly bitRev = new Uint32Array(ExpectedNoteCore.FFT_SIZE)
  private readonly re = new Float64Array(ExpectedNoteCore.FFT_SIZE)
  private readonly im = new Float64Array(ExpectedNoteCore.FFT_SIZE)
  private readonly ring = new Float32Array(ExpectedNoteCore.FFT_SIZE)
  private readonly magnitude = new Float64Array(
    ExpectedNoteCore.FFT_SIZE / 2 + 1
  )
  private readonly flux = new Float64Array(ExpectedNoteCore.FFT_SIZE / 2 + 1)
  /** REF_HOPS past spectra, one after another. */
  private readonly history = new Float64Array(
    ExpectedNoteCore.REF_HOPS * (ExpectedNoteCore.FFT_SIZE / 2 + 1)
  )
  private readonly work = new Float64Array(ExpectedNoteCore.FFT_SIZE / 2 + 1)
  /** Flux of each partial of the pitch being checked. */
  private readonly partialFlux = new Float64Array(ExpectedNoteCore.MAX_PARTIAL)

  // Per pitch, in ascending order. Pitch slot i, partial h (1-based) is at i * 8 + h - 1.
  private readonly expected = new Int32Array(ExpectedNoteCore.MAX_EXPECTED)
  private expectedCount = 0
  private readonly partialHz = new Float64Array(
    ExpectedNoteCore.MAX_EXPECTED * ExpectedNoteCore.MAX_PARTIAL
  )
  /** Bin of each usable partial, or -1. */
  private readonly partialBin = new Int32Array(
    ExpectedNoteCore.MAX_EXPECTED * ExpectedNoteCore.MAX_PARTIAL
  )
  /** Neighbour bins per partial, or -1 when not compared (masked or out of the range). */
  private readonly neighbourBin = new Int32Array(
    ExpectedNoteCore.MAX_EXPECTED * 4 * ExpectedNoteCore.MAX_PARTIAL
  )
  /** Lower-harmonic group members, or -1 when skipped. Slot i, group g, member m: (i * 2 + g) * 3 + m. */
  private readonly groupBin = new Int32Array(ExpectedNoteCore.MAX_EXPECTED * 6)
  private readonly groupCount = new Int32Array(ExpectedNoteCore.MAX_EXPECTED)

  // Per MIDI value (0..127), so the state of a pitch survives a list change.
  private readonly passes = new Int32Array(128)
  private readonly blockedUntil = new Float64Array(128)

  private gate = ExpectedNoteCore.DEFAULT_GATE
  private writePos = 0
  private pending = 0
  private hops = 0
  private slot = 0
  private nextFrame = -1

  constructor(sampleRate: number) {
    if (
      !Number.isInteger(sampleRate) ||
      sampleRate < 22050 ||
      sampleRate > 96000
    ) {
      throw new RangeError(`Unsupported sample rate ${sampleRate}.`)
    }
    const n = ExpectedNoteCore.FFT_SIZE
    this.rate = sampleRate
    this.binHz = sampleRate / n
    this.top = n / 2

    let sum = 0
    for (let i = 0; i < n; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n)
      sum += this.window[i] ?? 0
    }
    this.scale = 2 / sum

    for (let k = 0; k < n / 2; k++) {
      this.cosTable[k] = Math.cos((2 * Math.PI * k) / n)
      this.sinTable[k] = -Math.sin((2 * Math.PI * k) / n)
    }
    const bits = Math.log2(n)
    for (let i = 0; i < n; i++) {
      let rev = 0
      for (let x = i, b = 0; b < bits; b++, x >>= 1) rev = (rev << 1) | (x & 1)
      this.bitRev[i] = rev
    }
  }

  /** Replaces the expected pitches: integers from 40 to 96, unique, at most the 12 lowest. */
  setExpected(midis: readonly number[]): void {
    const next = midis
      .filter((m) => Number.isInteger(m) && m >= 40 && m <= 96)
      .sort((a, b) => a - b)
      .filter((m, i, all) => i === 0 || m !== all[i - 1])
      .slice(0, ExpectedNoteCore.MAX_EXPECTED)
    const same =
      next.length === this.expectedCount &&
      next.every((m, i) => m === this.expected[i])
    if (same) return

    for (const m of next) {
      if (!this.isExpected(m)) {
        this.passes[m] = 0
        this.blockedUntil[m] = 0
      }
    }
    this.expectedCount = next.length
    next.forEach((m, i) => {
      this.expected[i] = m
    })
    this.rebuild()
  }

  /** RMS of the newest 512 samples must reach this before pitches are tested. */
  setGate(rms: number): void {
    if (!Number.isFinite(rms) || rms < 0 || rms > 0.1) {
      throw new RangeError(`The gate must be between 0 and 0.1, not ${rms}.`)
    }
    this.gate = rms
  }

  /** `frame` is the context frame of block[0]. Calls onHit synchronously. */
  process(
    block: Float32Array,
    frame: number,
    onHit: (midi: number, frame: number, confidence: number) => void
  ): void {
    // Audio that was skipped or went backward: the spectrum history no longer applies.
    if (frame !== this.nextFrame) this.clearAnalysis()
    this.nextFrame = frame + block.length
    const mask = ExpectedNoteCore.FFT_SIZE - 1
    for (let i = 0; i < block.length; i++) {
      this.ring[this.writePos] = block[i] ?? 0
      this.writePos = (this.writePos + 1) & mask
      if (++this.pending === ExpectedNoteCore.HOP) {
        this.pending = 0
        this.hop(frame + i + 1, onHit)
      }
    }
  }

  /** Forgets the audio history. Expected pitches and the gate are kept. */
  reset(): void {
    this.clearAnalysis()
    this.nextFrame = -1
  }

  private isExpected(midi: number): boolean {
    for (let i = 0; i < this.expectedCount; i++) {
      if (this.expected[i] === midi) return true
    }
    return false
  }

  private clearAnalysis(): void {
    this.ring.fill(0)
    this.history.fill(0)
    this.flux.fill(0)
    this.magnitude.fill(0)
    this.pending = 0
    this.hops = 0
    this.slot = 0
    this.passes.fill(0)
    this.blockedUntil.fill(0)
  }

  private hop(
    hopEnd: number,
    onHit: (midi: number, frame: number, confidence: number) => void
  ): void {
    this.analyse()
    this.hops++
    // The window is zeros until it has filled, which looks like an attack. Wait for it,
    // then for REF_HOPS more hops, so every reference spectrum is full too.
    const warm =
      ExpectedNoteCore.FFT_SIZE / ExpectedNoteCore.HOP +
      ExpectedNoteCore.REF_HOPS
    if (this.hops < warm || this.expectedCount === 0) return

    if (!this.loudEnough()) {
      for (let i = 0; i < this.expectedCount; i++)
        this.passes[this.expected[i] ?? 0] = 0
      return
    }
    const noise = this.noiseLevel()
    for (let i = 0; i < this.expectedCount; i++) {
      const midi = this.expected[i] ?? 0
      if (hopEnd < (this.blockedUntil[midi] ?? 0)) {
        this.passes[midi] = 0
        continue
      }
      const lowest = this.check(i, noise)
      if (lowest < 0) {
        this.passes[midi] = 0
        continue
      }
      const count = (this.passes[midi] ?? 0) + 1
      if (count < ExpectedNoteCore.CONFIRM_HOPS) {
        this.passes[midi] = count
        continue
      }
      this.passes[midi] = 0
      this.blockedUntil[midi] =
        hopEnd + ExpectedNoteCore.REFRACTORY_S * this.rate
      const margin = Math.min(lowest - ExpectedNoteCore.NEIGHBOUR_RATIO, 1.5)
      const confidence = Math.min(1, 0.5 + (0.5 * margin) / 1.5)
      onHit(
        midi,
        Math.max(0, hopEnd - ExpectedNoteCore.BACKDATE_SAMPLES),
        confidence
      )
    }
  }

  /** Windowed FFT of the newest 4096 samples, then flux against the spectrum REF_HOPS hops ago. */
  private analyse(): void {
    const n = ExpectedNoteCore.FFT_SIZE
    const mask = n - 1
    for (let i = 0; i < n; i++) {
      this.re[i] =
        (this.ring[(this.writePos + i) & mask] ?? 0) * (this.window[i] ?? 0)
      this.im[i] = 0
    }
    this.fft()
    const offset = this.slot * (this.top + 1)
    for (let k = 0; k <= this.top; k++) {
      const r = this.re[k] ?? 0
      const m = this.im[k] ?? 0
      const mag = Math.sqrt(r * r + m * m) * this.scale
      const prev = this.history[offset + k] ?? 0
      this.magnitude[k] = mag
      this.flux[k] = mag > prev ? mag - prev : 0
      this.history[offset + k] = mag
    }
    this.slot = (this.slot + 1) % ExpectedNoteCore.REF_HOPS
  }

  /** In-place iterative radix-2 FFT on re/im. */
  private fft(): void {
    const n = ExpectedNoteCore.FFT_SIZE
    const { re, im, bitRev, cosTable, sinTable } = this
    for (let i = 0; i < n; i++) {
      const j = bitRev[i] ?? 0
      if (j > i) {
        const tr = re[i] ?? 0
        re[i] = re[j] ?? 0
        re[j] = tr
        const ti = im[i] ?? 0
        im[i] = im[j] ?? 0
        im[j] = ti
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2
      const step = n / size
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = cosTable[k * step] ?? 0
          const wi = sinTable[k * step] ?? 0
          const a = start + k
          const b = a + half
          const br = re[b] ?? 0
          const bi = im[b] ?? 0
          const tr = wr * br - wi * bi
          const ti = wr * bi + wi * br
          const ar = re[a] ?? 0
          const ai = im[a] ?? 0
          re[b] = ar - tr
          im[b] = ai - ti
          re[a] = ar + tr
          im[a] = ai + ti
        }
      }
    }
  }

  /** Flux at the nearest bin and its neighbours. 0 if one of them is outside the spectrum. */
  private fluxAround(k: number): number {
    if (k < 1 || k >= this.top) return 0
    return Math.max(
      this.flux[k - 1] ?? 0,
      this.flux[k] ?? 0,
      this.flux[k + 1] ?? 0
    )
  }

  private loudEnough(): boolean {
    const n = ExpectedNoteCore.FFT_SIZE
    const mask = n - 1
    let sum = 0
    for (let i = n - ExpectedNoteCore.HOP; i < n; i++) {
      const v = this.ring[(this.writePos + i) & mask] ?? 0
      sum += v * v
    }
    return Math.sqrt(sum / ExpectedNoteCore.HOP) >= this.gate
  }

  /** Median flux from 100 Hz to 5 kHz. */
  private noiseLevel(): number {
    const lo = Math.ceil(100 / this.binHz)
    const hi = Math.min(
      this.top,
      Math.floor(ExpectedNoteCore.MAX_HZ / this.binHz)
    )
    const count = hi - lo + 1
    if (count <= 0) return 0
    for (let i = 0; i < count; i++) this.work[i] = this.flux[lo + i] ?? 0
    return this.kthSmallest(count, count >> 1)
  }

  /** Hoare's quickselect on work[0..count-1]. Equal values do not slow it down. */
  private kthSmallest(count: number, k: number): number {
    const a = this.work
    let lo = 0
    let hi = count - 1
    while (lo < hi) {
      const pivot = a[(lo + hi) >> 1] ?? 0
      let i = lo
      let j = hi
      while (i <= j) {
        while ((a[i] ?? 0) < pivot) i++
        while ((a[j] ?? 0) > pivot) j--
        if (i <= j) {
          const t = a[i] ?? 0
          a[i] = a[j] ?? 0
          a[j] = t
          i++
          j--
        }
      }
      if (k <= j) hi = j
      else if (k >= i) lo = i
      else break
    }
    return a[k] ?? 0
  }

  /** Runs every check for one pitch slot. Returns the lowest neighbour ratio, or -1 if one fails. */
  private check(slot: number, noise: number): number {
    const base = slot * ExpectedNoteCore.MAX_PARTIAL
    const pf = this.partialFlux
    for (let h = 0; h < ExpectedNoteCore.MAX_PARTIAL; h++) {
      const bin = this.partialBin[base + h] ?? -1
      pf[h] = bin < 0 ? 0 : this.fluxAround(bin)
    }

    // 1. The weighted score is high enough above the noise.
    let wSum = 0
    let sum = 0
    for (let h = 0; h < ExpectedNoteCore.MAX_PARTIAL; h++) {
      if (!this.usable(slot, h)) continue
      const w = 1 / Math.sqrt(h + 1)
      wSum += w
      sum += w * (pf[h] ?? 0)
    }
    if (wSum === 0) return -1
    const threshold = Math.max(
      ExpectedNoteCore.MIN_FLUX,
      ExpectedNoteCore.NOISE_RATIO * noise
    )
    if (sum / wSum < threshold) return -1

    // 2. Each neighbour, on the same partial numbers, scores clearly lower.
    let lowest = Infinity
    for (let d = 0; d < ExpectedNoteCore.NEIGHBOURS.length; d++) {
      let eSum = 0
      let nSum = 0
      let wNear = 0
      let count = 0
      for (let h = 0; h < ExpectedNoteCore.MAX_PARTIAL; h++) {
        const nb =
          this.neighbourBin[
            (slot * 4 + d) * ExpectedNoteCore.MAX_PARTIAL + h
          ] ?? -1
        if (nb < 0) continue
        const w = 1 / Math.sqrt(h + 1)
        eSum += w * (pf[h] ?? 0)
        nSum += w * this.fluxAround(nb)
        wNear += w
        count++
      }
      if (count < 2) continue
      const ratio = eSum / Math.max(nSum, 1e-12 * wNear)
      if (ratio < ExpectedNoteCore.NEIGHBOUR_RATIO) return -1
      lowest = Math.min(lowest, ratio)
    }
    if (lowest === Infinity) lowest = ExpectedNoteCore.NEIGHBOUR_RATIO

    // 3. A lower note's harmonics are not strong.
    const groups = this.groupCount[slot] ?? 0
    let baseSum = 0
    let baseCount = 0
    for (let h = 0; h < 5; h++) {
      if (!this.usable(slot, h)) continue
      baseSum += pf[h] ?? 0
      baseCount++
    }
    if (groups > 0 && baseCount > 0) {
      const limit = ExpectedNoteCore.BETWEEN_RATIO * (baseSum / baseCount)
      for (let g = 0; g < groups; g++) {
        let gSum = 0
        let gCount = 0
        for (let m = 0; m < 3; m++) {
          const gb = this.groupBin[(slot * 2 + g) * 3 + m] ?? -1
          if (gb < 0) continue
          gSum += this.fluxAround(gb)
          gCount++
        }
        if (gCount > 0 && gSum / gCount > limit) return -1
      }
    }

    // 4. Not an octave above a note that is actually lower: the odd partials must not be much weaker.
    let oddSum = 0
    let oddCount = 0
    let evenSum = 0
    let evenCount = 0
    for (let h = 0; h < 6; h++) {
      if (!this.usable(slot, h)) continue
      if (h % 2 === 0) {
        oddSum += pf[h] ?? 0
        oddCount++
      } else {
        evenSum += pf[h] ?? 0
        evenCount++
      }
    }
    if (
      oddCount > 0 &&
      evenCount > 0 &&
      oddSum / oddCount < ExpectedNoteCore.ODD_RATIO * (evenSum / evenCount)
    ) {
      return -1
    }

    // 5. Enough of the first six partials are present.
    let n = 0
    let strong = 0
    let peak = 0
    for (let h = 0; h < 6; h++) {
      if (!this.usable(slot, h)) continue
      n++
      peak = Math.max(peak, pf[h] ?? 0)
    }
    if (n < 2) return -1
    const level = ExpectedNoteCore.COVERAGE_LEVEL * peak
    for (let h = 0; h < 6; h++) {
      if (this.usable(slot, h) && (pf[h] ?? 0) >= level) strong++
    }
    if (strong < 2 || strong < ExpectedNoteCore.COVERAGE_SHARE * n) return -1

    return lowest
  }

  /** Whether partial h + 1 of a pitch slot has a bin (it is below MAX_HZ and not a skipped fundamental). */
  private usable(slot: number, h: number): boolean {
    return (this.partialBin[slot * ExpectedNoteCore.MAX_PARTIAL + h] ?? -1) >= 0
  }

  /** Recomputes bins and masks for the current list. Runs only when the list changes. */
  private rebuild(): void {
    const max = ExpectedNoteCore.MAX_PARTIAL
    // Partials of every pitch first: the masks look at the other pitches' partials.
    for (let i = 0; i < this.expectedCount; i++) {
      const midi = this.expected[i] ?? 0
      const f0 = 440 * 2 ** ((midi - 69) / 12)
      for (let h = 1; h <= max; h++) {
        const freq = h * f0 * Math.sqrt(1 + 0.0004 * h * h)
        const usable = freq <= ExpectedNoteCore.MAX_HZ && (h > 1 || midi >= 48)
        this.partialHz[i * max + h - 1] = usable ? freq : 0
        this.partialBin[i * max + h - 1] = usable
          ? Math.round(freq / this.binHz)
          : -1
      }
    }
    const minHz = (3.5 * this.binHz) / 0.0595
    for (let i = 0; i < this.expectedCount; i++) {
      const midi = this.expected[i] ?? 0
      const f0 = 440 * 2 ** ((midi - 69) / 12)
      for (let d = 0; d < ExpectedNoteCore.NEIGHBOURS.length; d++) {
        const neighbourF0 =
          f0 * 2 ** ((ExpectedNoteCore.NEIGHBOURS[d] ?? 0) / 12)
        for (let h = 1; h <= max; h++) {
          const at = i * max + h - 1
          const slotAt = (i * 4 + d) * max + h - 1
          const freq = h * neighbourF0 * Math.sqrt(1 + 0.0004 * h * h)
          const compared =
            (this.partialBin[at] ?? -1) >= 0 &&
            (this.partialHz[at] ?? 0) >= minHz
          this.neighbourBin[slotAt] =
            compared && !this.isMasked(freq, i)
              ? Math.round(freq / this.binHz)
              : -1
        }
      }
      const groupCount = f0 >= 150 ? 2 : f0 >= 80 ? 1 : 0
      this.groupCount[i] = groupCount
      for (let g = 0; g < 2; g++) {
        const multiples =
          g === 0 ? ExpectedNoteCore.GROUP_LOW : ExpectedNoteCore.GROUP_HIGH
        for (let m = 0; m < 3; m++) {
          const freq = (multiples[m] ?? 0) * f0
          this.groupBin[(i * 2 + g) * 3 + m] =
            g < groupCount &&
            !this.isMasked(
              freq,
              i,
              ExpectedNoteCore.GROUP_MASK_BINS * this.binHz
            )
              ? Math.round(freq / this.binHz)
              : -1
        }
      }
    }
  }

  /** True if freq is within 3% (or minHz) of a partial of another expected pitch. */
  private isMasked(freq: number, self: number, minHz = 0): boolean {
    const max = ExpectedNoteCore.MAX_PARTIAL
    for (let j = 0; j < this.expectedCount; j++) {
      if (j === self) continue
      for (let h = 0; h < max; h++) {
        if ((this.partialBin[j * max + h] ?? -1) < 0) continue
        const pf = this.partialHz[j * max + h] ?? 0
        if (Math.abs(freq - pf) <= Math.max(0.03 * pf, minHz)) return true
      }
    }
    return false
  }
}
