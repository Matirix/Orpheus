export interface PianoVoice {
  triggerAttackRelease(
    note: number | number[],
    duration: number,
    time?: number,
    velocity?: number
  ): unknown
  releaseAll(time?: number): unknown
  /** Frees the sampler or synth. Called once, when the voice is replaced. */
  dispose?(): unknown
}

/** The one audio clock: a native AudioContext, with Tone attached to it. */
export interface AudioClock {
  /** Load Tone. Does not create the shared context. */
  prime(): Promise<void>
  /** True once Tone is attached to the shared context. */
  isReady(): boolean
  /** The one native context, created on first use. */
  context(): AudioContext
  /** Resumes the context. Calls context().resume() before any await. */
  resume(): Promise<void>
  /** Resumes, loads Tone and attaches it to the context once. */
  start(): Promise<void>
  /** context().currentTime, or 0 before the context exists. Never Tone's look-ahead time. */
  now(): number
  triggerAttackRelease(
    note: number | number[],
    duration: number,
    time?: number,
    velocity?: number
  ): void
  releaseAll(): void
  /** A short native click for the metronome. */
  click(time: number, accent: boolean): void
}

export function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

const CLICK_HZ_ACCENT = 1500
const CLICK_HZ_NORMAL = 1000

export class ToneAudioClock implements AudioClock {
  private tone: typeof import('tone') | null = null
  private attached = false
  private voice: PianoVoice | null = null
  private primed: Promise<void> | null = null
  private audio: AudioContext | null = null

  prime(): Promise<void> {
    this.primed ??= import('tone')
      .then((tone) => {
        this.tone = tone
      })
      .catch((err) => {
        // let the next prime() attempt retry instead of caching a rejection
        this.primed = null
        throw err
      })
    return this.primed
  }

  isReady(): boolean {
    return this.attached
  }

  context(): AudioContext {
    this.audio ??= new AudioContext({ latencyHint: 'interactive' })
    return this.audio
  }

  resume(): Promise<void> {
    return this.context().resume()
  }

  start(): Promise<void> {
    // resume() runs before any await, so the browser still sees the tap.
    const resumed = this.resume()
    return Promise.all([resumed, this.prime()]).then(() => {
      if (this.attached) return
      if (!this.tone) throw new Error('audio module failed to load')
      this.tone.setContext(this.context())
      this.attached = true
    })
  }

  setVoice(voice: PianoVoice): void {
    const old = this.voice
    if (old === voice) return
    this.voice = voice
    if (!old) return
    try {
      old.releaseAll()
    } catch (err) {
      console.warn('Could not stop the previous sound', err)
    }
    try {
      old.dispose?.()
    } catch (err) {
      console.warn('Could not free the previous sound', err)
    }
  }

  hasVoice(): boolean {
    return this.voice !== null
  }

  now(): number {
    return this.audio ? this.audio.currentTime : 0
  }

  triggerAttackRelease(
    note: number | number[],
    duration: number,
    time?: number,
    velocity?: number
  ): void {
    if (!this.voice) return
    this.voice.triggerAttackRelease(note, duration, time, velocity)
  }

  releaseAll(): void {
    try {
      this.voice?.releaseAll()
    } catch {
      // voice may already be torn down
    }
  }

  click(time: number, accent: boolean): void {
    const ctx = this.context()
    const at = Math.max(time, ctx.currentTime)
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = accent ? CLICK_HZ_ACCENT : CLICK_HZ_NORMAL
    gain.gain.setValueAtTime(0, at)
    gain.gain.linearRampToValueAtTime(0.2, at + 0.002)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.03)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.onended = () => {
      osc.disconnect()
      gain.disconnect()
    }
    osc.start(at)
    osc.stop(at + 0.035)
  }
}
