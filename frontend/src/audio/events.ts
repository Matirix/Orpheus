export type NoteSource = 'mic' | 'expected' | 'keyboard'

export interface NoteOnEvent {
  readonly midi: number // integer, 21..108
  readonly time: number // audio time when played, in seconds
  readonly confidence: number // 0..1
  readonly source: NoteSource
  readonly provisional: boolean // true exactly when source === 'expected'
}

export interface DetectionProgress {
  /** Every non-provisional mic onset at or before this audio time has been sent. Never decreases within one start(). */
  readonly finalizedUntil: number
  /** Audio that could not be analysed. Each gap is sent once. */
  readonly gap: { readonly from: number; readonly to: number } | null
}
