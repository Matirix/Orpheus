/**
 * Client for a song's rhythm: the beats and bar lines found for a
 * transcription, and the fixes the player makes to them. See
 * backend/app/rhythm/api.py for the other half.
 */

import { apiBase, serverMessage, sleep, unreachable } from './client'
import { getJob } from './youtube'

export interface RhythmCorrections {
  tempo_factor: 0.5 | 1 | 2
  downbeat_shift: number // integer, 0..11; applied modulo tracked beats per bar
  meter: { numerator: number; denominator: number } | null // null = detect
  grid: 'auto' | 'straight' | 'triplet'
  hands: Record<string, 'left' | 'right'> // performance note id ("n12") -> hand
}

export interface RhythmNote {
  id: string
  midi: number
  bar: number // 0-based score bar
  beat: number // quarter notes from the start of that bar
  hand: 'left' | 'right'
}

export interface RhythmInfo {
  version: 1
  source: 'beat_this' | 'librosa'
  bpm: number // quarter notes per minute
  meter: { numerator: number; denominator: number }
  meter_confident: boolean
  fifths: number
  dropped_duplicates: number
  corrections: RhythmCorrections
  notes: RhythmNote[]
}

const POLL_MS = 2000

/** The same budget as a transcription: 15 minutes of polling. */
const MAX_CHECKS = 450

function rhythmPath(id: string): string {
  return `/api/songs/${encodeURIComponent(id)}/rhythm`
}

/** Sends a request, turning a network failure into the same message every client shows. */
async function request(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${apiBase()}${path}`, init)
  } catch {
    throw unreachable()
  }
}

async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => null)
}

function failure(data: unknown, fallback: string): Error {
  return new Error(serverMessage(isRecord(data) ? data : {}) ?? fallback)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInt(value: unknown, min = -Infinity, max = Infinity): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function isMeter(value: unknown): value is { numerator: number; denominator: number } {
  if (!isRecord(value)) return false
  const { numerator, denominator } = value
  return isInt(numerator, 1) && isInt(denominator, 1)
}

function isHands(value: unknown): value is Record<string, 'left' | 'right'> {
  return isRecord(value) && Object.values(value).every((hand) => hand === 'left' || hand === 'right')
}

function isCorrections(value: unknown): value is RhythmCorrections {
  if (!isRecord(value)) return false
  const { tempo_factor, downbeat_shift, meter, grid, hands } = value
  return (
    (tempo_factor === 0.5 || tempo_factor === 1 || tempo_factor === 2) &&
    isInt(downbeat_shift, 0, 11) &&
    (meter === null || isMeter(meter)) &&
    (grid === 'auto' || grid === 'straight' || grid === 'triplet') &&
    isHands(hands)
  )
}

function isNote(value: unknown): value is RhythmNote {
  if (!isRecord(value)) return false
  const { id, midi, bar, beat, hand } = value
  return (
    typeof id === 'string' &&
    isInt(midi, 0, 127) &&
    isInt(bar, 0) &&
    typeof beat === 'number' &&
    Number.isFinite(beat) &&
    beat >= 0 &&
    (hand === 'left' || hand === 'right')
  )
}

function isInfo(value: unknown): value is RhythmInfo {
  if (!isRecord(value)) return false
  const { version, source, bpm, meter, meter_confident, fifths, dropped_duplicates, corrections, notes } =
    value
  return (
    version === 1 &&
    (source === 'beat_this' || source === 'librosa') &&
    typeof bpm === 'number' &&
    Number.isFinite(bpm) &&
    bpm > 0 &&
    isMeter(meter) &&
    typeof meter_confident === 'boolean' &&
    isInt(fifths) &&
    isInt(dropped_duplicates, 0) &&
    isCorrections(corrections) &&
    Array.isArray(notes) &&
    notes.every(isNote)
  )
}

function parseInfo(data: unknown): RhythmInfo {
  if (!isInfo(data)) throw new Error('The backend sent rhythm data that could not be read.')
  return data
}

/** The song's rhythm, or null when it has none yet (404). */
export async function getRhythm(id: string): Promise<RhythmInfo | null> {
  const res = await request(rhythmPath(id))
  if (res.status === 404) return null
  const data = await readJson(res)
  if (!res.ok) throw failure(data, `Could not load the rhythm (${res.status}).`)
  return parseInfo(data)
}

/** Saves the whole set of corrections and returns the rebuilt rhythm. */
export async function saveRhythm(id: string, corrections: RhythmCorrections): Promise<RhythmInfo> {
  const res = await request(rhythmPath(id), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(corrections),
  })
  const data = await readJson(res)
  if (!res.ok) throw failure(data, `Could not save the fixes (${res.status}).`)
  return parseInfo(data)
}

/**
 * Downloads the song's audio again and finds its beats. Starts the job, then
 * polls it until it is done or failed. The MIDI is not downloaded: the
 * transcription stays as it was.
 */
export async function reanalyze(
  id: string,
  onProgress: (message: string) => void,
  pollMs: number = POLL_MS
): Promise<void> {
  const res = await request(`/api/songs/${encodeURIComponent(id)}/reanalyze`, { method: 'POST' })
  const data = await readJson(res)
  if (!res.ok) throw failure(data, `Could not start the analysis (${res.status}).`)
  const jobId = isRecord(data) ? data['id'] : undefined
  if (typeof jobId !== 'string' || !jobId) {
    throw new Error('The backend did not return a job id.')
  }

  let shown = ''
  for (let checks = 0; checks < MAX_CHECKS; checks++) {
    if (checks > 0) await sleep(pollMs)
    const job = await getJob(jobId)
    if (job.message && job.message !== shown) {
      shown = job.message
      onProgress(job.message)
    }
    if (job.status === 'done') return
    if (job.status === 'error') throw new Error(job.message || 'The analysis failed.')
  }
  throw new Error('The analysis timed out after 15 minutes.')
}
