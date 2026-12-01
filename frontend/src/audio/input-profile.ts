import { type DetectorSettings, type DetectorSpeed } from './detector'

export interface InputProfile {
  readonly settings: DetectorSettings
  readonly offsetMs: number | null
  readonly savedAt: string // ISO date
}

const KEY = 'orpheus.inputProfiles.v1'
const MAX_PROFILES = 10
const SPEEDS: readonly string[] = ['fast', 'balanced', 'accurate']

type Profiles = Map<string, InputProfile>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && value >= min && value <= max
}

function isOffset(value: unknown): value is number | null {
  return value === null || inRange(value, -100, 400)
}

/** Returns a copy with only the saved fields, or null if any field is unsafe to use. */
function cleanProfile(value: unknown): InputProfile | null {
  if (!isRecord(value) || !isRecord(value.settings)) return null
  const { frameThreshold, onsetThreshold, gate, speed } = value.settings
  if (
    !inRange(frameThreshold, 0.05, 0.95) ||
    !inRange(onsetThreshold, 0.05, 0.95) ||
    !inRange(gate, 0, 0.1) ||
    typeof speed !== 'string' ||
    !SPEEDS.includes(speed)
  ) {
    return null
  }
  const { offsetMs, savedAt } = value
  if (!isOffset(offsetMs) || typeof savedAt !== 'string') return null
  return {
    settings: {
      frameThreshold,
      onsetThreshold,
      gate,
      speed: speed as DetectorSpeed,
    },
    offsetMs,
    savedAt,
  }
}

/**
 * Every valid profile stored. Damaged text reads as empty. Blocked storage throws,
 * so a write cannot silently replace the store with an empty one.
 */
function readAll(): Profiles {
  const profiles: Profiles = new Map()
  const raw = globalThis.localStorage.getItem(KEY)
  if (!raw) return profiles
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return profiles
  }
  if (!isRecord(data) || data.version !== 1 || !isRecord(data.inputs)) return profiles
  // Map keys are plain strings, so a label such as "__proto__" is just a key.
  for (const [label, value] of Object.entries(data.inputs)) {
    const profile = cleanProfile(value)
    if (profile) profiles.set(label, profile)
  }
  return profiles
}

function savedTime(profile: InputProfile): number {
  const time = Date.parse(profile.savedAt)
  return Number.isNaN(time) ? -Infinity : time
}

function writeAll(profiles: Profiles): void {
  const newest = [...profiles]
    .sort((a, b) => {
      const ta = savedTime(a[1])
      const tb = savedTime(b[1])
      return tb < ta ? -1 : tb > ta ? 1 : 0
    })
    .slice(0, MAX_PROFILES)
  globalThis.localStorage.setItem(
    KEY,
    JSON.stringify({ version: 1, inputs: Object.fromEntries(newest) })
  )
}

/** The profile saved for this input key ("{label} @ {sampleRate} Hz"), or null. */
export function loadInputProfile(label: string): InputProfile | null {
  try {
    return readAll().get(label) ?? null
  } catch {
    return null
  }
}

/** Returns false if the profile is invalid or storage refuses the write. */
export function saveInputProfile(label: string, profile: InputProfile): boolean {
  const clean = cleanProfile(profile)
  if (!clean) return false
  try {
    const profiles = readAll()
    profiles.delete(label)
    profiles.set(label, clean)
    writeAll(profiles)
    return true
  } catch {
    return false
  }
}

export function removeInputProfile(label: string): boolean {
  try {
    const profiles = readAll()
    profiles.delete(label)
    writeAll(profiles)
    return true
  } catch {
    return false
  }
}
