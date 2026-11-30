import type { ExpectedHit } from './expected-core'

export type ExpectedWorkletInput =
  { type: 'expected'; midis: number[] } | { type: 'gate'; rms: number }
export type ExpectedWorkletOutput = { type: 'hit' } & ExpectedHit
