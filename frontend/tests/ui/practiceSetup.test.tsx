import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Orpheus } from '../../src/ui/Orpheus'
import { readSetup, saveSetup } from '../../src/ui/practice-setup'
import { songServer, stubFetch } from '../helpers/songServer'

const defaults = { first: 0, last: 3, loop: false, ramp: false, speed: 100 }

beforeEach(() => {
  window.localStorage.clear()
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as unknown as HTMLCanvasElement['getContext']
  stubFetch(songServer().handle)
})

describe('practice setup', () => {
  it('ignores damaged or out-of-range values', () => {
    window.localStorage.setItem('orpheus.practice.v1', 'not json')
    expect(readSetup('a', 8)).toEqual(defaults)
    window.localStorage.setItem('orpheus.practice.v1', 'null')
    expect(readSetup('a', 8)).toEqual(defaults)
    saveSetup('a', { first: 5, last: 7, loop: true, ramp: false, speed: 60 })
    expect(readSetup('a', 4)).toEqual({ ...defaults, speed: 60 })
  })

  it('brings back the loop and speed of each song', async () => {
    const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement
    const loop = () => screen.getByRole('button', { name: 'Loop' })
    const pick = (label: string | RegExp, value: string) =>
      fireEvent.change(field(label), { target: { value } })
    const first = render(<Orpheus />)
    const song = field('Song').value

    pick(/From bar/, '1')
    fireEvent.click(loop())
    pick(/^Speed$/, '60')
    // The speed shows on the bar while Settings is closed.
    expect(screen.getByText('Settings (speed 60%)')).toBeTruthy()

    // Another song starts fresh, including the speed shown.
    pick('Song', 'builtin:Twinkle Twinkle')
    await waitFor(() => expect(field(/From bar/).value).toBe('0'))
    expect(field(/^Speed$/).value).toBe('100')

    pick('Song', song)
    await waitFor(() => expect(field(/From bar/).value).toBe('1'))
    expect(field(/^Speed$/).value).toBe('60')
    expect(loop()).toHaveAttribute('aria-pressed', 'true')

    // And after a reload.
    first.unmount()
    render(<Orpheus />)
    expect(field(/From bar/).value).toBe('1')
    expect(field(/^Speed$/).value).toBe('60')
    expect(loop()).toHaveAttribute('aria-pressed', 'true')
  })
})
