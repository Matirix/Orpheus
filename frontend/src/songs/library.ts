/**
 * The song library: where the player's songs come from, and the one naming
 * rule they all share.
 *
 * Songs live under work/ on the server, so the menu is the same on every
 * start and depends on nothing kept in the browser. Built-in songs come first
 * and are never sent to the server.
 */

import { fetchSong, listSongs, saveScore, saveSong, type SongRow } from '../api/songs'
import { normalizeSong } from './model'
import { parseMidi } from './midi'
import { decodeMusicXML, parseMusicXML } from './musicxml'
import { BUILTIN_SONGS } from './builtin'
import type { Song } from './types'

const LEGACY_KEY = 'pl_songs'
const BUILTIN = 'builtin:'
const GONE = 'That song is no longer in the library.'
const UNOPENED = 'That song could not be opened.'

/** How many server songs stay parsed in memory; the rest are fetched again on demand. */
export const MAX_CACHED_SONGS = 10

export interface LibraryEntry {
  readonly id: string // "builtin:{title}" or the server folder id
  readonly name: string // unique display name
  readonly kind: SongRow['kind'] | 'builtin'
  readonly draft: boolean
}

/**
 * A YouTube title is both the library key and the heading, so it gets a hard
 * cap — cut on a word boundary, and never left hanging inside a bracket, or
 * the masthead ends in a lone letter.
 *
 * Applied to every title the server hands back, so a transcribed song and an
 * uploaded one are addressed by the same name whether this runs at conversion
 * time or on the next launch.
 */
export function songName(title: string): string {
  const clean = title.trim()
  if (!clean) return 'YouTube song'
  if (clean.length <= 60) return clean

  let name = ''
  for (const word of clean.split(/\s+/)) {
    const next = name ? `${name} ${word}` : word
    if (next.length > 60) break
    name = next
  }

  const opens = (s: string) => (s.match(/[[({]/g) ?? []).length
  const closes = (s: string) => (s.match(/[\])}]/g) ?? []).length
  while (name && opens(name) > closes(name)) {
    const trimmed = name.replace(/\s*\S+$/, '')
    if (!trimmed) return 'YouTube song'
    name = trimmed
  }

  return name || 'YouTube song'
}

function builtinEntries(): LibraryEntry[] {
  return Object.keys(BUILTIN_SONGS).map(
    (title): LibraryEntry => ({ id: `${BUILTIN}${title}`, name: title, kind: 'builtin', draft: false })
  )
}

function builtinSong(id: string): Song | undefined {
  const title = id.startsWith(BUILTIN) ? id.slice(BUILTIN.length) : ''
  return Object.hasOwn(BUILTIN_SONGS, title) ? BUILTIN_SONGS[title] : undefined
}

/**
 * Two folders can end up with the same display name — a title that
 * truncates to one already in the menu, say — so the duplicate is numbered
 * instead of dropped: everything the server holds stays reachable. Built-in
 * names count too.
 */
function uniqueName(name: string, index: Map<string, LibraryEntry>): string {
  const taken = new Set([...index.values()].map((entry) => entry.name))
  if (!taken.has(name)) return name
  for (let n = 2; ; n += 1) {
    const candidate = `${name} (${n})`
    if (!taken.has(candidate)) return candidate
  }
}

/** The whole menu for one server listing: built-ins first, then the rows in server order. */
function buildIndex(rows: SongRow[]): Map<string, LibraryEntry> {
  const index = new Map<string, LibraryEntry>()
  for (const entry of builtinEntries()) index.set(entry.id, entry)
  for (const row of rows) {
    const name = uniqueName(songName(row.title), index)
    index.set(row.id, { id: row.id, name, kind: row.kind, draft: row.draft })
  }
  return index
}

export class SongLibrary {
  private index = buildIndex([])
  /** Counts list and save calls; only the newest list may replace the index. */
  private latest = 0
  /** Loads in flight or finished, least recently used first. */
  private cache = new Map<string, Promise<Song>>()

  builtins(): LibraryEntry[] {
    return builtinEntries()
  }

  async list(): Promise<LibraryEntry[]> {
    const mine = ++this.latest
    const rows = await listSongs()
    // An older listing that finishes late was read before the newer one, so it is dropped.
    if (mine === this.latest) this.index = buildIndex(rows)
    return [...this.index.values()]
  }

  /**
   * Loads one song by its id. Simultaneous calls share one request, and a
   * failed request is not kept, so the next call tries again.
   */
  load(id: string): Promise<Song> {
    const builtin = builtinSong(id)
    if (builtin) return Promise.resolve(builtin)

    const hit = this.cache.get(id)
    if (hit) {
      // Re-inserting moves the song to the back, so the front stays least recently used.
      this.cache.delete(id)
      this.cache.set(id, hit)
      return hit
    }

    const pending = this.open(id)
    this.cache.set(id, pending)
    void pending.catch(() => {
      if (this.cache.get(id) === pending) this.cache.delete(id)
    })
    if (this.cache.size > MAX_CACHED_SONGS) {
      const [oldest] = this.cache.keys()
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    return pending
  }

  /** Forgets a song so the next load fetches it again, even if a load is still in flight. */
  invalidate(id: string): void {
    this.cache.delete(id)
  }

  /** Stores the song under a free name and hands back the entry it made. */
  async saveSong(name: string, song: Song): Promise<LibraryEntry> {
    const unique = uniqueName(name, this.index)
    const id = await saveSong(unique, song)
    return this.added({ id, name: unique, kind: 'song', draft: false })
  }

  /** Stores an uploaded MusicXML file under a free name, like saveSong(). */
  async saveScore(name: string, xml: Blob): Promise<LibraryEntry> {
    const unique = uniqueName(name, this.index)
    const id = await saveScore(unique, xml)
    return this.added({ id, name: unique, kind: 'musicxml', draft: false })
  }

  /**
   * Move songs that only exist in this browser onto the server.
   *
   * The key is updated only after every convertible song is stored on the
   * server. Songs that cannot be converted stay in the key. If a save fails,
   * the key is unchanged, so the next start finishes the job.
   */
  async migrate(): Promise<void> {
    let raw: string | null = null
    try {
      raw = localStorage.getItem(LEGACY_KEY)
    } catch {
      return
    }
    if (raw === null) return

    let legacy: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') legacy = parsed as Record<string, unknown>
    } catch {
      try {
        localStorage.removeItem(LEGACY_KEY)
      } catch {
        /* unreadable and unrecoverable: stop asking on every launch */
      }
      return
    }

    const rejected: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(legacy)) {
      const song = normalizeSong(value)
      if (song) await this.saveSong(name, song)
      else rejected[name] = value
    }
    try {
      // A song that cannot be converted may exist only here, so it is kept.
      if (Object.keys(rejected).length > 0) {
        localStorage.setItem(LEGACY_KEY, JSON.stringify(rejected))
      } else {
        localStorage.removeItem(LEGACY_KEY)
      }
    } catch {
      /* the old copy is still there, so nothing is lost */
    }
  }

  private added(entry: LibraryEntry): LibraryEntry {
    // A listing still in flight was read before this song existed, so it must not replace the index.
    this.latest += 1
    this.index.set(entry.id, entry)
    return entry
  }

  private async open(id: string): Promise<Song> {
    let entry = this.index.get(id)
    if (!entry) {
      // A folder can appear after the last listing — a conversion finishing,
      // say — so look once more before deciding it is not there.
      entry = (await this.list()).find((row) => row.id === id)
      if (!entry) throw new Error(GONE)
    }
    const res = await fetchSong(entry.id)
    if (entry.kind === 'musicxml') {
      // The MusicXML messages say what is wrong with the file, so they reach the user as they are.
      const song = parseMusicXML(decodeMusicXML(await res.arrayBuffer()))
      return { ...song, draft: entry.draft, source: entry.draft ? 'transcription' : song.source }
    }
    // Uploaded MIDI is stored as a song, so every raw MIDI row is a transcription.
    if (entry.kind === 'midi') {
      try {
        return await parseMidi(await res.arrayBuffer(), 'transcription')
      } catch (err) {
        // The startup loop loads every song, so one bad file must not hide the rest.
        console.warn(`Could not open "${entry.name}"`, err)
        throw new Error(UNOPENED, { cause: err })
      }
    }
    let raw: unknown
    try {
      raw = await res.json()
    } catch (err) {
      // The parse error is kept as the cause, so a bad file can be told apart from a missing one.
      throw new Error(UNOPENED, { cause: err })
    }
    const song = normalizeSong(raw)
    if (!song) throw new Error(UNOPENED)
    return song
  }
}

export const library = new SongLibrary()
