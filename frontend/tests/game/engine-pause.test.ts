import { describe, expect, it } from 'vitest'
import { GameEngine } from '../../src/game/engine'
import { FakeClock, makeDriver, twoFourSong } from './fakes'

const song = twoFourSong([
  { midi: 60, startBeat: 0, beats: 1 },
  { midi: 62, startBeat: 1, beats: 1 },
])

function setup() {
  const clock = new FakeClock()
  const driver = makeDriver(clock)
  const engine = new GameEngine({ clock, requestFrame: driver.requestFrame, cancelFrame: driver.cancelFrame })
  engine.setSong(song)
  engine.mount(document.createElement('div'), document.createElement('canvas'), document.createElement('canvas'), 1200)
  const run = (seconds: number) => {
    for (let i = 0; i < seconds * 50; i++) driver.step(20)
  }
  return { clock, engine, run }
}

const strike = (midi: number, time: number) =>
  ({ midi, time, confidence: 1, source: 'keyboard', provisional: false }) as const

describe('pause', () => {
  it('holds a timed run and carries on from the same place', () => {
    const { clock, engine, run } = setup()
    engine.startPlay()
    run(1) // the count-in is one second
    engine.handleEvent(strike(60, clock.now()))
    engine.pause()
    run(10)
    expect(engine.getStatus()).toMatchObject({ playRunning: true, paused: true })
    engine.resume()
    run(0.5) // the second note is half a second after the first
    engine.handleEvent(strike(62, clock.now()))
    run(1)
    expect(engine.getRunLog()?.entries.map((e) => e.verdict)).toEqual(['hit', 'hit'])
  })

  it('holds Listen', () => {
    const { engine, run } = setup()
    expect(engine.startDemo()).toBeNull()
    run(1)
    engine.pause()
    run(10)
    expect(engine.getStatus()).toMatchObject({ demoPlaying: true, paused: true })
    engine.resume()
    run(2)
    expect(engine.getStatus().demoPlaying).toBe(false)
  })

  it('repeats Listen while a loop is on', () => {
    const { clock, engine, run } = setup()
    engine.setLoop({ startBeat: 0, endBeat: 2 })
    engine.startDemo()
    run(5)
    expect(engine.getStatus().demoPlaying).toBe(true)
    expect(clock.played.length).toBeGreaterThanOrEqual(8)
  })
})
