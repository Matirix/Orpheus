import { describe, it, expect } from 'vitest'
import { TimedJudge } from '../../src/game/timed-judge'
import type { NoteOnEvent } from '../../src/audio/events'

function event(midi: number, time: number, extra: Partial<NoteOnEvent> = {}): NoteOnEvent {
  return { midi, time, confidence: 0.9, source: 'mic', provisional: false, ...extra }
}

describe('TimedJudge', () => {
  it('uses seconds at every tempo', () => {
    // The same boundaries must hold at 40, 120 and 200 BPM: the judge only sees seconds.
    for (const bpm of [40, 120, 200]) {
      const spb = 60 / bpm
      const expected = 10 + 4 * spb
      const judge = new TimedJudge([{ id: 'a', midi: 60, startBeat: 4, expectedTime: expected }], 0)
      const verdict = judge.onEvent(event(60, expected + 0.1), 4)[0]
      expect(verdict?.verdict, `bpm ${bpm} at +100 ms`).toBe('hit')
      expect(verdict?.offsetMs).toBe(100)

      const late = new TimedJudge([{ id: 'a', midi: 60, startBeat: 4, expectedTime: expected }], 0)
      expect(late.onEvent(event(60, expected + 0.11), 4)[0]?.verdict, `bpm ${bpm}`).toBe('late')
      const edge = new TimedJudge([{ id: 'a', midi: 60, startBeat: 4, expectedTime: expected }], 0)
      expect(edge.onEvent(event(60, expected + 0.29), 4)[0]?.verdict).toBe('late')

      const early = new TimedJudge([{ id: 'a', midi: 60, startBeat: 4, expectedTime: expected }], 0)
      expect(early.onEvent(event(60, expected - 0.11), 4)[0]?.verdict).toBe('early')

      const far = new TimedJudge([{ id: 'a', midi: 60, startBeat: 4, expectedTime: expected }], 0)
      expect(far.onEvent(event(60, expected + 0.31), 4)[0]?.verdict).toBe('extra')
    }
  })

  it('matches each event once to the nearest note', () => {
    const judge = new TimedJudge(
      [
        { id: 'n1', midi: 60, startBeat: 0, expectedTime: 1 },
        { id: 'n2', midi: 60, startBeat: 1, expectedTime: 1.2 },
      ],
      0
    )
    // 1.12 is nearer to 1.2 than to 1.0
    expect(judge.onEvent(event(60, 1.12), 0)[0]?.noteId).toBe('n2')
    // the next strike can only use the remaining note
    expect(judge.onEvent(event(60, 1.05), 0)[0]?.noteId).toBe('n1')
    // both are now taken, so a third strike is extra
    const third = judge.onEvent(event(60, 1.1), 0)
    expect(third).toEqual([
      { verdict: 'extra', midi: 60, beat: 0, noteId: null, offsetMs: null, lap: 0 },
    ])
  })

  it('retimes only pending notes', () => {
    const judge = new TimedJudge(
      [
        { id: 'a', midi: 60, startBeat: 0, expectedTime: 1 },
        { id: 'b', midi: 62, startBeat: 2, expectedTime: 2 },
      ],
      0
    )
    judge.onEvent(event(60, 1), 0)
    judge.retime((beat) => beat * 2) // half speed
    expect(judge.stateOf('a')).toBe(1)
    // b is now expected at 4 s, so a strike at 2 s is no longer its strike
    expect(judge.onEvent(event(62, 2), 2)[0]?.verdict).toBe('extra')
    expect(judge.onEvent(event(62, 4), 2)[0]?.noteId).toBe('b')
  })

  it('misses a note only after its window is final, unless a gap covers it', () => {
    const judge = new TimedJudge([{ id: 'a', midi: 60, startBeat: 0, expectedTime: 1 }], 0)
    expect(judge.advance(1.3)).toEqual([])
    judge.addGap(0.9, 1.1)
    const out = judge.advance(1.35)
    expect(out.map((e) => e.verdict)).toEqual(['unknown'])
    expect(judge.done).toBe(true)
  })

  it('ignores provisional events and empty gaps', () => {
    const judge = new TimedJudge([{ id: 'a', midi: 60, startBeat: 0, expectedTime: 1 }], 0)
    expect(judge.onEvent(event(60, 1, { provisional: true, source: 'expected' }), 0)).toEqual([])
    judge.addGap(2, 2)
    judge.addGap(Number.NaN, 3)
    expect(judge.advance(1.35)[0]?.verdict).toBe('missed')
  })

  it('reports the pitches expected around now, sorted and unique', () => {
    const judge = new TimedJudge(
      [
        { id: 'a', midi: 64, startBeat: 0, expectedTime: 1 },
        { id: 'b', midi: 60, startBeat: 0, expectedTime: 1.1 },
        { id: 'c', midi: 67, startBeat: 0, expectedTime: 5 },
      ],
      0
    )
    expect(judge.expectedMidis(0.9)).toEqual([60, 64])
    expect(judge.expectedMidis(4.7)).toEqual([67])
    expect(judge.expectedMidis(4)).toEqual([])
  })

  it('is done at once with no notes', () => {
    expect(new TimedJudge([], 0).done).toBe(true)
  })
})

describe('TimedJudge window edges', () => {
  it('judges exactly at the window and verdict edges at every tempo', () => {
    const table: [number, string][] = [
      [-0.301, 'extra'],
      [-0.3, 'early'],
      [-0.1, 'hit'],
      [-0.1000000001, 'hit'], // one ten-millionth past the edge: inside the float tolerance
      [0.1, 'hit'],
      [0.3, 'late'],
      [0.301, 'extra'],
    ]
    for (const bpm of [40, 120, 200]) {
      const expected = 10 + (4 * 60) / bpm
      for (const [offset, verdict] of table) {
        const judge = new TimedJudge([{ id: 'a', midi: 60, startBeat: 4, expectedTime: expected }], 0)
        const got = judge.onEvent(event(60, expected + offset), 4)[0]?.verdict
        expect(got, `bpm ${bpm}, offset ${offset}`).toBe(verdict)
      }
    }
  })
})

describe('TimedJudge copies of one key', () => {
  it('judges both hands playing the same key with one strike', () => {
    const judge = new TimedJudge(
      [
        { id: 'right', midi: 60, startBeat: 0, expectedTime: 1 },
        { id: 'left', midi: 60, startBeat: 0, expectedTime: 1 },
      ],
      0
    )
    const entries = judge.onEvent({ midi: 60, time: 1.02, confidence: 0.9, source: 'mic', provisional: false }, 0)
    expect(entries.map((e) => [e.noteId, e.verdict, e.offsetMs]).sort()).toEqual([
      ['left', 'hit', 20],
      ['right', 'hit', 20],
    ])
    expect(judge.advance(5)).toEqual([])
    expect(judge.done).toBe(true)
  })

  it('does not merge copies that start apart', () => {
    const judge = new TimedJudge(
      [
        { id: 'a', midi: 60, startBeat: 0, expectedTime: 1 },
        { id: 'b', midi: 60, startBeat: 2, expectedTime: 2 },
      ],
      0
    )
    expect(judge.onEvent({ midi: 60, time: 1, confidence: 0.9, source: 'mic', provisional: false }, 0)).toHaveLength(1)
    expect(judge.done).toBe(false)
  })
})

describe('TimedJudge copy window', () => {
  it('merges copies only within 0.1 s', () => {
    // copies 0.08 s apart are one target: one strike judges both, with the same verdict and offset
    const near = new TimedJudge(
      [
        { id: 'a', midi: 60, startBeat: 0, expectedTime: 1 },
        { id: 'b', midi: 60, startBeat: 0, expectedTime: 1.08 },
      ],
      0
    )
    const hits = near.onEvent(event(60, 1.04), 0)
    expect(hits.map((e) => [e.noteId, e.verdict, e.offsetMs])).toEqual([
      ['a', 'hit', 40],
      ['b', 'hit', 40],
    ])
    // copies 0.12 s apart are two targets: one strike judges only the nearer one
    const far = new TimedJudge(
      [
        { id: 'c', midi: 60, startBeat: 0, expectedTime: 1 },
        { id: 'd', midi: 60, startBeat: 0, expectedTime: 1.12 },
      ],
      0
    )
    expect(far.onEvent(event(60, 1.0), 0)).toHaveLength(1)
    expect(far.done).toBe(false)
  })
})

describe('TimedJudge per-frame work', () => {
  it('reads a bounded number of notes per frame, not the whole song', () => {
    // 5,000 notes, one every half second. Warm up once, so settling the notes already past is not counted.
    const notes = Array.from({ length: 5000 }, (_, i) => ({
      id: `n${i}`,
      midi: 21 + (i % 88),
      startBeat: i,
      expectedTime: i * 0.5,
    }))
    const judge = new TimedJudge(notes, 0)
    judge.advance(2000)

    // Count every read of the judge's own note records.
    let reads = 0
    const kept = (judge as unknown as { notes: Record<string, unknown>[] }).notes
    for (const n of kept) {
      for (const key of ['id', 'midi', 'startBeat', 'expectedTime', 'state']) {
        let value = n[key]
        Object.defineProperty(n, key, {
          get() {
            reads++
            return value
          },
          set(next: unknown) {
            value = next
          },
          enumerable: true,
          configurable: true,
        })
      }
    }

    // 600 frames, each moving the clock a millisecond, with the mic off.
    let t = 2000
    for (let frame = 0; frame < 600; frame++) {
      t += 0.001
      judge.advance(t)
      judge.expectedMidis(t)
    }
    expect(reads / 600).toBeLessThan(200)
  })
})
