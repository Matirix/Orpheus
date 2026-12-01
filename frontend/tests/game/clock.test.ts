import { describe, it, expect } from 'vitest'
import { SongClock } from '../../src/game/clock'

describe('SongClock', () => {
  it('maps audio time across speed changes', () => {
    const clock = new SongClock()
    clock.reset(0, 0, 2) // 2 beats a second
    expect(clock.beatAt(1)).toBe(2)
    expect(clock.timeOf(3)).toBe(1.5)

    clock.setRate(1, 1) // halve the speed at beat 2
    expect(clock.beatAt(1)).toBe(2)
    expect(clock.beatAt(2)).toBe(3)
    expect(clock.timeOf(3)).toBe(2)
    expect(clock.timeOf(4)).toBe(3)
    // before the first segment, its line continues backwards
    expect(clock.beatAt(-1)).toBe(-2)
    expect(clock.timeOf(-2)).toBe(-1)
  })

  it('replaces a segment set again at the same time', () => {
    const clock = new SongClock()
    clock.reset(0, 0, 1)
    clock.setRate(1, 2)
    clock.setRate(1, 4)
    expect(clock.beatAt(2)).toBe(1 + 4)
  })

  it('rejects times that go backwards and bad rates', () => {
    const clock = new SongClock()
    clock.reset(5, 0, 1)
    expect(() => clock.setRate(4, 1)).toThrow(RangeError)
    expect(() => clock.reset(0, 0, 0)).toThrow(RangeError)
    expect(() => clock.setRate(6, -1)).toThrow(RangeError)
    expect(() => clock.reset(Number.NaN, 0, 1)).toThrow(RangeError)
  })
})
