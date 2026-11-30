import { describe, it, expect } from 'vitest'
import { SongClock } from '../../src/game/clock'
import {
  MetronomeScheduler,
  countInLength,
  pulsesBetween,
} from '../../src/game/metronome'
import { createSong } from '../../src/songs/model'
import type { Song } from '../../src/songs/types'
import { testSong } from '../helpers/song'

/** A song in one meter, with one note that spans `beats`. */
function songOf(numerator: number, denominator: number, beats: number): Song {
  return createSong({
    source: 'midi',
    bpm: 120,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator, denominator }],
    parts: [{ name: 'Melody', notes: [{ midi: 60, startBeat: 0, beats }] }],
  })
}

const meterRows = [
  { meter: '2/4', numerator: 2, denominator: 4, pulse: 1, count: 2 },
  { meter: '3/4', numerator: 3, denominator: 4, pulse: 1, count: 3 },
  { meter: '4/4', numerator: 4, denominator: 4, pulse: 1, count: 4 },
  { meter: '5/4', numerator: 5, denominator: 4, pulse: 1, count: 5 },
  { meter: '3/8', numerator: 3, denominator: 8, pulse: 0.5, count: 3 },
  { meter: '6/8', numerator: 6, denominator: 8, pulse: 1.5, count: 2 },
  { meter: '12/8', numerator: 12, denominator: 8, pulse: 1.5, count: 4 },
]

describe('metronome', () => {
  it.each(meterRows)('uses each meter\'s felt pulse', ({ numerator, denominator, pulse, count }) => {
    const bar = (numerator * 4) / denominator
    const pulses = pulsesBetween(songOf(numerator, denominator, bar), 0, 0, 0, bar)
    expect(pulses.map((p) => p.beat)).toEqual(Array.from({ length: count }, (_, k) => k * pulse))
    expect(pulses.map((p) => p.accent)).toEqual(Array.from({ length: count }, (_, k) => k === 0))
  })

  it('aligns pickups and meter changes', () => {
    // (a) a 3-beat pickup before a full 4/4 bar: its pulses end on the bar line, none accented
    const pickup: Song = {
      ...songOf(4, 4, 11),
      measures: [
        { number: '0', startBeat: 0, beats: 3 },
        { number: '1', startBeat: 3, beats: 4 },
        { number: '2', startBeat: 7, beats: 4 },
      ],
    }
    const pickupPulses = pulsesBetween(pickup, 0, 0, 0, 11)
    expect(pickupPulses.map((p) => [p.beat, p.accent])).toEqual([
      [0, false], [1, false], [2, false],
      [3, true], [4, false], [5, false], [6, false],
      [7, true], [8, false], [9, false], [10, false],
    ])

    // (b) 4/4 for 4 beats, then 6/8 from beat 4: the pulse size changes at the boundary once
    const change = createSong({
      source: 'midi',
      bpm: 120,
      bpmTrusted: true,
      meters: [
        { beat: 0, numerator: 4, denominator: 4 },
        { beat: 4, numerator: 6, denominator: 8 },
      ],
      parts: [{ name: 'Melody', notes: [{ midi: 60, startBeat: 0, beats: 10 }] }],
    })
    const beats = pulsesBetween(change, 0, 0, 0, 8).map((p) => p.beat)
    expect(beats).toEqual([0, 1, 2, 3, 4, 5.5, 7])
    expect(new Set(beats).size).toBe(beats.length)
  })

  it('keeps slow count-ins short', () => {
    const fourFour = songOf(4, 4, 4)
    // 4/4 at 0.5 beats/s: a bar is 4 / 0.5 = 8 s, over 6 s; two beats take 4 s
    expect(countInLength(fourFour, 0, 0.5)).toBe(2)
    // 4/4 at 0.25 beats/s: a bar is 16 s and two beats 8 s, both over 6 s; one beat is 4 s
    expect(countInLength(fourFour, 0, 0.25)).toBe(1)
    // 4/4 at 2 beats/s: a bar is 2 s, so the full bar is used
    expect(countInLength(fourFour, 0, 2)).toBe(4)
    // 6/8 at 0.5 beats/s: a bar is 3 / 0.5 = 6 s, which is not over 6 s
    expect(countInLength(songOf(6, 8, 3), 0, 0.5)).toBe(3)
    // a bar of exactly 6 s is not over the limit, at any whole speed from 25 to 100%
    for (const numerator of [2, 3, 4, 5]) {
      for (let percent = 25; percent <= 100; percent++) {
        const bpm = (numerator * 1000) / percent
        const bps = (bpm * percent) / 100 / 60
        expect(countInLength(songOf(numerator, 4, numerator), 0, bps), `${numerator}/4 at ${percent}%`).toBe(
          numerator
        )
      }
    }
  })

  it('does not burst after a stall', () => {
    const song = testSong([{ midi: 60, startBeat: 0, beats: 40 }])
    const clock = new SongClock()
    clock.reset(0, 0, 2) // 2 beats a second, so beat 20 is at 10 s
    const clicks: { time: number; accent: boolean }[] = []
    const scheduler = new MetronomeScheduler((time, accent) => clicks.push({ time, accent }))
    scheduler.reset(0)

    // Beats 0 to 19 are more than 50 ms late, so they are not clicked.
    scheduler.tick(10, clock, song, 0, 0, 40, true)
    // Beat 20 is due exactly at 10 s, so it is clicked at 10 s.
    expect(clicks).toEqual([{ time: 10, accent: true }])
    expect(scheduler.lamp(10)).toEqual({ beat: 20, accent: true })
    // The lamp is off 0.25 s later, after LAMP_ON_S.
    expect(scheduler.lamp(10.25)).toBeNull()
  })

  it('does not accumulate beat drift', () => {
    // 4/4 explicitly
    const song = createSong({
      source: 'midi',
      bpm: 120,
      bpmTrusted: true,
      parts: [{ name: 'Melody', notes: [{ midi: 60, startBeat: 0, beats: 10000 }] }],
    })
    const clock = new SongClock()
    clock.reset(0, 0, 2) // 2 beats a second, so 10,000 beats take 5,000 s
    const clicks: { time: number; accent: boolean }[] = []
    const scheduler = new MetronomeScheduler((time, accent) => clicks.push({ time, accent }))
    scheduler.reset(0)

    // Ticks every 0.05 s keep each pulse on time, so no click is skipped.
    for (let i = 0; i <= 100000; i++) {
      scheduler.tick(i * 0.05, clock, song, 0, 0, 10000, true)
    }

    expect(clock.timeOf(9999)).toBeCloseTo(4999.5, 6)
    expect(clicks).toHaveLength(10000)
    for (let beat = 0; beat < 10000; beat++) {
      const click = clicks[beat]
      expect(click && Math.abs(click.time - beat / 2)).toBeLessThan(1e-6)
      expect(click?.accent).toBe(beat % 4 === 0)
    }
  })
})
