import { describe, expect, it } from 'vitest'
import { MAX_LABELS, MAX_RECORDING_BYTES, decodeWav, parseLabels } from '../../replay/wav'

interface WavOptions {
  format?: number
  rate?: number
  channels?: number
  bits?: number
  /** Raw data bytes. */
  data: Uint8Array
  /** Chunk order: 'fmt' and 'data' by default. */
  order?: string[]
}

function chunk(id: string, body: Uint8Array, declaredSize = body.length): Uint8Array {
  const out = new Uint8Array(8 + body.length + (body.length % 2))
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i)
  new DataView(out.buffer).setUint32(4, declaredSize, true)
  out.set(body, 8)
  return out
}

function fmtBody({ format = 1, channels = 1, rate = 44100, bits = 16 }: WavOptions): Uint8Array {
  const body = new Uint8Array(16)
  const view = new DataView(body.buffer)
  view.setUint16(0, format, true)
  view.setUint16(2, channels, true)
  view.setUint32(4, rate, true)
  view.setUint32(8, (rate * channels * bits) / 8, true)
  view.setUint16(12, (channels * bits) / 8, true)
  view.setUint16(14, bits, true)
  return body
}

function wav(options: WavOptions): ArrayBuffer {
  const parts: Record<string, Uint8Array> = {
    fmt: chunk('fmt ', fmtBody(options)),
    data: chunk('data', options.data),
  }
  const body = (options.order ?? ['fmt', 'data']).map((name) => parts[name] ?? new Uint8Array())
  const total = body.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(12 + total)
  out.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  new DataView(out.buffer).setUint32(4, 4 + total, true)
  out.set([0x57, 0x41, 0x56, 0x45], 8) // WAVE
  let offset = 12
  for (const part of body) {
    out.set(part, offset)
    offset += part.length
  }
  return out.buffer
}

function int16(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 2)
  const view = new DataView(out.buffer)
  values.forEach((v, i) => view.setInt16(i * 2, v, true))
  return out
}

describe('decodeWav', () => {
  it('decodes supported recordings', () => {
    // 16-bit mono, 44.1 kHz.
    const mono = decodeWav(wav({ data: int16(16384, -16384, 0) }))
    expect(mono.sampleRate).toBe(44100)
    expect(Array.from(mono.samples)).toEqual([0.5, -0.5, 0])

    // 16-bit stereo, 48 kHz: channels are averaged.
    const stereo = decodeWav(
      wav({ channels: 2, rate: 48000, data: int16(16384, -8192, 0, 0) })
    )
    expect(stereo.sampleRate).toBe(48000)
    expect(Array.from(stereo.samples)).toEqual([0.125, 0])

    // 24-bit mono.
    const pcm24 = new Uint8Array([0x00, 0x00, 0x40, 0x00, 0x00, 0x80]) // +0.5, -1
    const out24 = decodeWav(wav({ bits: 24, data: pcm24 }))
    expect(Array.from(out24.samples)).toEqual([0.5, -1])

    // 32-bit float mono.
    const floats = new Uint8Array(new Float32Array([0.25]).buffer)
    const outFloat = decodeWav(wav({ format: 3, bits: 32, data: floats }))
    expect(Array.from(outFloat.samples)).toEqual([0.25])
  })

  it('reads RIFF chunks in any order and skips padded chunks', () => {
    const listChunk = chunk('LIST', new Uint8Array([1, 2, 3])) // odd size, so padded
    const decoded = decodeWav(
      wav({
        data: int16(8192),
        order: ['data', 'fmt'],
      })
    )
    expect(Array.from(decoded.samples)).toEqual([0.25])

    // An odd-sized chunk before fmt must be skipped using its padding.
    const base = new Uint8Array(wav({ data: int16(8192) }))
    const withList = new Uint8Array(base.length + listChunk.length)
    withList.set(base.subarray(0, 12), 0)
    withList.set(listChunk, 12)
    withList.set(base.subarray(12), 12 + listChunk.length)
    new DataView(withList.buffer).setUint32(4, withList.length - 8, true)
    expect(Array.from(decodeWav(withList.buffer).samples)).toEqual([0.25])
  })

  it('rejects unsafe files', () => {
    const error = (buffer: ArrayBuffer) => {
      try {
        decodeWav(buffer)
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
      throw new Error('expected decodeWav to throw')
    }

    expect(error(new ArrayBuffer(4))).toMatch(/RIFF\/WAVE/)
    // Checked before any byte is read, so no large buffer is needed.
    expect(error({ byteLength: MAX_RECORDING_BYTES + 1 } as ArrayBuffer)).toMatch(/larger than 256 MiB/)
    expect(error(wav({ rate: 22050, data: int16(0) }))).toMatch(/sample rate 22050/)
    expect(error(wav({ bits: 8, data: new Uint8Array([0]) }))).toMatch(/Unsupported format/)
    expect(error(wav({ bits: 32, data: new Uint8Array(4) }))).toMatch(/Unsupported format/)
    expect(error(wav({ channels: 3, data: new Uint8Array(6) }))).toMatch(/channel count 3/)
    expect(error(wav({ data: new Uint8Array(3) }))).toMatch(/whole number of samples/)
    expect(error(wav({ data: new Uint8Array(0) }))).toMatch(/no audio/)

    // A chunk that declares more bytes than the file holds is refused before reading.
    const truncated = new Uint8Array(wav({ data: int16(1, 2) }))
    new DataView(truncated.buffer).setUint32(40, 0xffffffff, true)
    expect(error(truncated.buffer)).toMatch(/declares 4294967295 bytes/)

    // Missing chunks are reported as file structure problems.
    const onlyFormat = new Uint8Array(wav({ order: ['fmt'], data: int16(0) }))
    expect(error(onlyFormat.buffer)).toMatch(/data chunk is missing/)

    // Eleven minutes of mono 16-bit audio: refused by the length limit, not decoded.
    const longBytes = 11 * 60 * 44100 * 2
    const long = new Uint8Array(wav({ data: new Uint8Array(longBytes) }))
    expect(error(long.buffer)).toMatch(/longer than 10 minutes/)
  })
})

describe('parseLabels', () => {
  it('validates recording labels', () => {
    const notes = parseLabels(
      {
        notes: [
          { midi: 64, time: 2 },
          { midi: 60, time: 1.25 },
          { midi: 67, time: 1.25 },
        ],
      },
      3
    )
    expect(notes).toEqual([
      { midi: 60, time: 1.25 },
      { midi: 67, time: 1.25 },
      { midi: 64, time: 2 },
    ])

    const bad = (value: unknown) => () => parseLabels(value, 3)
    expect(bad({})).toThrow(/Labels must look like/)
    expect(bad({ notes: [{ midi: 20, time: 1 }] })).toThrow(/pitch 20/)
    expect(bad({ notes: [{ midi: 109, time: 1 }] })).toThrow(/pitch 109/)
    expect(bad({ notes: [{ midi: 60.5, time: 1 }] })).toThrow(/pitch 60.5/)
    expect(bad({ notes: [{ midi: 60, time: -0.1 }] })).toThrow(/outside the audio/)
    expect(bad({ notes: [{ midi: 60, time: 3 }] })).toThrow(/outside the audio/)
    expect(bad({ notes: [{ midi: 60, time: 1 }, { midi: 60, time: 1 }] })).toThrow(/Duplicate/)
    expect(bad({ notes: [{ midi: 60 }] })).toThrow(/needs a midi and a time/)
    const tooMany = Array.from({ length: MAX_LABELS + 1 }, () => ({ midi: 60, time: 1 }))
    expect(bad({ notes: tooMany })).toThrow(/limit is 20000/)
  })
})
