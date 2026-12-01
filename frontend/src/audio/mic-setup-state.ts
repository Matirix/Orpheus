/** Microphone setup steps. Pure: the panel supplies every audio fact and timer. */

export type StepName = 'quiet' | 'soft' | 'loud' | 'bass' | 'chord' | 'timing'
export type SetupStep =
  | 'idle'
  | 'starting'
  | 'quiet'
  | 'soft'
  | 'loud'
  | 'bass'
  | 'chord'
  | 'timing'
  | 'review'
  | 'error'

/** A finished step. A failed check still counts as done: its result is shown. */
export type StepOutcome = 'done' | 'skipped'
export type Outcomes = Readonly<Partial<Record<StepName, StepOutcome>>>
export type StepPhase = 'ready' | 'listening' | 'ended'

export type SetupState =
  | { readonly step: 'idle'; readonly outcomes: Outcomes }
  | { readonly step: 'starting'; readonly target: StepName; readonly outcomes: Outcomes }
  | { readonly step: StepName; readonly phase: StepPhase; readonly outcomes: Outcomes }
  | { readonly step: 'review'; readonly outcomes: Outcomes }
  | { readonly step: 'error'; readonly message: string; readonly outcomes: Outcomes }

export type SetupAction =
  | { readonly type: 'open' }
  | { readonly type: 'startStep' }
  | { readonly type: 'micOn' }
  | { readonly type: 'stepEnded' }
  | { readonly type: 'repeat' }
  | { readonly type: 'next' }
  | { readonly type: 'skip' }
  | { readonly type: 'fail'; readonly message: string }
  | { readonly type: 'close' }

export const STEP_ORDER: readonly StepName[] = ['quiet', 'soft', 'loud', 'bass', 'chord', 'timing']

/** Quiet and Soft are needed for the gate, so they cannot be skipped. */
const SKIPPABLE: ReadonlySet<StepName> = new Set(['loud', 'bass', 'chord', 'timing'])

export const IDLE_SETUP: SetupState = { step: 'idle', outcomes: {} }

type StepState = Extract<SetupState, { phase: StepPhase }>

function isStep(state: SetupState): state is StepState {
  return 'phase' in state
}

function nextAfter(step: StepName): 'review' | StepName {
  const index = STEP_ORDER.indexOf(step)
  return STEP_ORDER[index + 1] ?? 'review'
}

function advance(state: StepState, outcome: StepOutcome): SetupState {
  const outcomes = { ...state.outcomes, [state.step]: outcome }
  const next = nextAfter(state.step)
  if (next === 'review') return { step: 'review', outcomes }
  return { step: next, phase: 'ready', outcomes }
}

function withoutResult(outcomes: Outcomes, step: StepName): Outcomes {
  const copy = { ...outcomes }
  delete copy[step]
  return copy
}

export function setupReducer(state: SetupState, action: SetupAction): SetupState {
  switch (action.type) {
    case 'open':
      // Starts again from Quiet, with no results. Only when setup is not running.
      if (state.step === 'idle' || state.step === 'review' || state.step === 'error') {
        return { step: 'quiet', phase: 'ready', outcomes: {} }
      }
      return state
    case 'startStep':
      if (isStep(state) && state.phase === 'ready') {
        return { step: 'starting', target: state.step, outcomes: state.outcomes }
      }
      return state
    case 'micOn':
      if (state.step === 'starting') {
        return { step: state.target, phase: 'listening', outcomes: state.outcomes }
      }
      return state
    case 'stepEnded':
      if (isStep(state) && state.phase === 'listening') {
        return { step: state.step, phase: 'ended', outcomes: state.outcomes }
      }
      return state
    case 'repeat':
      // Restarts the same step. Its old result is removed.
      if (isStep(state) && state.phase !== 'ready') {
        return {
          step: state.step,
          phase: 'ready',
          outcomes: withoutResult(state.outcomes, state.step),
        }
      }
      return state
    case 'next':
      if (isStep(state) && state.phase === 'ended') return advance(state, 'done')
      return state
    case 'skip':
      if (isStep(state) && SKIPPABLE.has(state.step) && state.phase !== 'ended') {
        return advance(state, 'skipped')
      }
      return state
    case 'fail':
      if (state.step === 'idle') return state
      return { step: 'error', message: action.message, outcomes: state.outcomes }
    case 'close':
      return IDLE_SETUP
  }
}
