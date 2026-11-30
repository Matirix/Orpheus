import { describe, expect, it } from 'vitest'
import type { RunLog } from '../../src/game/engine'
import type { Verdict, VerdictEntry } from '../../src/game/judge'
import { summarizeRun } from '../../src/game/summary'
import { createSong } from '../../src/songs/model'
import type { Measure, Song } from '../../src/songs/types'

/** Four-beat bars, one quarter note on every beat: `bars` bars in all. */
function songOfBars(bars: number): Song {
  const notes = Array.from({ length: bars * 4 }, (_, i) => ({ midi: 60, startBeat: i, beats: 1 }))
  return createSong({ source: 'midi', bpm: 120, bpmTrusted: true, parts: [{ name: 'Melody', notes }] })
}

function entry(
  verdict: Verdict,
  beat: number,
  offsetMs: number | null = null,
  lap = 0
): VerdictEntry {
  const noteId = verdict === 'extra' || verdict === 'unsure' ? null : `n${beat}`
  return { verdict, midi: 60, beat, noteId, offsetMs, lap }
}

function runOf(entries: VerdictEntry[], patch: Partial<RunLog> = {}): RunLog {
  return {
    mode: 'timed',
    entries,
    totalNotes: entries.length,
    laps: 1,
    timingReliable: false,
    completed: true,
    ...patch,
  }
}

describe('summarizeRun', () => {
  it('counts verdicts and excludes unknown notes', () => {
    const song = songOfBars(2)
    const log = runOf(
      [
        entry('hit', 0, 10),
        entry('early', 1, -150),
        entry('late', 2, 200),
        entry('missed', 3),
        entry('unknown', 4),
        entry('hit', 5, 0),
        entry('extra', 9),
        entry('unsure', 10),
      ],
      { totalNotes: 6 }
    )
    const summary = summarizeRun(log, song)
    expect(summary).toMatchObject({
      hit: 2,
      early: 1,
      late: 1,
      missed: 1,
      unknown: 1,
      extra: 1,
      unsure: 1,
      total: 6,
    })
    // (hit + early + late) / (total - unknown) = 4 / 5
    expect(summary.accuracy).toBeCloseTo(0.8)
  })

  it('scores only judged notes after a stopped run', () => {
    const song = songOfBars(2)
    const entries = [entry('hit', 0, 0), entry('missed', 1), entry('hit', 2, 0)]
    // Five notes were never played, so they are not in the entries at all.
    const stopped = summarizeRun(runOf(entries, { totalNotes: 8, completed: false }), song)
    expect(stopped.accuracy).toBeCloseTo(2 / 3)
    // The same entries count as 2 of 8 when the run completed.
    const completed = summarizeRun(runOf(entries, { totalNotes: 8, completed: true }), song)
    expect(completed.accuracy).toBeCloseTo(0.25)
  })

  it('handles runs with nothing to score', () => {
    const song = songOfBars(2)
    expect(summarizeRun(runOf([]), song).accuracy).toBeNull()
    expect(
      summarizeRun(runOf([entry('unknown', 0), entry('unsure', 1)], { totalNotes: 1 }), song)
        .accuracy
    ).toBeNull()
    // Extra notes are never judged, so they do not make a score either.
    expect(
      summarizeRun(runOf([entry('extra', 0)], { totalNotes: 1, completed: false }), song).accuracy
    ).toBeNull()
  })

  it('reports timing only when calibrated', () => {
    const song = songOfBars(2)
    const entries = [
      entry('hit', 0, 10),
      entry('early', 1, -40),
      entry('late', 2, 30),
      entry('hit', 3, 50),
    ]
    // Four offsets sorted: -40, 10, 30, 50. The middle pair averages to 20.
    expect(summarizeRun(runOf(entries, { timingReliable: true }), song).medianOffsetMs).toBe(20)
    expect(summarizeRun(runOf(entries, { timingReliable: false }), song).medianOffsetMs).toBeNull()
    // An odd count takes the middle value, and an even pair rounds to a whole number.
    const three = [entry('hit', 0, 10), entry('hit', 1, -5), entry('late', 2, 30)]
    expect(summarizeRun(runOf(three, { timingReliable: true }), song).medianOffsetMs).toBe(10)
    const pair = [entry('hit', 0, 1), entry('hit', 1, 2)]
    expect(summarizeRun(runOf(pair, { timingReliable: true }), song).medianOffsetMs).toBe(2)
    expect(
      summarizeRun(runOf([entry('missed', 0)], { timingReliable: true }), song).medianOffsetMs
    ).toBeNull()
  })

  it('groups entries by played measure', () => {
    const base = songOfBars(4)
    // A pickup, then bars 1 and 2, then a repeat of bars 1 and 2 with the same numbers.
    const measures: Measure[] = [
      { number: '0', startBeat: 0, beats: 1 },
      { number: '1', startBeat: 1, beats: 4 },
      { number: '2', startBeat: 5, beats: 4 },
      { number: '1', startBeat: 9, beats: 4 },
      { number: '2', startBeat: 13, beats: 4 },
    ]
    const song: Song = { ...base, measures }
    const before = structuredClone(song)
    const log = runOf(
      [
        entry('hit', 0),
        entry('missed', 1),
        entry('hit', 4.5),
        entry('missed', 5),
        entry('hit', 5 - 1e-7), // within the slack of the boundary, so it is the start of bar 2
        entry('hit', 9.5),
        entry('extra', 16.5),
        entry('extra', 17), // at the end of the song: the last measure
        entry('extra', 40),
        entry('extra', -0.5), // before the first measure: the first one
        entry('hit', 0, 0, 1), // second lap adds to the same pickup
      ],
      { laps: 2 }
    )
    const summary = summarizeRun(log, song)
    expect(
      summary.bars.map((b) => [b.index, b.number, b.startBeat, b.endBeat, b.correct, b.missed, b.total, b.extra])
    ).toEqual([
      [0, '0', 0, 1, 2, 0, 2, 1],
      [1, '1', 1, 5, 1, 1, 2, 0],
      [2, '2', 5, 9, 1, 1, 2, 0],
      [3, '1', 9, 13, 1, 0, 1, 0],
      [4, '2', 13, 17, 0, 0, 0, 3],
    ])
    expect(structuredClone(song)).toEqual(before)
    expect(log.entries).toHaveLength(11)
  })

  it('finds the weakest bars without punishing uncertainty', () => {
    // Bars are numbered 1 to 6 in the comments; the expected indexes are 0-based.
    const song = songOfBars(6)
    const entries = [
      // Bar 1: all hit.
      ...[0, 1, 2, 3].map((b) => entry('hit', b, 0)),
      // Bar 2: one hit, three missed. Ratio 0.25, the weakest.
      entry('hit', 4, 0),
      entry('missed', 5),
      entry('missed', 6),
      entry('missed', 7),
      // Bar 3: two hit, two missed. Ratio 0.5 with two misses.
      entry('hit', 8, 0),
      entry('hit', 9, 0),
      entry('missed', 10),
      entry('missed', 11),
      // Bar 4: three hit and an unknown note. Unknown does not count, so it is not weak.
      entry('hit', 12, 0),
      entry('hit', 13, 0),
      entry('hit', 14, 0),
      entry('unknown', 15),
      // Bar 5: three hit, one unsure, two extras. Two extras make it weak, with ratio 1.
      entry('hit', 16, 0),
      entry('hit', 17, 0),
      entry('hit', 18, 0),
      entry('unsure', 19),
      entry('extra', 19.5),
      entry('extra', 19.75),
      // Bar 6: one hit and one missed. Ratio 0.5 with one miss, so after bar 3.
      entry('hit', 20, 0),
      entry('missed', 21),
    ]
    const summary = summarizeRun(runOf(entries), song)
    // Sorted by ratio, then by misses plus extras. Bars 2, 3, 6 and 5 are weak; only three are kept.
    expect(summary.weakBars.map((b) => b.index)).toEqual([1, 2, 5])
    // Bar 5 is still listed in every bar, with its two extras.
    expect(summary.bars.find((b) => b.index === 4)).toMatchObject({ total: 3, correct: 3, extra: 2 })

    const weak = (list: VerdictEntry[]) =>
      summarizeRun(runOf(list), song).weakBars.map((b) => b.index)
    const hits = (...beats: number[]) => beats.map((b) => entry('hit', b, 0))
    const misses = (...beats: number[]) => beats.map((b) => entry('missed', b))
    const extras = (...beats: number[]) => beats.map((b) => entry('extra', b))

    // Unknown notes count neither way: index 0 stays 3 of 3 and index 1 stays 3 of 4.
    // Index 2 has one extra and one unsure sound, so it does not have two extras.
    expect(
      weak([
        ...hits(0, 1, 2),
        entry('unknown', 3),
        ...hits(4, 5, 6),
        ...misses(7),
        entry('unknown', 7.5),
        ...hits(8, 9, 10, 11),
        ...extras(11.5),
        entry('unsure', 11.75),
      ])
    ).toEqual([1])

    // Exactly 0.8 is not weak. 0.75 is.
    expect(weak([...hits(0, 1, 2, 3), ...misses(3.5), ...hits(4, 5, 6), ...misses(7)])).toEqual([1])

    // All three ratios are 0.5. Misses plus extras are 1, 2 and 2, so the last two go by index.
    expect(
      weak([
        ...hits(0),
        ...misses(1),
        ...hits(4),
        ...misses(5),
        ...extras(6),
        ...hits(8, 9),
        ...misses(10, 11),
      ])
    ).toEqual([1, 2, 0])

    // The sum decides: one miss and two extras come before two misses.
    expect(
      weak([...hits(0, 1), ...misses(2, 3), ...hits(4), ...misses(5), ...extras(6, 7)])
    ).toEqual([1, 0])

    // Two extras make a bar with no judged notes weak, but its ratio is 1, so it comes last.
    expect(weak([...extras(0, 1), ...hits(4), ...misses(5)])).toEqual([1, 0])
  })
})
