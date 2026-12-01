import { describe, expect, it } from 'vitest'
import {
  IDLE_SETUP,
  setupReducer,
  type SetupAction,
  type SetupState,
} from '../../src/audio/mic-setup-state'

function run(actions: SetupAction[], from: SetupState = IDLE_SETUP): SetupState {
  return actions.reduce(setupReducer, from)
}

/** Shows where setup is, in one short string: step, phase, and each finished step's outcome. */
function where(state: SetupState): string {
  const outcomes = Object.entries(state.outcomes)
    .map(([step, outcome]) => `${step}=${outcome}`)
    .join(',')
  const place =
    state.step === 'starting'
      ? `starting:${state.target}`
      : 'phase' in state
        ? `${state.step}:${state.phase}`
        : state.step
  return `${place} [${outcomes}]`
}

const START: SetupAction = { type: 'startStep' }
const MIC_ON: SetupAction = { type: 'micOn' }
const END: SetupAction = { type: 'stepEnded' }
const NEXT: SetupAction = { type: 'next' }

describe('microphone setup steps', () => {
  it('moves through every setup result', () => {
    // Each row: the actions, and the state they must reach.
    const rows: Array<{ name: string; actions: SetupAction[]; at: string }> = [
      {
        name: 'a run through Quiet and Soft, whatever their results',
        actions: [{ type: 'open' }, START, MIC_ON, END, NEXT, START, MIC_ON, END, NEXT],
        at: 'loud:ready [quiet=done,soft=done]',
      },
      {
        name: 'Quiet and Soft cannot be skipped',
        actions: [{ type: 'open' }, { type: 'skip' }],
        at: 'quiet:ready []',
      },
      {
        name: 'skipping a step moves on without its result',
        actions: [
          { type: 'open' },
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          END,
          NEXT,
          { type: 'skip' },
        ],
        at: 'bass:ready [quiet=done,soft=done,loud=skipped]',
      },
      {
        name: 'Skip works while the step is listening',
        actions: [
          { type: 'open' },
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          { type: 'skip' },
        ],
        at: 'bass:ready [quiet=done,soft=done,loud=skipped]',
      },
      {
        name: 'Skip is not offered after a step has ended',
        actions: [
          { type: 'open' },
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          END,
          { type: 'skip' },
        ],
        at: 'loud:ended [quiet=done,soft=done]',
      },
      {
        name: 'Repeat restarts the step without changing earlier results',
        actions: [
          { type: 'open' },
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          END,
          { type: 'repeat' },
        ],
        at: 'soft:ready [quiet=done]',
      },
      {
        name: 'Repeat while listening restarts it too',
        actions: [{ type: 'open' }, START, MIC_ON, { type: 'repeat' }],
        at: 'quiet:ready []',
      },
      {
        name: 'a mic that fails to start leads to an error, then Try again starts over',
        actions: [
          { type: 'open' },
          START,
          { type: 'fail', message: 'Microphone unavailable: denied' },
          { type: 'open' },
        ],
        at: 'quiet:ready []',
      },
      {
        name: 'after Timing comes review, with every result kept',
        actions: [
          { type: 'open' },
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          END,
          NEXT,
          START,
          MIC_ON,
          END,
          NEXT,
          { type: 'skip' },
          { type: 'skip' },
          { type: 'skip' },
        ],
        at: 'review [quiet=done,soft=done,loud=done,bass=skipped,chord=skipped,timing=skipped]',
      },
      {
        name: 'close returns to idle with no results',
        actions: [{ type: 'open' }, { type: 'skip' }, { type: 'close' }],
        at: 'idle []',
      },
      {
        name: 'Start does nothing while a step is still listening',
        actions: [{ type: 'open' }, START, MIC_ON, START],
        at: 'quiet:listening []',
      },
    ]

    for (const row of rows) {
      expect(where(run(row.actions)), row.name).toBe(row.at)
    }
  })

  it('reports the step in error and keeps finished results', () => {
    const state = run([
      { type: 'open' },
      START,
      MIC_ON,
      END,
      NEXT,
      START,
      MIC_ON,
      { type: 'fail', message: 'No sound is arriving from the microphone.' },
    ])
    expect(state).toEqual({
      step: 'error',
      message: 'No sound is arriving from the microphone.',
      outcomes: { quiet: 'done' },
    })
  })

  it('ignores actions that do not fit the current state', () => {
    const idle = IDLE_SETUP
    expect(run([START, MIC_ON, END, NEXT, { type: 'skip' }], idle)).toBe(idle)
    expect(run([{ type: 'fail', message: 'x' }], idle)).toBe(idle)
    const ready = run([{ type: 'open' }])
    expect(run([END, NEXT, MIC_ON], ready)).toBe(ready)
  })
})
