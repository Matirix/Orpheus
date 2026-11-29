import type { NoteDetector } from '../../audio/detector'
import type { GameEngine } from '../../game/engine'
import type { AudioClock } from '../../playback/clock'
import type { Song } from '../../songs/types'

export interface PanelProps {
  engine: GameEngine
  clock: AudioClock
  getDetector: () => Promise<NoteDetector> // always the same live instance
  song: Song | null
  songId: string | null // server folder id; null for built-in songs
  running: boolean
  /** Reload songId after its score changes. S2: async no-op. S5: real. */
  reloadSong: () => Promise<void>
  /** Loop this range and start Play. Call directly from a tap. S2: no-op. S5: real. */
  practiseRange: (startBeat: number, endBeat: number) => void
}
