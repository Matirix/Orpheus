import { describe, it, expect } from 'vitest'
import { WaitJudge } from '../../src/game/wait-judge'
import type { NoteOnEvent } from '../../src/audio/events'
import type { Judge, JudgedNote } from '../../src/game/judge'

function strike(midi: number, time = 0): NoteOnEvent {
  return { midi, time, confidence: 0.9, source: 'mic', provisional: false }
}

function note(id: string, midi: number, startBeat: number): JudgedNote {
  return { id, midi, startBeat, expectedTime: 0 }
}

describe('WaitJudge', () => {
  it('advances immediately after each group', () => {
    const judge = new WaitJudge(
      [note('a', 60, 0), note('b', 62, 1), note('c', 64, 2), note('d', 65, 3)],
      0
    )
    expect(judge.targetBeat).toBe(0)
    expect(judge.onEvent(strike(60, 0), 0)[0]?.noteId).toBe('a')
    expect(judge.targetBeat).toBe(1)
    expect(judge.onEvent(strike(62, 0.1), 1)[0]?.noteId).toBe('b')
    expect(judge.onEvent(strike(64, 0.2), 2)[0]?.noteId).toBe('c')
    expect(judge.onEvent(strike(65, 0.3), 3)[0]?.noteId).toBe('d')
    expect(judge.done).toBe(true)
    expect(judge.targetBeat).toBeNull()
  })

  it('accepts a chord in any order', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 64, 0), note('c', 67, 0)], 0)
    expect(judge.onEvent(strike(67), 0)).toEqual([])
    expect(judge.onEvent(strike(60), 0)).toEqual([])
    const hits = judge.onEvent(strike(64), 0)
    expect(hits.map((e) => [e.verdict, e.noteId])).toEqual([
      ['hit', 'a'],
      ['hit', 'b'],
      ['hit', 'c'],
    ])
    // the chord completes only once
    expect(judge.onEvent(strike(64), 0)).toEqual([])
    expect(judge.done).toBe(true)
  })

  it('requires a new strike for a repeated note', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 60, 1)], 0)
    expect(judge.onEvent(strike(60, 0), 0)).toHaveLength(1)
    expect(judge.targetBeat).toBe(1)
    // a repeat within 0.15 s of the completing strike is a replay of the key (see REPLAY_GUARD_S)
    expect(judge.onEvent(strike(60, 0.15), 1)[0]?.noteId).toBe('b')
    expect(judge.done).toBe(true)
  })

  it('ignores a double detection', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 60, 1)], 0)
    judge.onEvent(strike(60, 0), 0)
    expect(judge.onEvent(strike(60, 0.06), 1)).toEqual([])
    expect(judge.targetBeat).toBe(1)
    // a strike after the guard finishes the repeated note
    expect(judge.onEvent(strike(60, 0.2), 1)[0]?.noteId).toBe('b')
  })

  it('resets notes outside the chord roll window', () => {
    // exactly 3 s apart: still one chord
    const exact = new WaitJudge([note('a', 60, 0), note('b', 64, 0)], 0)
    exact.onEvent(strike(60, 0), 0)
    expect(exact.onEvent(strike(64, 3), 0)).toHaveLength(2)

    // more than 3 s apart: the first note is pending again
    const late = new WaitJudge([note('a', 60, 0), note('b', 64, 0)], 0)
    late.onEvent(strike(60, 0), 0)
    expect(late.onEvent(strike(64, 3.01), 0)).toEqual([])
    expect(late.stateOf('a')).toBe(0)
    expect(late.expectedMidis()).toEqual([60])
    expect(late.onEvent(strike(60, 3.5), 0)).toHaveLength(2)
  })

  it('uses played time for late and out-of-order chord notes', () => {
    // the second note was played 1.5 s after the first, but arrives first
    const judge = new WaitJudge([note('a', 60, 0), note('b', 64, 0)], 0)
    expect(judge.onEvent(strike(64, 2), 0)).toEqual([])
    expect(judge.onEvent(strike(60, 0.5), 0)).toHaveLength(2)

    // played 3.5 s apart, even though both arrive together later
    const far = new WaitJudge([note('a', 60, 0), note('b', 64, 0)], 0)
    expect(far.onEvent(strike(64, 4), 0)).toEqual([])
    expect(far.onEvent(strike(60, 0.5), 0)).toEqual([])
    // the newest strike (64) stays played, the old one (60) is pending again
    expect(far.stateOf('a')).toBe(0)
    expect(far.stateOf('b')).toBe(1)
  })

  it('keeps chord progress after a wrong note', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 64, 0)], 0)
    judge.onEvent(strike(60, 0), 0)
    expect(judge.onEvent(strike(62, 0.1), 0)).toEqual([
      { verdict: 'extra', midi: 62, beat: 0, noteId: null, offsetMs: null, lap: 0 },
    ])
    expect(judge.stateOf('a')).toBe(1)
    expect(judge.onEvent(strike(64, 0.2), 0)).toHaveLength(2)
  })

  it('completes unison notes with one strike', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 60, 0)], 0)
    const hits = judge.onEvent(strike(60), 0)
    expect(hits.map((e) => e.noteId)).toEqual(['a', 'b'])
    expect(judge.done).toBe(true)
  })

  it('never misses a note while waiting', () => {
    const judge: Judge = new WaitJudge([note('a', 60, 0), note('b', 62, 1)], 0)
    judge.addGap(0, 100)
    expect(judge.advance(1000)).toEqual([])
    expect(judge.stateOf('b')).toBe(0)
    expect(judge.done).toBe(false)
  })

  it('treats a provisional strike as nothing', () => {
    const judge = new WaitJudge([note('a', 60, 0)], 0)
    expect(judge.onEvent({ ...strike(60), provisional: true, source: 'expected' }, 0)).toEqual([])
    expect(judge.done).toBe(false)
  })

  it('guards a repeated chord strike', () => {
    // 60 is played again with the chord; a double detection 60 ms later must not play the next 60
    const judge = new WaitJudge(
      [note('a', 60, 0), note('b', 64, 0), note('c', 60, 1)],
      0
    )
    judge.onEvent(strike(60, 0), 0)
    judge.onEvent(strike(60, 1), 0)
    judge.onEvent(strike(64, 1), 0)
    expect(judge.targetBeat).toBe(1)
    expect(judge.onEvent(strike(60, 1.06), 1)).toEqual([])
    expect(judge.done).toBe(false)
    expect(judge.targetBeat).toBe(1)
  })

  it('treats a repeated chord strike as played for harmonics', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 64, 0)], 0)
    judge.onEvent(strike(60, 0), 0)
    judge.onEvent(strike(60, 2), 0)
    const last = judge.onEvent({ ...strike(72, 2.02), confidence: 0.9 }, 0)
    expect(last.map((e) => e.verdict)).toEqual(['unsure'])
  })
})

describe('WaitJudge grouping and guards', () => {
  it('guards a double detection that arrives out of order', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 60, 1)], 0)
    judge.onEvent(strike(60, 1.0), 0)
    // 60 ms earlier than the accepted strike: still a double detection
    expect(judge.onEvent(strike(60, 0.94), 1)).toEqual([])
    expect(judge.targetBeat).toBe(1)
  })

  it('uses the newest strike of an accepted pitch', () => {
    const judge = new WaitJudge([note('a', 60, 0), note('b', 64, 0)], 0)
    judge.onEvent(strike(60, 0), 0)
    judge.onEvent(strike(60, 2), 0)
    // 60 was last played at 2 s, so it is within 3 s of 64 at 4 s
    expect(judge.onEvent(strike(64, 4), 0)).toHaveLength(2)
  })

  it('groups notes within the beat tolerance', () => {
    const near = new WaitJudge([note('a', 60, 0), note('b', 64, 0.0005)], 0)
    expect(near.onEvent(strike(60), 0)).toEqual([])
    expect(near.targetBeat).toBe(0)

    const apart = new WaitJudge([note('a', 60, 0), note('b', 64, 0.002)], 0)
    expect(apart.onEvent(strike(60), 0)).toHaveLength(1)
    expect(apart.targetBeat).toBe(0.002)
  })
})

describe('WaitJudge completion time', () => {
  it('ignores a replay of a chord key within 0.15 s of the newest strike of the chord', () => {
    // the chord 60 + 64 is completed by 60 at 1.0 s, but its newest strike is 64 at 1.1 s
    const judge = new WaitJudge([note('a', 60, 0), note('b', 64, 0), note('c', 65, 1)], 0)
    judge.onEvent(strike(64, 1.1), 0)
    judge.onEvent(strike(60, 1.0), 0)
    expect(judge.targetBeat).toBe(1)
    // 0.1 s after 64 is a replay, although it is 0.2 s after the completing strike of 60
    expect(judge.onEvent(strike(64, 1.2), 1)).toEqual([])
    expect(judge.targetBeat).toBe(1)
  })
})

describe('WaitJudge replayed keys', () => {
  // C4 completes the first group at t=1. The next group also needs C4.
  function judge() {
    return new WaitJudge([note('a', 60, 0), note('b', 60, 1)], 0)
  }

  it('ignores a replay of the completed key just before 0.15 s', () => {
    const j = judge()
    expect(j.onEvent(strike(60, 1), 0)[0]?.noteId).toBe('a')
    expect(j.onEvent(strike(60, 1.149), 1)).toEqual([])
    expect(j.targetBeat).toBe(1)
  })

  it('counts the same key once it is 0.15 s after completion', () => {
    const j = judge()
    j.onEvent(strike(60, 1), 0)
    expect(j.onEvent(strike(60, 1.15), 1)[0]?.noteId).toBe('b')
    expect(j.done).toBe(true)
  })
})
