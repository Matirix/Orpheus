import { describe, it, expect, beforeEach, vi } from 'vitest'
import { KeyboardRenderer } from '../../src/render/keyboard'
import {
  noteName,
  whiteKeyWidth,
  isBlackKey,
  NOTE_COLORS,
  FALLING_HEIGHT,
  FULL_RANGE,
} from '../../src/render/layout'

/** A pointer event with an id, as browsers send for touch and mouse. */
function pointer(type: string, pointerId: number): Event {
  return Object.assign(new Event(type), { pointerId })
}

describe('layout helpers', () => {
  it('names notes from midi numbers', () => {
    expect(noteName(60)).toBe('C4')
    expect(noteName(61)).toBe('C#4')
    expect(noteName(21)).toBe('A0')
    expect(noteName(108)).toBe('C8')
  })

  it('identifies black keys', () => {
    expect(isBlackKey(61)).toBe(true)
    expect(isBlackKey(60)).toBe(false)
  })

  it('never shrinks white keys below the minimum', () => {
    expect(whiteKeyWidth(100)).toBe(16)
    expect(whiteKeyWidth(2000)).toBeGreaterThan(16)
  })

  it('has one colour per note state', () => {
    expect(NOTE_COLORS).toHaveLength(3)
  })

  it('uses the legacy falling lane height', () => {
    expect(FALLING_HEIGHT).toBe(280)
  })
})

describe('KeyboardRenderer', () => {
  let renderer: KeyboardRenderer
  let container: HTMLElement

  beforeEach(() => {
    renderer = new KeyboardRenderer()
    container = document.createElement('div')
    renderer.mount(container, 1200)
  })

  it('builds exactly 88 keys across the full range', () => {
    expect(container.querySelectorAll('.key')).toHaveLength(88)
    expect(container.querySelector('[title="A0"]')).toBeTruthy()
    expect(container.querySelector('[title="C8"]')).toBeTruthy()
  })

  it('lays white keys left to right and black keys overlapping', () => {
    const c4 = renderer.geom[60]
    const cs4 = renderer.geom[61]
    expect(c4?.black).toBe(false)
    expect(cs4?.black).toBe(true)
    // the black key straddles the boundary between its white neighbours
    expect(cs4!.x).toBeGreaterThan(c4!.x)
    expect(cs4!.x + cs4!.w).toBeLessThan(renderer.geom[62]!.x + renderer.geom[62]!.w)
  })

  it('reports a width covering all 52 white keys', () => {
    const whiteKeys = Object.values(renderer.geom).filter((k) => !k.black)
    expect(whiteKeys).toHaveLength(52)
    const rightmost = Math.max(...whiteKeys.map((k) => k.x + k.w))
    expect(renderer.width).toBeGreaterThanOrEqual(rightmost)
  })

  it('toggles the on class from the active set', () => {
    const key = renderer.keyEls[60]!
    expect(key.classList.contains('on')).toBe(false)
    renderer.setActive(new Set([60]))
    expect(key.classList.contains('on')).toBe(true)
    renderer.setActive(new Set())
    expect(key.classList.contains('on')).toBe(false)
  })

  it('tracks manual presses and releases', () => {
    const key = renderer.keyEls[64]!
    key.dispatchEvent(pointer('pointerdown', 1))
    expect(renderer.manual.has(64)).toBe(true)
    key.dispatchEvent(pointer('pointerup', 1))
    expect(renderer.manual.has(64)).toBe(false)
  })

  it('clears the container on remount and unmount', () => {
    renderer.mount(container, 1200)
    expect(container.querySelectorAll('.key')).toHaveLength(88)
    renderer.unmount()
    expect(container.querySelectorAll('.key')).toHaveLength(0)
  })

  it('sets the touch styles that stop scrolling, selection and callouts', () => {
    const key = renderer.keyEls[60]!
    expect(key.style.touchAction).toBe('none')
    expect(key.style.userSelect).toBe('none')
    expect((key.style as CSSStyleDeclaration & { webkitTouchCallout: string }).webkitTouchCallout).toBe(
      'none'
    )
  })
})

describe('KeyboardRenderer presses', () => {
  it('calls onPress once for each press, not for a held key', () => {
    const renderer = new KeyboardRenderer()
    renderer.mount(document.createElement('div'), 1200)
    const pressed: number[] = []
    renderer.onPress = (midi) => pressed.push(midi)
    const key = renderer.keyEls[64]!
    key.dispatchEvent(pointer('pointerdown', 1))
    key.dispatchEvent(pointer('pointerdown', 1))
    key.dispatchEvent(pointer('pointerup', 1))
    key.dispatchEvent(pointer('pointerdown', 2))
    expect(pressed).toEqual([64, 64])
  })

  it('keeps the press callback across remounts', () => {
    const renderer = new KeyboardRenderer()
    const pressed: number[] = []
    renderer.onPress = (midi) => pressed.push(midi)
    renderer.mount(document.createElement('div'), 1200)
    renderer.unmount()
    renderer.mount(document.createElement('div'), 1200)
    renderer.keyEls[60]!.dispatchEvent(pointer('pointerdown', 1))
    expect(pressed).toEqual([60])
  })

  it('replaces the key range cleanly', () => {
    const renderer = new KeyboardRenderer()
    const container = document.createElement('div')
    renderer.mount(container, 1180, FULL_RANGE)
    const oldKey = renderer.keyEls[21]!
    const pressed: number[] = []
    renderer.onPress = (midi) => pressed.push(midi)

    renderer.mount(container, 1180, { low: 48, high: 72 })

    expect(container.querySelectorAll('.key')).toHaveLength(25)
    expect(Object.keys(renderer.keyEls).map(Number)).toHaveLength(25)
    expect(Object.keys(renderer.geom).map(Number)).toHaveLength(25)
    expect(renderer.keyEls[21]).toBeUndefined()
    expect(renderer.geom[21]).toBeUndefined()
    expect(oldKey.isConnected).toBe(false)

    // the old element is detached, so it no longer sends presses
    oldKey.dispatchEvent(pointer('pointerdown', 1))
    expect(pressed).toEqual([])

    renderer.keyEls[60]!.dispatchEvent(pointer('pointerdown', 1))
    expect(pressed).toEqual([60])
  })

  it('tracks several fingers on one key', () => {
    const renderer = new KeyboardRenderer()
    renderer.mount(document.createElement('div'), 1200)
    const pressed: number[] = []
    renderer.onPress = (midi) => pressed.push(midi)
    const key = renderer.keyEls[64]!

    key.dispatchEvent(pointer('pointerdown', 1))
    key.dispatchEvent(pointer('pointerdown', 2))
    expect(pressed).toEqual([64])

    key.dispatchEvent(pointer('pointerup', 1))
    expect(renderer.manual.has(64)).toBe(true)

    key.dispatchEvent(pointer('pointercancel', 2))
    expect(renderer.manual.has(64)).toBe(false)
  })

  it('ignores a repeated pointerdown from the same pointer', () => {
    const renderer = new KeyboardRenderer()
    renderer.mount(document.createElement('div'), 1200)
    const pressed: number[] = []
    renderer.onPress = (midi) => pressed.push(midi)
    const key = renderer.keyEls[64]!
    key.dispatchEvent(pointer('pointerdown', 7))
    key.dispatchEvent(pointer('pointerdown', 7))
    key.dispatchEvent(pointer('pointerup', 7))
    expect(pressed).toEqual([64])
    expect(renderer.manual.has(64)).toBe(false)
  })
})

describe('KeyboardRenderer setActive', () => {
  it('updates only changed keys, even when the caller reuses its Set', () => {
    const renderer = new KeyboardRenderer()
    renderer.mount(document.createElement('div'), 1200)
    const active = new Set([60, 64])
    renderer.setActive(active)

    const toggles = new Map<number, ReturnType<typeof vi.spyOn>>()
    for (const [midi, el] of Object.entries(renderer.keyEls)) {
      toggles.set(Number(midi), vi.spyOn(el.classList, 'toggle'))
    }

    // the same Set object, changed in place
    active.delete(60)
    active.add(67)
    renderer.setActive(active)

    const touched = [...toggles.entries()]
      .filter(([, spy]) => spy.mock.calls.length > 0)
      .map(([midi]) => midi)
      .sort((a, b) => a - b)
    expect(touched).toEqual([60, 67])
    expect(toggles.get(60)!.mock.calls).toEqual([['on', false]])
    expect(toggles.get(67)!.mock.calls).toEqual([['on', true]])
    expect(renderer.keyEls[64]!.classList.contains('on')).toBe(true)
    expect(renderer.keyEls[67]!.classList.contains('on')).toBe(true)
    expect(renderer.keyEls[60]!.classList.contains('on')).toBe(false)
  })

  it('updates every active key on the first call after mounting', () => {
    const renderer = new KeyboardRenderer()
    renderer.mount(document.createElement('div'), 1200)
    renderer.setActive(new Set([60]))
    renderer.mount(document.createElement('div'), 1200)
    renderer.setActive(new Set([60]))
    expect(renderer.keyEls[60]!.classList.contains('on')).toBe(true)
  })
})
