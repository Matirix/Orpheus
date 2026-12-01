import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeSampler {
  options: { onload: () => void; onerror: (err: Error) => void; baseUrl: string; urls: Record<string, string> }
  loaded: boolean
  dispose: ReturnType<typeof vi.fn>
  toDestination(): FakeSampler
}

const fake = vi.hoisted(() => {
  const samplers: FakeSampler[] = []
  class Sampler {
    loaded = false
    dispose = vi.fn()
    options: unknown
    constructor(options: unknown) {
      this.options = options
      samplers.push(this as unknown as FakeSampler)
    }
    toDestination() {
      return this
    }
    triggerAttackRelease() {
      return this
    }
    releaseAll() {
      return this
    }
  }
  class PolySynth extends Sampler {}
  class Synth {}
  return { samplers, Sampler, PolySynth, Synth }
})

vi.mock('tone', () => ({
  Sampler: fake.Sampler,
  PolySynth: fake.PolySynth,
  Synth: fake.Synth,
}))

import { loadVoice, salamanderUrls } from '../../src/playback/sampler'

// Vitest runs from the frontend folder, which holds public/.
const SAMPLE_DIR = join(process.cwd(), 'public/samples/salamander')
const EXPECTED_FILES = [
  'A0.mp3',
  'C8.mp3',
  ...[1, 2, 3, 4, 5, 6, 7].flatMap((o) => [`C${o}.mp3`, `Ds${o}.mp3`, `Fs${o}.mp3`, `A${o}.mp3`]),
]

/** Starts a load and waits until the sampler exists. */
async function startLoad(): Promise<{ promise: ReturnType<typeof loadVoice>; sampler: FakeSampler }> {
  const promise = loadVoice()
  // Waits for the dynamic import of Tone, then for the sampler to be built.
  await vi.dynamicImportSettled()
  await Promise.resolve()
  expect(fake.samplers.length).toBeGreaterThan(0)
  const sampler = fake.samplers[fake.samplers.length - 1]
  if (!sampler) throw new Error('no sampler was created')
  return { promise, sampler }
}

describe('piano samples', () => {
  beforeEach(() => {
    fake.samplers.length = 0
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('uses the complete local sample set', () => {
    const urls = salamanderUrls()

    expect(Object.keys(urls)).toHaveLength(30)
    expect(Object.values(urls).sort()).toEqual([...EXPECTED_FILES].sort())
    for (const url of Object.values(urls)) {
      expect(url).not.toMatch(/^https?:/)
    }
  })

  it('ships valid piano sample files', () => {
    expect(readdirSync(SAMPLE_DIR).sort()).toEqual([...EXPECTED_FILES, 'LICENSE.md'].sort())
    for (const file of EXPECTED_FILES) {
      const bytes = readFileSync(join(SAMPLE_DIR, file))
      expect(bytes.length, file).toBeGreaterThan(5 * 1024)
      const id3 = bytes.subarray(0, 3).toString('latin1') === 'ID3'
      const frameSync = bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0
      expect(id3 || frameSync, file).toBe(true)
    }
  })

  it('ships sample attribution', () => {
    const text = readFileSync(join(SAMPLE_DIR, 'LICENSE.md'), 'utf8')

    expect(text).toContain('Alexander Holm')
    expect(text).toContain('Creative Commons Attribution 3.0')
    expect(text).toContain('https://creativecommons.org/licenses/by/3.0/')
    expect(text).toContain('Tone.js')
    expect(text).toContain('https://tonejs.github.io/audio/salamander/')
    expect(text).toMatch(/\b\d{4}-\d{2}-\d{2}\b/)
    expect(text.toLowerCase()).toMatch(/changes|transcod|re-encod/)
  })

  it('loads the samples from this server', async () => {
    fake.samplers.length = 0
    const { promise, sampler } = await startLoad()
    sampler.options.onload()
    const result = await promise

    expect(result.sampled).toBe(true)
    expect(sampler.options.baseUrl).toBe('/samples/salamander/')
    expect(sampler.dispose).not.toHaveBeenCalled()
  })

  it('falls back after an error', async () => {
    vi.useFakeTimers()
    const { promise, sampler } = await startLoad()

    sampler.options.onerror(new Error('404'))
    const result = await promise

    expect(result.sampled).toBe(false)
    expect(result.error).toBe('404')
    expect(vi.getTimerCount()).toBe(0)
    expect(sampler.dispose).toHaveBeenCalledOnce()
    // A second error from the same sampler must not free it again.
    sampler.options.onerror(new Error('another 404'))
    expect(sampler.dispose).toHaveBeenCalledOnce()
  })

  it('falls back after eight seconds', async () => {
    vi.useFakeTimers()
    const { promise } = await startLoad()

    await vi.advanceTimersByTimeAsync(7999)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    const result = await promise

    expect(result.sampled).toBe(false)
    expect(result.error).toBe('sample load timed out')
  })

  it('disposes an abandoned sampler', async () => {
    vi.useFakeTimers()
    const { promise, sampler } = await startLoad()
    await vi.advanceTimersByTimeAsync(8000)
    await promise

    // Loads after the timeout: freed once, when loading ends.
    expect(sampler.dispose).not.toHaveBeenCalled()
    sampler.options.onload()
    expect(sampler.dispose).toHaveBeenCalledOnce()
  })

  it('frees a loaded sampler at once when it times out', async () => {
    vi.useFakeTimers()
    const { promise, sampler } = await startLoad()
    sampler.loaded = true

    await vi.advanceTimersByTimeAsync(8000)
    await promise

    expect(sampler.dispose).toHaveBeenCalledOnce()
    // Its own load callback arriving later must not free it a second time.
    sampler.options.onload()
    expect(sampler.dispose).toHaveBeenCalledOnce()
  })

  it('does not free a sampler that was returned', async () => {
    vi.useFakeTimers()
    const { promise, sampler } = await startLoad()
    sampler.options.onload()

    const result = await promise
    await vi.advanceTimersByTimeAsync(8000)

    expect(result.sampled).toBe(true)
    expect(sampler.dispose).not.toHaveBeenCalled()
  })
})
