// types.ts
export type Hand = 'left' | 'right'
export type SongSource = 'builtin' | 'midi' | 'musicxml' | 'transcription'

/** One note to play. Tied notation is one Note with several symbolIds. */
export interface Note {
  id: string // unique in the song and stable across loads
  midi: number
  startBeat: number // quarter notes from the start, in played order
  beats: number // > 0; includes ties
  hand: Hand | null
  symbolIds: string[] // MusicXML note ids; [] without notation
}
export interface Part { name: string; notes: Note[] }
export interface MeterChange { beat: number; numerator: number; denominator: number }
export interface TempoChange { beat: number; bpm: number } // quarter notes per minute
export interface Measure { number: string; startBeat: number; beats: number } // played order
export interface Song {
  version: 2
  source: SongSource
  draft: boolean // generated notation that nobody has checked
  bpm: number // quarter notes per minute
  bpmTrusted: boolean // false for a raw transcription's fake 120
  meters: MeterChange[] // not empty; first beat is 0
  tempos: TempoChange[] // not empty; first beat is 0
  measures: Measure[] // contiguous from beat 0; [] only when there are no notes
  parts: Part[]
  notation: { xml: string } | null // XML with a unique id on every note element
  warnings: string[] // text that can be shown to the user
}
