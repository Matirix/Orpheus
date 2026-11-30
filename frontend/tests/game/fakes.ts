import type { AudioClock } from '../../src/playback/clock'
import { createSong } from '../../src/songs/model'
import type { Song } from '../../src/songs/types'

/** One part named "Melody", from MIDI, in 2/4: a one-bar count-in is the two beats the timing tests assume. */
export function twoFourSong(
  notes: { midi: number; startBeat: number; beats: number }[],
  bpm = 120
): Song {
  return createSong({
    source: 'midi',
    bpm,
    bpmTrusted: true,
    meters: [{ beat: 0, numerator: 2, denominator: 4 }],
    parts: [{ name: 'Melody', notes }],
  })
}

export interface PlayedNote {
  freq: number
  duration: number
  time: number
}

/** A clock that only moves when a test moves it. */
export class FakeClock implements AudioClock {
  time = 0
  played: PlayedNote[] = []
  released = 0
  clicks: { time: number; accent: boolean }[] = []
  async prime() {}
  isReady() {
    return true
  }
  context(): AudioContext {
    throw new Error('the fake clock has no native context')
  }
  async resume() {}
  async start() {}
  now() {
    return this.time
  }
  triggerAttackRelease(note: number | number[], duration: number, time?: number) {
    this.played.push({ freq: note as number, duration, time: time ?? 0 })
  }
  releaseAll() {
    this.released++
  }
  click(time: number, accent: boolean) {
    this.clicks.push({ time, accent })
  }
}

/** A clock whose audio module failed to load: now() is not a usable value. */
export class DeadClock extends FakeClock {
  override isReady() {
    return false
  }
}

/** Drives the engine's rAF loop manually. step(ms) also moves the audio clock, when given one. */
export function makeDriver(clock?: FakeClock) {
  let pending: FrameRequestCallback | null = null
  let now = 0
  return {
    requestFrame(cb: FrameRequestCallback) {
      pending = cb
      return 1
    },
    cancelFrame() {
      pending = null
    },
    step(ms: number) {
      now += ms
      if (clock) clock.time += ms / 1000
      const cb = pending
      pending = null
      cb?.(now)
    },
    get hasPendingFrame() {
      return pending !== null
    },
  }
}
