import { expect, it, vi } from 'vitest'
import { ScreenWakeLock, type WakeLockState } from '../../src/ui/wake-lock/wake-lock'

class FakeSentinel extends EventTarget {
  readonly release = vi.fn(() => Promise.resolve())

  browserRelease(): void {
    this.dispatchEvent(new Event('release'))
  }
}

interface PendingRequest {
  sentinel: FakeSentinel
  grant(): void
  deny(error: Error): void
}

interface Fixture {
  lock: ScreenWakeLock
  doc: EventTarget & { hidden: boolean }
  requests: PendingRequest[]
  request: ReturnType<typeof vi.fn>
  states: WakeLockState[]
  setVisible(visible: boolean): void
}

function makeFixture(options: { supported?: boolean; hidden?: boolean } = {}): Fixture {
  const supported = options.supported ?? true
  const requests: PendingRequest[] = []
  const request = vi.fn(
    () =>
      new Promise<FakeSentinel>((resolve, reject) => {
        const sentinel = new FakeSentinel()
        requests.push({
          sentinel,
          grant: () => resolve(sentinel),
          deny: (error) => reject(error),
        })
      }),
  )
  const nav = (supported ? { wakeLock: { request } } : {}) as unknown as Navigator
  const doc = Object.assign(new EventTarget(), { hidden: options.hidden ?? false })
  const states: WakeLockState[] = []
  const lock = new ScreenWakeLock(nav, doc as unknown as Document, (state) => states.push(state))
  return {
    lock,
    doc,
    requests,
    request,
    states,
    setVisible(visible) {
      doc.hidden = !visible
      doc.dispatchEvent(new Event('visibilitychange'))
    },
  }
}

// Lets the awaited request handlers run; the fakes need no timers.
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

it('keeps the screen awake only while needed', async () => {
  const rows: { name: string; check: () => Promise<void> }[] = [
    {
      name: 'visible enable requests once and turns on',
      check: async () => {
        const fx = makeFixture()
        await fx.lock.enable()
        await flush()
        expect(fx.request).toHaveBeenCalledTimes(1)
        expect(fx.request).toHaveBeenCalledWith('screen')
        fx.requests[0]?.grant()
        await flush()
        expect(fx.states).toEqual(['on'])
      },
    },
    {
      name: 'hidden enable waits for the page to show',
      check: async () => {
        const fx = makeFixture({ hidden: true })
        await fx.lock.enable()
        await flush()
        expect(fx.request).not.toHaveBeenCalled()
        fx.setVisible(true)
        await flush()
        expect(fx.request).toHaveBeenCalledTimes(1)
        fx.requests[0]?.grant()
        await flush()
        expect(fx.states).toEqual(['on'])
      },
    },
    {
      name: 'disable releases the lock and turns off',
      check: async () => {
        const fx = makeFixture()
        await fx.lock.enable()
        await flush()
        const [granted] = fx.requests
        granted?.grant()
        await flush()
        await fx.lock.disable()
        expect(granted?.sentinel.release).toHaveBeenCalledTimes(1)
        expect(fx.states).toEqual(['on', 'off'])
      },
    },
    {
      name: 'browser release does not re-request until the page is shown again',
      check: async () => {
        const fx = makeFixture()
        await fx.lock.enable()
        await flush()
        fx.requests[0]?.grant()
        await flush()
        fx.requests[0]?.sentinel.browserRelease()
        await flush()
        expect(fx.states).toEqual(['on', 'off'])
        expect(fx.request).toHaveBeenCalledTimes(1)
        fx.setVisible(false)
        await flush()
        expect(fx.request).toHaveBeenCalledTimes(1)
        fx.setVisible(true)
        await flush()
        expect(fx.request).toHaveBeenCalledTimes(2)
        fx.requests[1]?.grant()
        await flush()
        expect(fx.states).toEqual(['on', 'off', 'on'])
      },
    },
    {
      name: 'unsupported browser reports unsupported and resolves',
      check: async () => {
        const fx = makeFixture({ supported: false })
        await expect(fx.lock.enable()).resolves.toBeUndefined()
        await flush()
        expect(fx.states).toEqual(['unsupported'])
      },
    },
    {
      name: 'a rejected request reports failed and resolves',
      check: async () => {
        const fx = makeFixture()
        await expect(fx.lock.enable()).resolves.toBeUndefined()
        await flush()
        fx.requests[0]?.deny(new Error('NotAllowedError'))
        await flush()
        expect(fx.states).toEqual(['failed'])
      },
    },
    {
      name: 'enabling twice keeps one request in flight',
      check: async () => {
        const fx = makeFixture()
        await fx.lock.enable()
        await fx.lock.enable()
        await flush()
        expect(fx.request).toHaveBeenCalledTimes(1)
      },
    },
  ]

  for (const row of rows) {
    try {
      await row.check()
    } catch (error) {
      throw new Error(`row "${row.name}" failed`, { cause: error })
    }
  }
})

it('releases a lock that arrives late', async () => {
  const fx = makeFixture()
  await fx.lock.enable()
  await flush()
  expect(fx.requests).toHaveLength(1)
  await fx.lock.disable()
  const [pending] = fx.requests
  pending?.grant()
  await flush()
  expect(pending?.sentinel.release).toHaveBeenCalledTimes(1)
  expect(fx.states).not.toContain('on')
})

it('cleans up listeners', async () => {
  const fx = makeFixture({ hidden: true })
  const add = vi.spyOn(fx.doc, 'addEventListener')
  const remove = vi.spyOn(fx.doc, 'removeEventListener')
  await fx.lock.enable()
  expect(add).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  fx.lock.dispose()
  expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  fx.setVisible(true)
  await flush()
  expect(fx.request).not.toHaveBeenCalled()
})
