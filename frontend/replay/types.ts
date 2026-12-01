export interface LabelledNote {
  midi: number
  time: number // seconds from the start
}

export interface ReplayScenario {
  name: string
  inputRate: 44100 | 48000
  samples: Float32Array
  notes: LabelledNote[] // sorted
  minRecall: number // 0..1
  maxFalse: number
  maxMedianErrorMs: number
}

export interface ReplayMetrics {
  expected: number
  matched: number
  missed: number
  falseNotes: number
  recall: number
  medianErrorMs: number | null
  p95ErrorMs: number | null
}
