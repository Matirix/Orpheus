import { describe, it, expect } from 'vitest'
import { parseMidi } from '../../src/songs/midi'

/** A file with 6/8, a 3/4 change at beat 6, and a tempo change to 90 at beat 4. */
async function changingMidi(): Promise<ArrayBuffer> {
  const { Midi } = await import('@tonejs/midi')
  const midi = new Midi()
  midi.header.setTempo(120)
  midi.header.tempos.push({ ticks: midi.header.ppq * 4, bpm: 90 })
  midi.header.timeSignatures.push({ ticks: 0, timeSignature: [6, 8] })
  midi.header.timeSignatures.push({ ticks: midi.header.ppq * 6, timeSignature: [3, 4] })
  midi.header.update()
  midi.addTrack().addNote({ midi: 60, ticks: 0, durationTicks: midi.header.ppq })
  return midi.toArray().buffer
}

describe('midi parser', () => {
  it('should quantize to 1/16 beat and have min duration 0.125', async () => {
    const { Midi } = await import('@tonejs/midi')
    const midi = new Midi()
    midi.header.setTempo(120)
    const track = midi.addTrack()
    track.addNote({
      midi: 60,
      ticks: 5,
      durationTicks: 3,
    })
    const buf = midi.toArray()
    const song = await parseMidi(buf.buffer)
    expect(song.parts.length).toBe(1)
    if (song.parts[0]) {
      expect(song.parts[0].notes[0]?.startBeat).toBeDefined()
      expect(song.parts[0].notes[0]?.beats).toBeGreaterThanOrEqual(0.125)
    }
  })

  it('keeps meter and tempo changes in quarter-note beats', async () => {
    const song = await parseMidi(await changingMidi())

    expect(song.meters).toEqual([
      { beat: 0, numerator: 6, denominator: 8 },
      { beat: 6, numerator: 3, denominator: 4 },
    ])
    expect(song.tempos.map((t) => t.beat)).toEqual([0, 4])
    // MIDI stores tempo as whole microseconds per beat, so 90 reads back as 90.00009.
    expect(song.tempos[0]?.bpm).toBe(120)
    expect(song.tempos[1]?.bpm).toBeCloseTo(90, 2)
    expect(song.bpm).toBe(120)
    expect(song.bpmTrusted).toBe(true)
  })

  it('fills in beat 0 and keeps the last change on a beat', async () => {
    const { Midi } = await import('@tonejs/midi')
    const midi = new Midi()
    const q = midi.header.ppq
    midi.header.tempos.push({ ticks: q * 2, bpm: 60 })
    midi.header.tempos.push({ ticks: q * 2, bpm: 120 })
    midi.header.timeSignatures.push({ ticks: q * 4, timeSignature: [3, 4] })
    midi.header.timeSignatures.push({ ticks: q * 4, timeSignature: [6, 8] })
    midi.header.update()
    midi.addTrack().addNote({ midi: 60, ticks: 0, durationTicks: q * 8 })

    const song = await parseMidi(midi.toArray().buffer)

    expect(song.meters).toEqual([
      { beat: 0, numerator: 4, denominator: 4 },
      { beat: 4, numerator: 6, denominator: 8 },
    ])
    expect(song.tempos).toEqual([
      { beat: 0, bpm: 120 },
      { beat: 2, bpm: 120 },
    ])
    expect(song.bpm).toBe(120)
  })

  it('does not trust the tempo of a raw transcription', async () => {
    const bytes = await changingMidi()

    const raw = await parseMidi(bytes, 'transcription')
    expect(raw.source).toBe('transcription')
    expect(raw.bpmTrusted).toBe(false)
    expect(raw.bpm).toBe(120)

    expect((await parseMidi(bytes)).bpmTrusted).toBe(true)
  })
})
