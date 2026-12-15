/** The loop and speed last used with each song, kept in this browser. */
export interface PracticeSetup {
  first: number // measure index
  last: number
  loop: boolean
  ramp: boolean
  speed: number
}

const KEY = 'orpheus.practice.v1'

function readAll(): Record<string, Partial<PracticeSetup> | undefined> {
  try {
    return Object(JSON.parse(window.localStorage.getItem(KEY) ?? '{}'))
  } catch {
    return {}
  }
}

/** The saved setup, or the default for anything missing or no longer fitting the song's bars. */
export function readSetup(id: string, bars: number): PracticeSetup {
  const saved = readAll()[id] ?? {}
  const { first, last, speed } = saved
  const fits =
    Number.isInteger(first) && Number.isInteger(last) && 0 <= first! && first! <= last! && last! < bars
  return {
    first: fits ? first! : 0,
    last: fits ? last! : Math.min(3, bars - 1),
    loop: fits && saved.loop === true,
    ramp: saved.ramp === true,
    speed: Number.isFinite(speed) ? speed! : 100,
  }
}

/** Passing no setup forgets the song's saved one. */
export function saveSetup(id: string, setup?: PracticeSetup): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ ...readAll(), [id]: setup }))
  } catch {
    // The setup still applies for this visit.
  }
}
