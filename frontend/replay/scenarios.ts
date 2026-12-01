import { salamanderUrls } from '../src/playback/sampler'
import type { LabelledNote, ReplayScenario } from './types'

/** Where the Salamander samples are served from, the same as src/playback/sampler.ts. */
const SAMPLE_BASE_URL = '/samples/salamander/'
const RELEASE_S = 0.06
const TRIM_FRACTION = 0.05
const SAMPLE_PEAK = 0.1
const SEED = 20260101

export type InputRate = 44100 | 48000

export interface PianoSample {
  readonly midi: number
  readonly data: Float32Array
}

export interface SampleBank {
  readonly rate: InputRate
  readonly samples: readonly PianoSample[]
}

export interface ScenarioEvent {
  readonly midi: number
  readonly start: number // seconds
  readonly seconds: number // total length, including the release
  readonly gain?: number
}

export interface ScenarioSpec {
  readonly name: string
  readonly seconds: number
  readonly events: readonly ScenarioEvent[]
  readonly noiseRms?: number
  readonly minRecall: number
  readonly maxFalse: number
  readonly maxMedianErrorMs: number
}

/** Decodes every Salamander sample once at `rate`, then trims and normalises it. */
export async function loadSampleBank(rate: InputRate): Promise<SampleBank> {
  const ctx = new OfflineAudioContext(1, 1, rate)
  const samples: PianoSample[] = []
  for (const [name, file] of Object.entries(salamanderUrls())) {
    const response = await fetch(SAMPLE_BASE_URL + file)
    if (!response.ok) throw new Error(`Could not load the ${name} sample: HTTP ${response.status}`)
    const decoded = await ctx.decodeAudioData(await response.arrayBuffer())
    samples.push({ midi: noteNameToMidi(name), data: trimAndNormalise(mono(decoded)) })
  }
  return { rate, samples }
}

/** The scenario list. Labelled notes are the ones the detector must find. */
export function scenarioSpecs(): ScenarioSpec[] {
  const singles = [48, 60, 69, 72, 84].map((midi, i) => ({
    midi,
    start: 0.5 + i * 2,
    seconds: 1.5,
  }))
  const scaleA = [60, 62, 64, 65, 67, 69, 71, 72]
  const scale = [...scaleA, ...scaleA].map((midi, i) => ({
    midi,
    start: 0.5 + i * 0.15,
    seconds: 0.15,
  }))
  const triads = [
    [60, 64, 67],
    [65, 69, 72],
    [67, 71, 74],
  ].flatMap((chord, i) => chord.map((midi) => ({ midi, start: 0.5 + i, seconds: 0.9 })))
  const pedal = [60, 64, 67, 72].map((midi, i) => ({
    midi,
    start: 0.5 + i * 0.4,
    seconds: 3.0 - (0.5 + i * 0.4),
  }))
  // Pairs played together: an octave or a twelfth (an octave and a fifth) above a lower note.
  const pairs = (bases: readonly number[], interval: number) =>
    bases.flatMap((base, i) => [
      { midi: base, start: 0.5 + i * 1.5, seconds: 1.2 },
      { midi: base + interval, start: 0.5 + i * 1.5, seconds: 1.2 },
    ])
  const octaves = pairs([48, 50, 52, 53, 55, 57, 59, 60, 62], 12)
  const twelfths = pairs([45, 47, 48, 50, 52, 53, 55, 57, 59], 19)
  const wrong = [49, 58, 63, 70, 79].map((midi, i) => ({
    midi,
    start: 0.5 + i * 1.5,
    seconds: 1.2,
  }))

  return [
    {
      name: 'Single notes',
      seconds: 10.5,
      events: singles,
      minRecall: 1,
      maxFalse: 1,
      maxMedianErrorMs: 25,
    },
    {
      name: 'Quiet bass',
      seconds: 4.5,
      events: [
        { midi: 36, start: 0.5, seconds: 1.5, gain: 0.2 },
        { midi: 48, start: 2.5, seconds: 1.5, gain: 0.2 },
      ],
      minRecall: 0.5,
      maxFalse: 4,
      maxMedianErrorMs: 60,
    },
    {
      name: 'Repeated notes',
      seconds: 2.45,
      events: Array.from({ length: 6 }, (_, i) => ({
        midi: 60,
        start: 0.5 + i * 0.25,
        seconds: 0.2,
      })),
      minRecall: 0.95,
      maxFalse: 1,
      maxMedianErrorMs: 25,
    },
    {
      name: 'Legato scale',
      seconds: 3.85,
      events: scale,
      minRecall: 0.9,
      maxFalse: 3,
      maxMedianErrorMs: 25,
    },
    {
      name: 'Chords',
      seconds: 3.9,
      events: triads,
      minRecall: 0.85,
      maxFalse: 4,
      maxMedianErrorMs: 35,
    },
    {
      name: 'Pedal overlap',
      seconds: 3.5,
      events: pedal,
      minRecall: 0.9,
      maxFalse: 3,
      maxMedianErrorMs: 30,
    },
    {
      name: 'Room noise',
      seconds: 10.5,
      events: singles,
      noiseRms: 0.001,
      minRecall: 0.95,
      maxFalse: 2,
      maxMedianErrorMs: 30,
    },
    // Octave and twelfth pairs: recall must stay high for both notes. The limits for
    // these two scenarios are new (Chords' numbers are used as a guide); the spec has none.
    {
      name: 'Octave pairs',
      seconds: 14.2,
      events: octaves,
      minRecall: 0.95,
      maxFalse: 4,
      maxMedianErrorMs: 35,
    },
    {
      name: 'Twelfth pairs',
      seconds: 14.2,
      events: twelfths,
      minRecall: 0.95,
      maxFalse: 4,
      maxMedianErrorMs: 35,
    },
    {
      name: 'Wrong notes',
      seconds: 9,
      events: wrong,
      minRecall: 0.95,
      maxFalse: 1,
      maxMedianErrorMs: 25,
    },
    {
      name: 'Silence and noise',
      seconds: 5,
      events: [],
      noiseRms: 0.0005,
      minRecall: 1,
      maxFalse: 0,
      maxMedianErrorMs: Infinity,
    },
  ]
}

/** Renders one scenario at `bank.rate`, with at least 0.5 s of silence after the last note. */
export function renderScenario(bank: SampleBank, spec: ScenarioSpec): ReplayScenario {
  const rate = bank.rate
  const tailSeconds = Math.max(0.5, spec.seconds - lastEnd(spec.events))
  const length = Math.round((lastEnd(spec.events) + tailSeconds) * rate)
  const samples = new Float32Array(length)
  for (const event of spec.events) {
    addNote(samples, bank, event, rate)
  }
  if (spec.noiseRms !== undefined) {
    addNoise(samples, spec.noiseRms, SEED ^ Math.round(spec.noiseRms * 1e6))
  }
  const notes: LabelledNote[] = spec.events
    .map((event) => ({ midi: event.midi, time: Math.round(event.start * rate) / rate }))
    .sort((a, b) => a.time - b.time || a.midi - b.midi)
  return {
    name: spec.name,
    inputRate: rate,
    samples,
    notes,
    minRecall: spec.minRecall,
    maxFalse: spec.maxFalse,
    maxMedianErrorMs: spec.maxMedianErrorMs,
  }
}

function lastEnd(events: readonly ScenarioEvent[]): number {
  return events.reduce((end, event) => Math.max(end, event.start + event.seconds), 0)
}

function addNote(out: Float32Array, bank: SampleBank, event: ScenarioEvent, rate: number): void {
  const source = nearestSample(bank.samples, event.midi)
  // Playing a sample faster or slower shifts its pitch by the same ratio.
  const speed = 2 ** ((event.midi - source.midi) / 12)
  const start = Math.round(event.start * rate)
  const length = Math.round(event.seconds * rate)
  const releaseStart = length - Math.round(RELEASE_S * rate)
  const gain = event.gain ?? 1
  for (let i = 0; i < length && start + i < out.length; i++) {
    const position = i * speed
    const index = Math.floor(position)
    if (index + 1 >= source.data.length) break
    const frac = position - index
    const value =
      (source.data[index] ?? 0) * (1 - frac) + (source.data[index + 1] ?? 0) * frac
    const envelope = i < releaseStart ? 1 : (length - i) / (length - releaseStart)
    out[start + i] = (out[start + i] ?? 0) + value * envelope * gain
  }
}

function addNoise(out: Float32Array, rms: number, seed: number): void {
  const random = seededRandom(seed)
  const noise = new Float32Array(out.length)
  let power = 0
  for (let i = 0; i < noise.length; i++) {
    // Box-Muller: Gaussian noise from two uniform values.
    const u = Math.max(random(), 1e-12)
    const gauss = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random())
    noise[i] = gauss
    power += gauss * gauss
  }
  const scale = power > 0 ? rms / Math.sqrt(power / noise.length) : 0
  for (let i = 0; i < out.length; i++) out[i] = (out[i] ?? 0) + (noise[i] ?? 0) * scale
}

/** A small fixed-seed generator (mulberry32), so every run has the same noise. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function nearestSample(samples: readonly PianoSample[], midi: number): PianoSample {
  let best: PianoSample | undefined
  for (const sample of samples) {
    if (!best || Math.abs(sample.midi - midi) < Math.abs(best.midi - midi)) best = sample
  }
  if (!best) throw new Error('The sample bank is empty.')
  return best
}

const NOTE_OFFSETS: Record<string, number> = {
  C: 0,
  'C#': 1,
  D: 2,
  'D#': 3,
  E: 4,
  F: 5,
  'F#': 6,
  G: 7,
  'G#': 8,
  A: 9,
  'A#': 10,
  B: 11,
}

function noteNameToMidi(name: string): number {
  const match = /^([A-G]#?)(\d)$/.exec(name)
  const offset = match?.[1] ? NOTE_OFFSETS[match[1]] : undefined
  if (!match || offset === undefined) throw new Error(`Unknown sample name ${name}`)
  return (Number(match[2]) + 1) * 12 + offset
}

function mono(buffer: AudioBuffer): Float32Array {
  const out = new Float32Array(buffer.length)
  const channels = buffer.numberOfChannels
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < data.length; i++) out[i] = (out[i] ?? 0) + (data[i] ?? 0) / channels
  }
  return out
}

/** Removes leading and trailing silence below 5% of the peak, then scales the peak to 0.1. */
export function trimAndNormalise(data: Float32Array): Float32Array {
  let peak = 0
  for (const v of data) peak = Math.max(peak, Math.abs(v))
  if (peak === 0) return data
  const threshold = peak * TRIM_FRACTION
  let start = 0
  let end = data.length
  while (start < end && Math.abs(data[start] ?? 0) < threshold) start++
  while (end > start && Math.abs(data[end - 1] ?? 0) < threshold) end--
  const scale = SAMPLE_PEAK / peak
  return Float32Array.from(data.subarray(start, end), (v) => v * scale)
}
