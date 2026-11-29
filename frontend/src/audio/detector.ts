import type { DetectionProgress, NoteOnEvent } from './events'

export type Unsubscribe = () => void
export type DetectorSpeed = 'fast' | 'balanced' | 'accurate'

export interface DetectorSettings {
  frameThreshold: number // lights keys only
  onsetThreshold: number // creates note events
  gate: number // RMS, 0..1
  speed: DetectorSpeed
}

export const DEFAULT_DETECTOR_SETTINGS: Readonly<DetectorSettings> = {
  frameThreshold: 0.3,
  onsetThreshold: 0.5,
  gate: 0.003,
  speed: 'balanced',
}

export interface Diagnostics {
  ctxState: string
  ctxSampleRate: number
  chunkCount: number
  inputLevel: number
  gate: number
  peakProb: number
  inferenceMs: number // smoothed pass time, P
  snapshotAgeMs: number // age of the newest sample when the pass finished
  skippedSeconds: number // total length of reported gaps since start()
  tensorCount: number
  baseLatencyMs: number | null // not mic latency
  outputLatencyMs: number | null // not mic latency
  inputLabel: string
  inputSettings: string // JSON text of track.getSettings() and the three supported-constraint flags
}

export const EMPTY_DIAGNOSTICS: Readonly<Diagnostics> = {
  ctxState: 'closed',
  ctxSampleRate: 0,
  chunkCount: 0,
  inputLevel: 0,
  gate: DEFAULT_DETECTOR_SETTINGS.gate,
  peakProb: 0,
  inferenceMs: 0,
  snapshotAgeMs: 0,
  skippedSeconds: 0,
  tensorCount: 0,
  baseLatencyMs: null,
  outputLatencyMs: null,
  inputLabel: '',
  inputSettings: '',
}

export interface NoteDetector {
  /** Load and warm the model. Safe to call repeatedly. Never asks for the mic. */
  preload(): Promise<void>
  /** Start capture. A supplied context is never closed here; a context created here is closed by stop(). */
  start(ctx?: AudioContext): Promise<void>
  /** Stop capture but keep the model. No callback from the stopped run may happen later. */
  stop(): void
  /** Stop and free the model. A later preload() or start() loads it again. */
  dispose(): void
  onNotes(cb: (sounding: Set<number>) => void): Unsubscribe
  onEvent(cb: (event: NoteOnEvent) => void): Unsubscribe
  onProgress(cb: (progress: DetectionProgress) => void): Unsubscribe
  /** One call per captured batch; time is the batch's end. */
  onLevel(cb: (rms: number, peak: number, time: number) => void): Unsubscribe
  /** Called before start() resolves. */
  onStarted(cb: (inputLabel: string) => void): Unsubscribe
  /** Ended or muted track, or a context that stops running. stop() is called first. Never called for a user stop. */
  onInterrupted(cb: (reason: string) => void): Unsubscribe
  setExpected(midis: readonly number[]): void
  setSettings(settings: Partial<DetectorSettings>): void
  getSettings(): DetectorSettings
  getDiagnostics(): Diagnostics
}
