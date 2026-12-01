import * as tf from '@tensorflow/tfjs'
import type { NoteOnEvent } from '../src/audio/events'
import { MODEL_WINDOW, PitchModel, type GraphModelLike } from '../src/audio/pitch-model'
import type { JudgedNote } from '../src/game/judge'
import { TimedJudge } from '../src/game/timed-judge'
import { scoreEvents } from './metrics'
import { countFalseNotes, type FalseSample } from './false-notes'
import { replay, type Replayed } from './driver'
import {
  loadSampleBank,
  renderScenario,
  scenarioSpecs,
  seededRandom,
  type InputRate,
  type SampleBank,
} from './scenarios'
import type { LabelledNote, ReplayMetrics, ReplayScenario } from './types'
import { decodeWav, parseLabels } from './wav'

/** Set by the smoke script before the page loads. */
interface ReplayConfig {
  runId: string
  software: boolean
  recordings: { name: string; audioUrl: string; labelsUrl: string }[]
}

export interface RunResult {
  kind: 'scenario' | 'recording'
  name: string
  rate: number
  periodMs: number
  offsetMs: number
  passes: number
  skippedSeconds: number
  /** Raw count: every detection that matched no label. */
  metrics: ReplayMetrics
  /** Counted against maxFalse by the D1 rule (see countFalseNotes). */
  counted: number
  falseSamples: FalseSample[]
  hits: number | null // Wrong notes only: TimedJudge hits with the other expected notes
  /** null for private recordings, which have no pass limit yet. */
  pass: boolean | null
  reasons: string[]
}

interface RunJudgement {
  metrics: ReplayMetrics
  counted: number
  falseSamples: FalseSample[]
  hits: number | null
  reasons: string[]
}

export interface ReplayOutput {
  runId: string
  done: boolean
  error: string | null
  /** What this replay does not test. Printed and written to JSON. */
  note: string
  backend: string
  renderer: string
  results: RunResult[]
  execution: { passes: number; modelCalls: number; tensorDelta: number } | null
}

declare global {
  interface Window {
    __replayConfig?: ReplayConfig
    __orpheusReplay?: ReplayOutput
  }
}

const PERIODS_MS = [150, 300, 600, 1000, 1500]
/** Scenarios that also run at 44.1 kHz. */
const RATE_44_SCENARIOS = new Set(['Single notes', 'Repeated notes'])
const MEMORY_PASSES = 200
const FINALIZE_MARGIN_S = 0.5
const NOT_TESTED =
  "This replay uses the production silence-gate check, but not BasicPitchDetector's live loop or the capture worklet. Unit tests cover the live loop."

interface Limits {
  minRecall: number
  maxFalse: number
  maxMedianErrorMs: number
}

/** Scores one run. `limits` is null for private recordings, which have no pass limit yet. */
function judgeRun(
  name: string,
  notes: readonly LabelledNote[],
  events: readonly NoteOnEvent[],
  origin: number,
  duration: number,
  finalizedUntil: number,
  limits: Limits | null
): RunJudgement {
  const relative = events.map((event) => ({ midi: event.midi, time: event.time - origin }))
  const metrics = scoreEvents(notes, relative)
  const false_ = countFalseNotes(notes, events, origin)
  const base = { metrics, counted: false_.counted, falseSamples: false_.samples }
  if (!limits) return { ...base, hits: null, reasons: [] }
  const reasons: string[] = []
  if (metrics.recall < limits.minRecall) {
    reasons.push(`recall ${metrics.recall.toFixed(2)} is below ${limits.minRecall}`)
  }
  if (false_.counted > limits.maxFalse) {
    reasons.push(`${false_.counted} counted false notes; the limit is ${limits.maxFalse}`)
  }
  const median = metrics.medianErrorMs
  if (median !== null && median > limits.maxMedianErrorMs) {
    reasons.push(`median error ${median.toFixed(1)} ms is above ${limits.maxMedianErrorMs} ms`)
  }
  if (finalizedUntil - origin < duration - FINALIZE_MARGIN_S) {
    reasons.push(`audio was finalized only to ${(finalizedUntil - origin).toFixed(2)} s`)
  }
  let hits: number | null = null
  if (name === 'Wrong notes') {
    hits = countWrongNoteHits(notes, events, origin)
    if (hits > 0) reasons.push(`${hits} hits against the other expected notes`)
  }
  return { ...base, hits, reasons }
}

/** Plays the labelled notes to a judge that expects each pitch one semitone higher. */
function countWrongNoteHits(
  notes: readonly LabelledNote[],
  events: readonly NoteOnEvent[],
  origin: number
): number {
  const labelled = new Set(notes.map((n) => n.midi))
  const expected: JudgedNote[] = notes.map((note, i) => {
    if (labelled.has(note.midi + 1)) throw new Error('The wrong-note pitches overlap.')
    return {
      id: `wrong-${i}`,
      midi: note.midi + 1,
      startBeat: i,
      expectedTime: origin + note.time,
    }
  })
  const judge = new TimedJudge(expected, 0)
  let hits = 0
  for (const event of events) {
    for (const entry of judge.onEvent(event, event.time - origin)) {
      // early and late also score, so they count as hits.
      if (['hit', 'early', 'late'].includes(entry.verdict)) hits++
    }
  }
  return hits
}

function scenarioRun(
  scenario: ReplayScenario,
  replayed: Replayed,
  periodMs: number,
  offsetMs: number,
  duration: number
): RunResult {
  const judged = judgeRun(
    scenario.name,
    scenario.notes,
    replayed.events,
    replayed.origin,
    duration,
    replayed.finalizedUntil,
    scenario
  )
  return {
    kind: 'scenario',
    name: scenario.name,
    rate: scenario.inputRate,
    periodMs,
    offsetMs,
    passes: replayed.passes,
    skippedSeconds: replayed.skippedSeconds,
    metrics: judged.metrics,
    counted: judged.counted,
    falseSamples: judged.falseSamples,
    hits: judged.hits,
    pass: judged.reasons.length === 0,
    reasons: judged.reasons,
  }
}

function webglRenderer(): string {
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
  if (!gl) return 'no WebGL'
  const debug = gl.getExtension('WEBGL_debug_renderer_info')
  return String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER))
}

async function runScenarios(
  model: PitchModel,
  out: ReplayOutput,
  bank48: SampleBank
): Promise<void> {
  let bank44: SampleBank | null = null
  for (const spec of scenarioSpecs()) {
    const rates: InputRate[] = RATE_44_SCENARIOS.has(spec.name) ? [48000, 44100] : [48000]
    for (const rate of rates) {
      const bank = rate === 48000 ? bank48 : (bank44 ??= await loadSampleBank(44100))
      const scenario = renderScenario(bank, spec)
      const duration = scenario.samples.length / rate
      for (const periodMs of PERIODS_MS) {
        for (const offsetMs of [0, periodMs / 2]) {
          console.info(`replay: ${spec.name} ${rate} Hz, ${periodMs} ms, offset ${offsetMs}`)
          const replayed = await replay(model, rate, scenario.samples, periodMs, offsetMs)
          out.results.push(scenarioRun(scenario, replayed, periodMs, offsetMs, duration))
        }
      }
    }
  }
}

async function runRecordings(model: PitchModel, out: ReplayOutput, config: ReplayConfig) {
  for (const recording of config.recordings) {
    for (const periodMs of PERIODS_MS) {
      for (const offsetMs of [0, periodMs / 2]) {
        try {
          const audio = await fetch(recording.audioUrl)
          if (!audio.ok) throw new Error(`could not load the audio: HTTP ${audio.status}`)
          const decoded = decodeWav(await audio.arrayBuffer())
          if (decoded.samples.every((v) => Math.abs(v) < 1e-4)) {
            throw new Error('the recording is silent')
          }
          const duration = decoded.samples.length / decoded.sampleRate
          const labelsResponse = await fetch(recording.labelsUrl)
          if (!labelsResponse.ok) throw new Error('could not load the labels')
          const notes = parseLabels(await labelsResponse.json(), duration)
          // Spec 17, section 2: at least 0.5 s of silence after the audio, so the last notes finalize.
          const withTail = new Float32Array(
            decoded.samples.length + Math.ceil(0.5 * decoded.sampleRate)
          )
          withTail.set(decoded.samples)
          const replayed = await replay(model, decoded.sampleRate, withTail, periodMs, offsetMs)
          const judged = judgeRun(
            recording.name,
            notes,
            replayed.events,
            replayed.origin,
            duration,
            replayed.finalizedUntil,
            null
          )
          out.results.push({
            kind: 'recording',
            name: recording.name,
            rate: decoded.sampleRate,
            periodMs,
            offsetMs,
            passes: replayed.passes,
            skippedSeconds: replayed.skippedSeconds,
            metrics: judged.metrics,
            counted: judged.counted,
            falseSamples: judged.falseSamples,
            hits: null,
            pass: null,
            reasons: [],
          })
        } catch (err) {
          out.results.push({
            kind: 'recording',
            name: recording.name,
            rate: 0,
            periodMs,
            offsetMs,
            passes: 0,
            skippedSeconds: 0,
            metrics: emptyMetrics(),
            counted: 0,
            falseSamples: [],
            hits: null,
            pass: false,
            reasons: [err instanceof Error ? err.message : String(err)],
          })
        }
      }
    }
  }
}

function emptyMetrics(): ReplayMetrics {
  return {
    expected: 0,
    matched: 0,
    missed: 0,
    falseNotes: 0,
    recall: 0,
    medianErrorMs: null,
    p95ErrorMs: null,
  }
}

/** Runs 200 passes on a warm model and counts model calls and tensors. */
async function memoryCheck(
  model: PitchModel,
  calls: { count: number }
): Promise<{ passes: number; modelCalls: number; tensorDelta: number }> {
  const random = seededRandom(7)
  const windows = Array.from({ length: 4 }, () => {
    const window = new Float32Array(MODEL_WINDOW)
    for (let i = 0; i < window.length; i++) window[i] = (random() - 0.5) * 0.02
    return window
  })
  const before = tf.memory().numTensors
  calls.count = 0
  for (let i = 0; i < MEMORY_PASSES; i++) {
    await model.run(windows[i % windows.length] ?? new Float32Array(MODEL_WINDOW))
  }
  return {
    passes: MEMORY_PASSES,
    modelCalls: calls.count,
    tensorDelta: tf.memory().numTensors - before,
  }
}

async function main(): Promise<void> {
  const config: ReplayConfig = window.__replayConfig ?? {
    runId: 'local',
    software: false,
    recordings: [],
  }
  const out: ReplayOutput = {
    runId: config.runId,
    done: false,
    error: null,
    note: NOT_TESTED,
    backend: '',
    renderer: '',
    results: [],
    execution: null,
  }
  window.__orpheusReplay = out

  const calls = { count: 0 }
  const model = new PitchModel(async (): Promise<GraphModelLike> => {
    const loaded = await tf.loadGraphModel('/model/model.json')
    return {
      execute: (input, outputs) => {
        calls.count++
        return loaded.execute(input, outputs)
      },
      dispose: () => loaded.dispose(),
    }
  })
  try {
    await tf.setBackend('webgl')
    await tf.ready()
    out.backend = tf.getBackend()
    out.renderer = webglRenderer()
    if (out.backend !== 'webgl') {
      throw new Error(`The replay needs the WebGL backend, but TensorFlow.js is using "${out.backend}".`)
    }
    await model.load()
    const bank48 = await loadSampleBank(48000)
    await runScenarios(model, out, bank48)
    await runRecordings(model, out, config)
    out.execution = await memoryCheck(model, calls)
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err)
  } finally {
    model.dispose()
    out.done = true
  }
}

void main()
