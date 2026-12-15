import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { GameEngine } from '../../src/game/engine'
import { songServer, stubFetch } from '../helpers/songServer'
import { library } from '../../src/songs/library'
import { createSong } from '../../src/songs/model'

// A two-hand score: a bass note and a treble note, so the practise menu offers each hand.
vi.mock('../../src/songs/musicxml', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/songs/musicxml')>()
  return {
    ...real,
    parseMusicXML: () =>
      createSong({
        source: 'musicxml',
        bpm: 120,
        bpmTrusted: true,
        parts: [
          {
            name: 'Piano',
            notes: [
              { midi: 36, startBeat: 0, beats: 1, hand: 'left' },
              { midi: 84, startBeat: 0, beats: 1, hand: 'right' },
            ],
          },
        ],
      }),
  }
})

// The detector and the sound are replaced: these tests look at the layout and at the wake lock.
const detector = vi.hoisted(() => ({ startError: null as Error | null, hang: false }))
const micSetup = vi.hoisted(() => ({ running: [] as boolean[], mounts: 0, unmounts: 0 }))
vi.mock('../../src/ui/panels/MicSetupPanel', async () => {
  const { useEffect } = await import('react')
  return {
    MicSetupPanel: (props: { running: boolean }) => {
      micSetup.running.push(props.running)
      useEffect(() => {
        micSetup.mounts++
        return () => {
          micSetup.unmounts++
        }
      }, [])
      return null
    },
  }
})
vi.mock('../../src/audio/basic-pitch-detector', () => ({
  BasicPitchDetector: class {
    preload = async () => {}
    start = async () => {
      if (detector.startError) throw detector.startError
      if (detector.hang) await new Promise(() => {})
    }
    stop = () => {}
    dispose = () => {}
    onNotes = () => () => {}
    onEvent = () => () => {}
    onProgress = () => () => {}
    onLevel = () => () => {}
    onStarted = () => () => {}
    onInterrupted = () => () => {}
    setExpected = () => {}
    getDiagnostics = () => ({})
  },
}))
vi.mock('tone', () => ({ setContext: vi.fn() }))
vi.mock('../../src/playback/sampler', () => ({
  loadVoice: vi.fn(async () => ({
    voice: { triggerAttackRelease: vi.fn(), releaseAll: vi.fn(), dispose: vi.fn() },
    sampled: true,
  })),
}))

const VIEW_KEY = 'orpheus.view.v1'
const AUTO_LOCK =
  'The screen may turn off while you play. You can change Auto-Lock in iPad Settings.'
const FULL_KEY = 'orpheus.fullKeyboard.v1'

function keyCount(container: HTMLElement): number {
  return container.querySelectorAll('.keyboard .key').length
}

function elementOf(container: HTMLElement, selector: string): HTMLElement {
  const el = container.querySelector(selector)
  if (!(el instanceof HTMLElement)) throw new Error(`no ${selector}`)
  return el
}

/** The body of the first rule whose selector is exactly `selector`. Empty if there is none. */
function ruleOf(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))
  return match?.[1] ?? ''
}

/** Play needs an audio context; jsdom has none. */
function stubAudio(): void {
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running'
      currentTime = 0
      sampleRate = 48000
      resume = async () => {}
      close = async () => {}
    }
  )
}

beforeEach(() => {
  detector.startError = null
  detector.hang = false
  micSetup.running = []
  micSetup.mounts = 0
  micSetup.unmounts = 0
  window.localStorage.clear()
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => null
  ) as unknown as HTMLCanvasElement['getContext']
  stubFetch(songServer().handle)
  // The page is visible unless a test says otherwise.
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'wakeLock')
})

describe('iPad layout', () => {
  it('uses Wake Lock only for Play', async () => {
    stubAudio()
    // Each page builds its own lock, so each case stubs the browser's lock afresh.
    const fakeLock = () => {
      const sentinel = { release: vi.fn(async () => {}), addEventListener: vi.fn() }
      const request = vi.fn(async () => sentinel)
      Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true })
      return { sentinel, request }
    }

    // Play asks for the lock; Listen releases it and asks for none.
    const playing = fakeLock()
    const first = render(<Orpheus />)
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await waitFor(() => expect(playing.request).toHaveBeenCalledTimes(1))
    await screen.findByRole('button', { name: 'Stop' })
    // Listen is enabled only once Play has started.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Listen' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }))
    await waitFor(() => expect(playing.sentinel.release).toHaveBeenCalled())
    expect(playing.request).toHaveBeenCalledTimes(1)
    first.unmount()

    // Stop releases the lock.
    const stopped = fakeLock()
    const second = render(<Orpheus />)
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await waitFor(() => expect(stopped.request).toHaveBeenCalledTimes(1))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(stopped.sentinel.release).toHaveBeenCalled())
    second.unmount()

    // Listen on its own never asks for the lock.
    const listening = fakeLock()
    const third = render(<Orpheus />)
    fireEvent.click(await screen.findByRole('button', { name: 'Listen' }))
    await screen.findByRole('button', { name: 'Stop' })
    expect(listening.request).not.toHaveBeenCalled()
    third.unmount()
  })

  it('releases Wake Lock when Play does not start', async () => {
    stubAudio()
    const sentinel = { release: vi.fn(async () => {}), addEventListener: vi.fn() }
    const request = vi.fn(async () => sentinel)
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true })
    // The microphone start is cancelled, as when another Play or Stop takes over.
    detector.startError = new DOMException('cancelled', 'AbortError')

    render(<Orpheus />)
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(sentinel.release).toHaveBeenCalled())
  })

  it('tells microphone setup when Play is starting', async () => {
    stubAudio()
    // The microphone never opens, so Play stays in its start-up.
    detector.hang = true
    render(<Orpheus />)
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await waitFor(() => expect(micSetup.running.at(-1)).toBe(true))
  })

  it('keeps microphone setup mounted in every layout state', async () => {
    render(<Orpheus />)
    const view = screen.getByLabelText('View')
    for (const choice of ['score', 'falling', 'both']) {
      fireEvent.change(view, { target: { value: choice } })
    }
    expect(micSetup.mounts).toBe(1)
    expect(micSetup.unmounts).toBe(0)
  })

  it('closes the Library for Play unless it has focus', async () => {
    stubAudio()
    const first = render(<Orpheus />)
    const library = elementOf(first.container, 'details.library') as HTMLDetailsElement
    expect(library.open).toBe(true)
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await screen.findByRole('button', { name: 'Stop' })
    await waitFor(() => expect(library.open).toBe(false))
    // The user can open it during Play.
    fireEvent.click(library.querySelector('summary') as HTMLElement)
    expect(library.open).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    first.unmount()

    // Working in the Library keeps it open during Play.
    const second = render(<Orpheus />)
    const busy = elementOf(second.container, 'details.library') as HTMLDetailsElement
    screen.getByLabelText('YouTube').focus()
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await screen.findByRole('button', { name: 'Stop' })
    expect(busy.open).toBe(true)
  })

  it('resizes when the pixel ratio changes', () => {
    const mount = vi.spyOn(GameEngine.prototype, 'mount')
    render(<Orpheus />)
    const before = mount.mock.calls.length
    // Moving the page to a sharper screen changes only the ratio, and the canvases must follow.
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true })
    fireEvent(window, new Event('resize'))
    expect(mount.mock.calls.length).toBe(before + 1)
    // Nothing changed since, so the next resize does nothing.
    fireEvent(window, new Event('resize'))
    expect(mount.mock.calls.length).toBe(before + 1)
    Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true })
    mount.mockRestore()
  })

  it('keeps the page usable when Wake Lock fails', async () => {
    stubAudio()
    const request = vi.fn(async () => {
      throw new Error('denied')
    })
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true })

    render(<Orpheus />)
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    // Play still starts, so the button now stops it.
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(await screen.findByText(AUTO_LOCK)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(screen.queryByText(AUTO_LOCK)).toBeNull())
  })

  it('warns about Auto-Lock when the browser has no Wake Lock', async () => {
    stubAudio()
    Reflect.deleteProperty(navigator, 'wakeLock')
    render(<Orpheus />)
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    expect(await screen.findByText(AUTO_LOCK)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(screen.queryByText(AUTO_LOCK)).toBeNull())
  })

  it('keeps a stable song range', async () => {
    const { container, unmount } = render(<Orpheus />)
    const range = keyCount(container)
    expect(range).toBeLessThan(88)

    fireEvent.click(screen.getByLabelText('Show all 88 keys'))
    expect(keyCount(container)).toBe(88)

    fireEvent.click(screen.getByLabelText('Show all 88 keys'))
    expect(keyCount(container)).toBe(range)

    // Choosing a hand to practise keeps the same keys.
    // Selecting a score remounts the keys for its range; choosing a hand must not.
    library.invalidate('song1')
    const server = songServer()
    await server.handle('/api/scores?title=Hands', { method: 'POST', body: '<score-partwise/>' })
    stubFetch(server.handle)
    unmount()
    const { container: hands } = render(<Orpheus />)
    await waitFor(() => expect(screen.getByRole('option', { name: 'Hands' })).toBeTruthy())
    fireEvent.change(screen.getByLabelText(/Song/i), {
      target: { value: (screen.getByRole('option', { name: 'Hands' }) as HTMLOptionElement).value },
    })
    // Bass A (36) less three semitones, to treble C (84) plus three semitones.
    await waitFor(() => expect(keyCount(hands)).toBe(56))
    const keys = () => Array.from(hands.querySelectorAll('.keyboard .key')).map((k) => k.getAttribute('data-midi'))
    const before = keys()
    expect(before[0]).toBe('33')
    expect(before[before.length - 1]).toBe('88')

    fireEvent.change(screen.getByLabelText(/Practise/i), { target: { value: 'hand:right' } })
    expect((screen.getByLabelText(/Practise/i) as HTMLSelectElement).value).toBe('hand:right')
    expect(keys()).toEqual(before)
  })

  it('changes views without losing the instrument', () => {
    const { container } = render(<Orpheus />)
    const keys = keyCount(container)
    const view = screen.getByLabelText('View') as HTMLSelectElement

    fireEvent.change(view, { target: { value: 'score' } })
    expect(elementOf(container, '.falling-canvas').hidden).toBe(true)
    expect(elementOf(container, '.score-area').hidden).toBe(false)
    expect(keyCount(container)).toBe(keys)

    fireEvent.change(view, { target: { value: 'falling' } })
    expect(elementOf(container, '.score-area').hidden).toBe(true)
    expect(elementOf(container, '.falling-canvas').hidden).toBe(false)
    // Hidden areas are kept, and the keyboard never goes away.
    expect(container.querySelector('canvas.staff-canvas')).toBeTruthy()
    expect(keyCount(container)).toBe(keys)
  })

  it('restores display choices safely', () => {
    window.localStorage.setItem(VIEW_KEY, 'falling')
    window.localStorage.setItem(FULL_KEY, 'true')
    const saved = render(<Orpheus />)
    expect((screen.getByLabelText('View') as HTMLSelectElement).value).toBe('falling')
    expect(keyCount(saved.container)).toBe(88)
    saved.unmount()

    window.localStorage.setItem(VIEW_KEY, 'sideways')
    window.localStorage.setItem(FULL_KEY, 'maybe')
    const invalid = render(<Orpheus />)
    expect((screen.getByLabelText('View') as HTMLSelectElement).value).toBe('both')
    expect((screen.getByLabelText('Show all 88 keys') as HTMLInputElement).checked).toBe(false)
    invalid.unmount()

    // Storage that throws gives the defaults, without an error.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    render(<Orpheus />)
    expect((screen.getByLabelText('View') as HTMLSelectElement).value).toBe('both')
  })

  it('separates practice from imports', () => {
    const { container } = render(<Orpheus />)
    const library = elementOf(container, 'details.library')
    // Imports are in the Library; practice controls and the song menu are not.
    expect(library.querySelector('input[type="file"]')).toBeTruthy()
    expect(library.querySelector('input[type="url"]')).toBeTruthy()
    expect(library.contains(screen.getByLabelText(/Song/i))).toBe(false)
    expect(library.contains(screen.getByRole('button', { name: 'Play' }))).toBe(false)
    // With no saved songs, the Library starts open.
    expect((library as HTMLDetailsElement).open).toBe(true)
    // Import progress sits outside the Library, so it still shows when it is closed.
    expect(library.contains(elementOf(container, '.notices .busy'))).toBe(false)
  })

  it('closes the Library when there are saved songs, unless the user opens it', async () => {
    const { unmount } = render(<Orpheus />)
    unmount()

    library.invalidate('song1')
    const server = songServer()
    await server.handle('/api/scores?title=Saved', { method: 'POST', body: '<score-partwise/>' })
    stubFetch(server.handle)
    const { container } = render(<Orpheus />)
    const details = elementOf(container, 'details.library') as HTMLDetailsElement
    // The browser reports the first drawing as a toggle: that is not the user's choice.
    fireEvent(details, new Event('toggle'))
    await waitFor(() => expect(screen.getByRole('option', { name: 'Saved' })).toBeTruthy())
    expect(details.open).toBe(false)

    fireEvent.click(details.querySelector('summary') as HTMLElement)
    expect(details.open).toBe(true)
  })

  it('tucks set-and-forget controls into closed Settings', () => {
    const { container } = render(<Orpheus />)
    const settings = elementOf(container, 'details.settings') as HTMLDetailsElement
    expect(settings.open).toBe(false)
    for (const label of [/^Speed$/, /Metronome/, 'View', 'Show all 88 keys']) {
      expect(settings.contains(screen.getByLabelText(label))).toBe(true)
    }
    for (const label of ['Mode', /From bar/, /To bar/]) {
      expect(settings.contains(screen.getByLabelText(label))).toBe(false)
    }
    for (const name of ['Play', 'Loop']) {
      expect(settings.contains(screen.getByRole('button', { name }))).toBe(false)
    }
  })

  it('closes Settings for Play', async () => {
    stubAudio()
    const { container } = render(<Orpheus />)
    const settings = elementOf(container, 'details.settings') as HTMLDetailsElement
    settings.open = true
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }))
    await waitFor(() => expect(settings.open).toBe(false))
  })

  it('keeps the beat light on the playing bar', () => {
    const lamp = vi.spyOn(GameEngine.prototype, 'setBeatLamp')
    const { container } = render(<Orpheus />)
    const light = elementOf(container, '.controls > .beat-lamp')
    expect(light.getAttribute('aria-hidden')).toBe('true')
    expect(lamp).toHaveBeenLastCalledWith(light)
    fireEvent.change(screen.getByLabelText(/Metronome/), { target: { value: 'off' } })
    expect(light.hidden).toBe(true)
  })

  it('plays, pauses and resumes with Space, except on a control', async () => {
    stubAudio()
    render(<Orpheus />)
    const play = await screen.findByRole('button', { name: 'Play' })
    fireEvent.keyDown(screen.getByLabelText('Mode'), { code: 'Space' })
    expect(play.textContent).toBe('Play')
    fireEvent.keyDown(document.body, { code: 'Space' })
    await screen.findByRole('button', { name: 'Stop' })
    fireEvent.keyDown(document.body, { code: 'Space' })
    await screen.findByRole('button', { name: 'Resume' })
    fireEvent.keyDown(document.body, { code: 'Space' })
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await screen.findByRole('button', { name: 'Play' })

    // A mouse press hands the focus back; a keyboard press keeps it.
    const loop = screen.getByRole('button', { name: 'Loop' })
    loop.focus()
    fireEvent.click(loop)
    expect(document.activeElement).toBe(loop)
    fireEvent.click(loop, { detail: 1 })
    expect(document.activeElement).toBe(document.body)
  })

  it('keeps iPad accessibility rules', () => {
    const orpheus = readFileSync(resolve('src/ui/Orpheus.css'), 'utf8')
    const global = readFileSync(resolve('src/index.css'), 'utf8')

    expect(ruleOf(orpheus, '.btn')).toContain('min-height: 44px')
    expect(ruleOf(orpheus, '.btn')).toContain('min-width: 44px')
    expect(ruleOf(orpheus, 'select')).toContain('min-height: 44px')
    expect(ruleOf(orpheus, 'select')).toContain('font-size: 16px')
    expect(ruleOf(orpheus, "input[type='url']")).toContain('font-size: 16px')
    expect(ruleOf(orpheus, "input[type='url']")).toContain('min-height: 44px')
    expect(ruleOf(orpheus, "input[type='range']")).toContain('height: 44px')
    expect(ruleOf(orpheus, "input[type='file']")).toContain('min-height: 44px')
    expect(ruleOf(orpheus, '.details > summary')).toContain('min-height: 44px')
    expect(ruleOf(orpheus, '.library > summary')).toContain('min-height: 44px')
    expect(ruleOf(orpheus, '.check')).toContain('min-height: 44px')

    expect(orpheus).toContain('env(safe-area-inset-left')
    expect(orpheus).toContain('env(safe-area-inset-right')
    expect(orpheus).toContain('@media (max-height: 560px) and (orientation: landscape)')
    expect(orpheus).toContain('--keyboard-h: 112px')
    // The instrument keeps a gutter on both sides, and the keys do not select text on a long press.
    expect(ruleOf(orpheus, '.instrument')).toContain('padding-inline: var(--gutter)')
    expect(ruleOf(orpheus, '.key')).toContain('-webkit-user-select: none')
    expect(ruleOf(orpheus, "input[type='file']::file-selector-button")).toContain('min-height: 44px')
    // The speed-up option is a 44 px row, so it is a check label like the others.
    const { unmount } = render(<Orpheus />)
    expect(screen.getByLabelText(/Speed up 5%/).closest('label')).toHaveClass('check')
    unmount()

    // The practice bar sticks to the window, so body must not scroll on its own.
    expect(ruleOf(orpheus, '.controls')).toContain('position: sticky')
    expect(ruleOf(global, 'html')).toContain('overflow-x: hidden')
    expect(ruleOf(global, 'html,\nbody')).toContain('max-width: 100%')
    expect(ruleOf(global, 'html,\nbody')).not.toContain('overflow')
    // The safe-area insets are zero unless the page asks to draw under the notch.
    expect(readFileSync(resolve('index.html'), 'utf8')).toContain('viewport-fit=cover')
    expect(global).toContain('@media (prefers-reduced-motion: reduce)')
    expect(global).toContain(':focus-visible')
  })
})
