import type { LabelledNote } from './types'

export const MAX_RECORDING_SECONDS = 10 * 60
export const MAX_RECORDING_BYTES = 256 * 1024 * 1024
export const MAX_LABELS = 20000
const SUPPORTED_RATES = [44100, 48000]
const MIN_MIDI = 21
const MAX_MIDI = 108
const WAVE_FORMAT_PCM = 1
const WAVE_FORMAT_FLOAT = 3
const WAVE_FORMAT_EXTENSIBLE = 0xfffe

/**
 * Decodes a 16-bit, 24-bit or 32-bit float WAV file, mono or stereo, at 44.1 or
 * 48 kHz. Every size is checked against the limits before any sample is read,
 * and stereo is averaged to mono.
 */
export function decodeWav(buffer: ArrayBuffer): { sampleRate: number; samples: Float32Array } {
  if (buffer.byteLength > MAX_RECORDING_BYTES) {
    throw new Error(`The file is larger than ${MAX_RECORDING_BYTES / 1024 / 1024} MiB.`)
  }
  const view = new DataView(buffer)
  if (buffer.byteLength < 12 || text(view, 0) !== 'RIFF' || text(view, 8) !== 'WAVE') {
    throw new Error('File structure: this is not a RIFF/WAVE file.')
  }

  let format: { code: number; channels: number; sampleRate: number; bits: number } | null = null
  let data: { start: number; size: number } | null = null
  let offset = 12
  while (offset + 8 <= buffer.byteLength && !(format && data)) {
    const id = text(view, offset)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (body + size > buffer.byteLength) {
      throw new Error(
        `File structure: the "${id.trim()}" chunk declares ${size} bytes, but the file ends first.`
      )
    }
    if (id === 'fmt ') {
      if (size < 16) throw new Error('File structure: the fmt chunk is too short.')
      let code = view.getUint16(body, true)
      if (code === WAVE_FORMAT_EXTENSIBLE) {
        if (size < 26) throw new Error('File structure: the fmt chunk is too short.')
        code = view.getUint16(body + 24, true)
      }
      format = {
        code,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      }
    } else if (id === 'data') {
      data = { start: body, size }
    }
    offset = body + size + (size % 2)
  }

  if (!format) throw new Error('File structure: the fmt chunk is missing.')
  if (!data) throw new Error('File structure: the data chunk is missing.')
  if (!SUPPORTED_RATES.includes(format.sampleRate)) {
    throw new Error(
      `Unsupported sample rate ${format.sampleRate} Hz. Export the recording at 44100 or 48000 Hz.`
    )
  }
  const isPcm = format.code === WAVE_FORMAT_PCM && (format.bits === 16 || format.bits === 24)
  const isFloat = format.code === WAVE_FORMAT_FLOAT && format.bits === 32
  if (!isPcm && !isFloat) {
    throw new Error(
      `Unsupported format: ${format.bits}-bit (code ${format.code}). Use 16-bit or 24-bit PCM, or 32-bit float.`
    )
  }
  if (format.channels !== 1 && format.channels !== 2) {
    throw new Error(`Unsupported channel count ${format.channels}. Use mono or stereo.`)
  }

  const bytesPerSample = format.bits / 8
  const frameBytes = bytesPerSample * format.channels
  if (data.size % frameBytes !== 0) {
    throw new Error('File structure: the data chunk does not hold a whole number of samples.')
  }
  const frames = data.size / frameBytes
  if (frames === 0) throw new Error('The recording has no audio.')
  if (frames > MAX_RECORDING_SECONDS * format.sampleRate) {
    throw new Error(`The recording is longer than ${MAX_RECORDING_SECONDS / 60} minutes.`)
  }

  const samples = new Float32Array(frames)
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0
    for (let channel = 0; channel < format.channels; channel++) {
      const at = data.start + frame * frameBytes + channel * bytesPerSample
      const value = isFloat
        ? view.getFloat32(at, true)
        : format.bits === 16
          ? view.getInt16(at, true) / 32768
          : pcm24(view, at) / 8388608
      if (!Number.isFinite(value)) throw new Error('File structure: the audio has invalid samples.')
      sum += value
    }
    samples[frame] = sum / format.channels
  }
  return { sampleRate: format.sampleRate, samples }
}

/** Checks the label file and returns its notes sorted by time, then pitch. */
export function parseLabels(value: unknown, durationSeconds: number): LabelledNote[] {
  const shape = 'Labels must look like {"notes": [{"midi": 60, "time": 1.25}]}.'
  if (typeof value !== 'object' || value === null || !('notes' in value)) {
    throw new Error(shape)
  }
  const list: unknown = value.notes
  if (!Array.isArray(list)) throw new Error(shape)
  if (list.length > MAX_LABELS) {
    throw new Error(`There are ${list.length} labels; the limit is ${MAX_LABELS}.`)
  }
  const notes = list.map((item: unknown, index: number): LabelledNote => {
    if (typeof item !== 'object' || item === null || !('midi' in item) || !('time' in item)) {
      throw new Error(`Label ${index + 1} needs a midi and a time.`)
    }
    const { midi, time } = item
    if (typeof midi !== 'number' || !Number.isInteger(midi) || midi < MIN_MIDI || midi > MAX_MIDI) {
      throw new Error(`Label ${index + 1} has pitch ${String(midi)}; use MIDI ${MIN_MIDI}-${MAX_MIDI}.`)
    }
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time >= durationSeconds) {
      throw new Error(`Label ${index + 1} has time ${String(time)}, outside the audio.`)
    }
    return { midi, time }
  })
  notes.sort((a, b) => a.time - b.time || a.midi - b.midi)
  for (let i = 1; i < notes.length; i++) {
    const previous = notes[i - 1]
    const current = notes[i]
    if (previous && current && previous.midi === current.midi && previous.time === current.time) {
      throw new Error(`Duplicate label: MIDI ${current.midi} at ${current.time} s.`)
    }
  }
  return notes
}

function text(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  )
}

function pcm24(view: DataView, at: number): number {
  const value = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16)
  return value & 0x800000 ? value - 0x1000000 : value
}
