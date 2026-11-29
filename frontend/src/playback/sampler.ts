import type { Sampler } from 'tone'
import type { PianoVoice } from './clock'

// The samples are served by Orpheus itself, so Listen does not need another website.
const SALAMANDER_BASE_URL = '/samples/salamander/'
const LOAD_TIMEOUT_MS = 8000

export function salamanderUrls(): Record<string, string> {
  const urls: Record<string, string> = { A0: 'A0.mp3', C8: 'C8.mp3' }
  for (let o = 1; o <= 7; o++) {
    for (const [note, sample] of [
      ['C', 'C'],
      ['D#', 'Ds'],
      ['F#', 'Fs'],
      ['A', 'A'],
    ] as const) {
      urls[note + o] = sample + o + '.mp3'
    }
  }
  return urls
}

export interface VoiceLoadResult {
  voice: PianoVoice
  /** True when the grand piano samples loaded; false when the synth fallback was used. */
  sampled: boolean
  error?: string
}

/**
 * Loads the Salamander grand piano sampler, falling back to a basic synth when
 * the samples cannot be fetched. Mirrors the legacy fallback so playback still
 * works offline, but reports which path was taken so the UI can say so.
 */
export async function loadVoice(): Promise<VoiceLoadResult> {
  const Tone = await import('tone')
  let timer: ReturnType<typeof setTimeout> | undefined
  let sampler: Sampler | undefined
  let ended = false // loading has finished, with or without success
  let abandoned = false // the caller has moved on to the synth
  let disposed = false

  const release = (): void => {
    if (disposed || !sampler) return
    disposed = true
    try {
      sampler.dispose()
    } catch (err) {
      console.warn('Could not free the unused piano samples', err)
    }
  }

  try {
    const voice = await Promise.race([
      new Promise<Sampler>((resolve, reject) => {
        // The sampler has to exist before onload fires, so the callbacks read it from `sampler`.
        sampler = new Tone.Sampler({
          urls: salamanderUrls(),
          release: 1,
          baseUrl: SALAMANDER_BASE_URL,
          onload: () => {
            ended = true
            if (abandoned) release()
            else if (sampler) resolve(sampler)
          },
          onerror: (err) => {
            ended = true
            if (abandoned) release()
            else reject(err)
          },
        }).toDestination()
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('sample load timed out')), LOAD_TIMEOUT_MS)
      }),
    ])
    return { voice, sampled: true }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    console.warn('Piano samples failed, using a basic synth', err)
    abandoned = true
    // A sampler that has finished, or is already loaded, is freed now. Otherwise its load callback frees it.
    if (sampler && (ended || sampler.loaded)) release()
    const voice = new Tone.PolySynth(Tone.Synth, {
      oscillator: { type: 'triangle' },
      envelope: { attack: 0.005, decay: 0.3, sustain: 0.25, release: 0.8 },
    }).toDestination()
    return { voice, sampled: false, error }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
