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
  it('preserves exact rounded timing', async () => {
    const { Midi } = await import('@tonejs/midi')
    const midi = new Midi()
    midi.header.setTempo(120)
    midi.header.tempos.push({ ticks: 1920, bpm: 90 }) // tempo change at beat 4
    midi.header.update()
    // The file has 480 ticks per beat, so one 1/16 beat is 30 ticks.
    expect(midi.header.ppq).toBe(480)
    const track = midi.addTrack()
    // Each note's start and length are rounded to the nearest 1/16 beat (halves round up).
    track.addNote({ midi: 60, ticks: 960, durationTicks: 240 }) // on the grid: 2, 0.5
    track.addNote({ midi: 61, ticks: 1080, durationTicks: 360 }) // on the grid: 2.25, 0.75
    track.addNote({ midi: 62, ticks: 1450, durationTicks: 370 }) // 3.0208 -> 3; 0.7708 -> 0.75
    track.addNote({ midi: 63, ticks: 1945, durationTicks: 400 }) // 4.0521 -> 4.0625; 0.8333 -> 0.8125
    track.addNote({ midi: 64, ticks: 2415, durationTicks: 75 }) // 5.03125 is halfway -> 5.0625; 5/32 -> 3/16
    track.addNote({ midi: 65, ticks: 2880, durationTicks: 1 }) // 6; a 1-tick note takes the 0.125 minimum
    track.addNote({ midi: 66, ticks: 3840, durationTicks: 480 }) // 8, one beat, after the tempo change

    const song = await parseMidi(midi.toArray().slice().buffer)

    expect(song.parts).toHaveLength(1)
    expect(song.tempos.map((t) => t.beat)).toEqual([0, 4])
    expect(song.parts[0]?.notes.map(({ midi, startBeat, beats }) => ({ midi, startBeat, beats })))
      .toEqual([
        { midi: 60, startBeat: 2, beats: 0.5 },
        { midi: 61, startBeat: 2.25, beats: 0.75 },
        { midi: 62, startBeat: 3, beats: 0.75 },
        { midi: 63, startBeat: 4.0625, beats: 0.8125 },
        { midi: 64, startBeat: 5.0625, beats: 0.1875 },
        { midi: 65, startBeat: 6, beats: 0.125 },
        { midi: 66, startBeat: 8, beats: 1 },
      ])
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
