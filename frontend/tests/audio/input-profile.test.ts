import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DetectorSettings } from '../../src/audio/detector'
import {
  loadInputProfile,
  removeInputProfile,
  saveInputProfile,
  type InputProfile,
} from '../../src/audio/input-profile'

const KEY = 'orpheus.inputProfiles.v1'

function settings(gate: number): DetectorSettings {
  return { frameThreshold: 0.3, onsetThreshold: 0.5, gate, speed: 'balanced' }
}

function profile(gate: number, offsetMs: number | null, savedAt: string): InputProfile {
  return { settings: settings(gate), offsetMs, savedAt }
}

/** Minute `n` of 2026-01-01, so later numbers are later saves. */
function minute(n: number): string {
  return `2026-01-01T00:${String(n).padStart(2, '0')}:00.000Z`
}

function stored(): { inputs: Record<string, unknown> } {
  return JSON.parse(window.localStorage.getItem(KEY) ?? '{}') as {
    inputs: Record<string, unknown>
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('input profiles', () => {
  it('keeps recent profiles by input', () => {
    // Eleven saves for eleven inputs: the oldest is dropped, the rest stay.
    for (let i = 0; i < 11; i++) {
      expect(saveInputProfile(`Mic ${i} @ 48000 Hz`, profile(0.003, i, minute(i)))).toBe(true)
    }
    expect(Object.keys(stored().inputs)).toHaveLength(10)
    expect(loadInputProfile('Mic 0 @ 48000 Hz')).toBeNull()
    expect(loadInputProfile('Mic 1 @ 48000 Hz')).toEqual(profile(0.003, 1, minute(1)))
    expect(loadInputProfile('Mic 10 @ 48000 Hz')).toEqual(profile(0.003, 10, minute(10)))

    // The same name at another sample rate is another input.
    saveInputProfile('USB @ 48000 Hz', profile(0.004, 20, minute(20)))
    saveInputProfile('USB @ 44100 Hz', profile(0.008, -30, minute(21)))
    expect(loadInputProfile('USB @ 48000 Hz')?.settings.gate).toBe(0.004)
    expect(loadInputProfile('USB @ 44100 Hz')?.settings.gate).toBe(0.008)
    expect(loadInputProfile('USB @ 44100 Hz')?.offsetMs).toBe(-30)

    // A profile with an invalid date counts as the oldest, so it is dropped first.
    saveInputProfile('Undated @ 48000 Hz', profile(0.005, null, 'not a date'))
    saveInputProfile('Newest @ 48000 Hz', profile(0.006, null, minute(59)))
    expect(loadInputProfile('Undated @ 48000 Hz')).toBeNull()
    expect(loadInputProfile('Newest @ 48000 Hz')).not.toBeNull()
    expect(Object.keys(stored().inputs)).toHaveLength(10)

    expect(removeInputProfile('Newest @ 48000 Hz')).toBe(true)
    expect(loadInputProfile('Newest @ 48000 Hz')).toBeNull()
  })

  it('ignores bad profiles without losing good ones', () => {
    const good = profile(0.003, 120, minute(1))
    const bad = (patch: object) => ({ ...good, ...patch })
    // Written as text: JSON.stringify would not keep a "__proto__" key as data.
    window.localStorage.setItem(
      KEY,
      '{"version":1,"inputs":{' +
        `"good":${JSON.stringify(good)},` +
        `"__proto__":${JSON.stringify(good)},` +
        `"badGate":${JSON.stringify(bad({ settings: { ...good.settings, gate: 0.5 } }))},` +
        `"badThreshold":${JSON.stringify(bad({ settings: { ...good.settings, onsetThreshold: 0.01 } }))},` +
        `"badSpeed":${JSON.stringify(bad({ settings: { ...good.settings, speed: 'turbo' } }))},` +
        `"badOffset":${JSON.stringify(bad({ offsetMs: 900 }))},` +
        `"badDate":${JSON.stringify(bad({ savedAt: 5 }))},` +
        '"empty":null}}'
    )

    expect(loadInputProfile('good')).toEqual(good)
    expect(loadInputProfile('badGate')).toBeNull()
    expect(loadInputProfile('__proto__')).toEqual(good)
    expect(({} as Record<string, unknown>).gate).toBeUndefined()

    // A save keeps the good profiles that are still in storage.
    expect(saveInputProfile('new', profile(0.002, null, minute(2)))).toBe(true)
    expect(loadInputProfile('good')).toEqual(good)
    expect(loadInputProfile('__proto__')).toEqual(good)

    // A damaged whole value is treated as empty, and a save replaces it.
    window.localStorage.setItem(KEY, 'not json {')
    expect(loadInputProfile('good')).toBeNull()
    expect(saveInputProfile('fresh', profile(0.002, null, minute(3)))).toBe(true)
    expect(loadInputProfile('fresh')).not.toBeNull()

    // A profile that is itself invalid is refused by save.
    expect(saveInputProfile('bad', profile(0.5, null, minute(4)))).toBe(false)
    expect(loadInputProfile('bad')).toBeNull()
  })

  it('stays safe when storage fails', () => {
    saveInputProfile('kept', profile(0.003, null, minute(1)))
    // Spied on the instance: jsdom's Storage prototype is not what the code reads.
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(loadInputProfile('kept')).toBeNull()
    expect(removeInputProfile('kept')).toBe(false)
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Full.', 'QuotaExceededError')
    })
    expect(saveInputProfile('new', profile(0.003, null, minute(2)))).toBe(false)
  })
})
