import { describe, it, expect, vi } from 'vitest'
import { SongClock } from '../../src/game/clock'
import { NoteScheduler, type PlayableNote } from '../../src/game/scheduler'

type Play = [midi: number, time: number, duration: number]

function setup(notes: PlayableNote[], fromBeat = 0) {
  const plays: Play[] = []
  const scheduler = new NoteScheduler((midi, time, duration) => {
    plays.push([midi, time, duration])
  })
  const clock = new SongClock()
  clock.reset(0, 0, 2) // 2 beats a second
  scheduler.reset(notes, fromBeat)
  return { plays, scheduler, clock }
}

describe('NoteScheduler', () => {
  it('schedules each note once within its range', () => {
    const { plays, scheduler, clock } = setup([
      { m: 60, s: 0, d: 1 },
      { m: 62, s: 0.4, d: 0.5 },
      { m: 66, s: 0.6, d: 0.1 }, // shorter than the minimum, well before endBeat
      { m: 64, s: 1.5, d: 2 }, // runs past endBeat 2
      { m: 65, s: 2, d: 1 }, // starts at endBeat
      { m: 67, s: 3, d: 1 },
    ])
    scheduler.tick(0, clock, 2)
    scheduler.tick(0.1, clock, 2)
    scheduler.tick(0.9, clock, 2) // the note at beat 1.5 is now late
    scheduler.tick(1.5, clock, 2)
    scheduler.tick(3, clock, 2)

    expect(plays.map((p) => p[0])).toEqual([60, 62, 66, 64])
    expect(plays[0]).toEqual([60, 0, 0.5])
    expect(plays[1]?.[2]).toBeCloseTo(0.25)
    // a note shorter than 0.12 s is lengthened to 0.12 s
    expect(plays[2]?.[2]).toBeCloseTo(0.12)
    // the late note starts at now and its length stops at endBeat (time 1)
    expect(plays[3]?.[1]).toBeCloseTo(0.9)
    expect(plays[3]![1] + plays[3]![2]).toBeCloseTo(clock.timeOf(2))
  })

  it('keeps going without rescanning', () => {
    const reads = { count: 0 }
    const COUNT = 5000
    const notes: PlayableNote[] = []
    for (let i = 0; i < COUNT; i++) {
      const midi = i === 10 ? 61 : 60
      notes.push({
        get m() {
          reads.count++
          return midi
        },
        get s() {
          reads.count++
          return i * 0.01
        },
        get d() {
          reads.count++
          return 0.01
        },
      })
    }
    const played: number[] = []
    const scheduler = new NoteScheduler((midi) => {
      if (midi === 61) throw new Error('synth refused')
      played.push(midi)
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const clock = new SongClock()
    clock.reset(0, 0, 2)

    reads.count = 0
    scheduler.reset(notes, 0)
    const resetReads = reads.count
    expect(resetReads).toBeLessThan(50)

    // Ticks that schedule nothing new read only the next note.
    scheduler.tick(0, clock, 1e9)
    reads.count = 0
    scheduler.tick(0, clock, 1e9)
    expect(reads.count).toBeLessThanOrEqual(3)

    let ticks = 1
    for (let now = 0.05; now < 26; now += 0.05) {
      scheduler.tick(now, clock, 1e9)
      ticks++
    }
    // every note is read a bounded number of times, plus one blocked read per tick
    expect(reads.count).toBeLessThanOrEqual(3 * COUNT + ticks * 3)
    expect(played).toHaveLength(COUNT - 1)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})
