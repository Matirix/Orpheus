import { createSong, type SimpleNote } from './model'
import type { MeterChange, Song, TempoChange } from './types'

interface ToneJSMidiNote {
  midi: number
  ticks: number
  durationTicks: number
}

interface ToneJSMidiTrack {
  name?: string
  instrument?: {
    name?: string
    percussion?: boolean
  }
  notes: ToneJSMidiNote[]
}

interface ToneJSMidiTimeSignature {
  ticks: number
  timeSignature: number[]
}

interface ToneJSMidiTempo {
  ticks: number
  bpm: number
}

interface ToneJSMidi {
  header: {
    ppq: number
    tempos: ToneJSMidiTempo[]
    timeSignatures: ToneJSMidiTimeSignature[]
  }
  tracks: ToneJSMidiTrack[]
}

const DEFAULT_BPM = 100

function roundToSixtyFourth(beats: number): number {
  return Math.round(beats * 16) / 16
}

function isPositive(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0
}

/** Sorted by beat. Where two changes share a beat, the later one in the file wins. */
function byBeat<T extends { beat: number }>(changes: T[]): T[] {
  const sorted: T[] = []
  for (const change of [...changes].sort((a, b) => a.beat - b.beat)) {
    const last = sorted[sorted.length - 1]
    if (last && last.beat === change.beat) sorted[sorted.length - 1] = change
    else sorted.push(change)
  }
  return sorted
}

/**
 * Parses MIDI bytes into a song. A `transcription` is raw output from the
 * transcriber, so its tempo is not trusted; a plain `midi` file is.
 */
export async function parseMidi(
  buffer: ArrayBuffer,
  source: 'midi' | 'transcription' = 'midi'
): Promise<Song> {
  const { Midi } = await import('@tonejs/midi')
  const midi = new Midi(buffer) as ToneJSMidi
  const ppq = midi.header.ppq

  const meters: MeterChange[] = byBeat(
    midi.header.timeSignatures.flatMap((ts) => {
      const numerator = ts.timeSignature[0]
      const denominator = ts.timeSignature[1]
      const beat = ts.ticks / ppq
      if (!isPositive(numerator) || !isPositive(denominator) || !(beat >= 0)) return []
      return [{ beat, numerator, denominator }]
    })
  )
  if (meters[0]?.beat !== 0) {
    meters.unshift({ beat: 0, numerator: 4, denominator: 4 })
  }

  const tempos: TempoChange[] = byBeat(
    midi.header.tempos.flatMap((t) => {
      const beat = t.ticks / ppq
      if (!isPositive(t.bpm) || !(beat >= 0)) return []
      return [{ beat, bpm: t.bpm }]
    })
  )
  const firstTempo = tempos[0]
  if (!firstTempo || firstTempo.beat > 0) {
    tempos.unshift({ beat: 0, bpm: firstTempo?.bpm ?? DEFAULT_BPM })
  }

  const parts = midi.tracks
    .filter((t) => !t.instrument?.percussion)
    .map((t, i) => {
      const name = t.name || t.instrument?.name || `Track ${i + 1}`
      const notes: SimpleNote[] = t.notes
        .filter((n) => n.midi >= 21 && n.midi <= 108)
        .map((n) => ({
          midi: n.midi,
          startBeat: roundToSixtyFourth(n.ticks / ppq),
          beats: Math.max(0.125, roundToSixtyFourth(n.durationTicks / ppq)),
        }))
      return { name, notes }
    })
    .filter((p) => p.notes.length > 0)

  return createSong({
    source,
    bpm: tempos[0]?.bpm ?? DEFAULT_BPM,
    bpmTrusted: source === 'midi',
    meters,
    tempos,
    parts,
  })
}
