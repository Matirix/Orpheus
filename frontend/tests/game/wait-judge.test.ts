import { describe, it, expect } from 'vitest'
import { WaitJudge } from '../../src/game/wait-judge'
import type { NoteOnEvent } from '../../src/audio/events'

function event(midi: number, time = 0): NoteOnEvent {
  return { midi, time, confidence: 0.9, source: 'mic', provisional: false }
}

describe('WaitJudge (simple)', () => {
  it('accepts the earliest group in any order and never misses a note', () => {
    const judge = new WaitJudge(
      [
        { id: 'a', midi: 60, startBeat: 0, expectedTime: 0 },
        { id: 'b', midi: 64, startBeat: 0, expectedTime: 0 },
        { id: 'c', midi: 67, startBeat: 1, expectedTime: 0 },
      ],
      0
    )
    expect(judge.expectedMidis(0)).toEqual([60, 64])
    expect(judge.onEvent(event(64), 0)[0]?.verdict).toBe('hit')
    expect(judge.onEvent(event(72), 0)[0]?.verdict).toBe('extra')
    expect(judge.onEvent(event(60), 0)[0]?.verdict).toBe('hit')
    expect(judge.expectedMidis(0)).toEqual([67])
    expect(judge.advance(100)).toEqual([])
    expect(judge.done).toBe(false)
    expect(judge.onEvent(event(67), 1)[0]?.noteId).toBe('c')
    expect(judge.done).toBe(true)
  })
})
