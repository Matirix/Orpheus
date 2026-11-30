export type WakeLockState = 'off' | 'on' | 'unsupported' | 'failed'

const noop = (): void => {}

// Keeps the screen awake while enabled. Only one request is in flight at a time.
export class ScreenWakeLock {
  private readonly nav: Navigator
  private readonly doc: Document
  private readonly onState: (state: WakeLockState) => void
  private state: WakeLockState = 'off'
  private wanted = false
  private requesting = false
  // The browser released our lock; wait for the page to be shown again before requesting.
  private blocked = false
  private sentinel: WakeLockSentinel | null = null

  private readonly onVisibility = (): void => {
    if (!this.visible()) return
    this.blocked = false
    this.sync()
  }

  constructor(
    nav?: Navigator,
    doc?: Document,
    onState?: (state: WakeLockState) => void,
  ) {
    this.nav = nav ?? globalThis.navigator
    this.doc = doc ?? globalThis.document
    this.onState = onState ?? noop
  }

  async enable(): Promise<void> {
    if (!this.nav.wakeLock) {
      this.setState('unsupported')
      return
    }
    this.wanted = true
    this.blocked = false
    this.doc.addEventListener('visibilitychange', this.onVisibility)
    this.sync()
  }

  async disable(): Promise<void> {
    await this.stop()
  }

  dispose(): void {
    void this.stop()
  }

  private async stop(): Promise<void> {
    this.wanted = false
    this.doc.removeEventListener('visibilitychange', this.onVisibility)
    const held = this.sentinel
    this.sentinel = null
    this.setState('off')
    if (held) await releaseQuietly(held)
  }

  private visible(): boolean {
    return !this.doc.hidden
  }

  private sync(): void {
    if (!this.wanted || this.sentinel || this.requesting || this.blocked) return
    if (!this.visible()) return
    void this.request()
  }

  private async request(): Promise<void> {
    this.requesting = true
    let sentinel: WakeLockSentinel
    try {
      sentinel = await this.nav.wakeLock.request('screen')
    } catch {
      this.requesting = false
      if (this.wanted) this.setState('failed')
      return
    }
    this.requesting = false
    // The lock arrived after disable() or dispose(), so it is released here.
    if (!this.wanted) {
      await releaseQuietly(sentinel)
      return
    }
    this.adopt(sentinel)
    this.setState('on')
  }

  private adopt(sentinel: WakeLockSentinel): void {
    this.sentinel = sentinel
    sentinel.addEventListener('release', () => {
      if (this.sentinel !== sentinel) return
      this.sentinel = null
      this.blocked = true
      this.setState('off')
    })
  }

  private setState(state: WakeLockState): void {
    if (state === this.state) return
    this.state = state
    this.onState(state)
  }
}

async function releaseQuietly(sentinel: WakeLockSentinel): Promise<void> {
  // The browser may already have released the lock, which makes release() fail.
  try {
    await sentinel.release()
  } catch {
    // Nothing is left to release.
  }
}
