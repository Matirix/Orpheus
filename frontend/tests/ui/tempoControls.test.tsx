import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TempoControls, type TempoControlsProps } from '../../src/ui/controls/TempoControls'

const CSS = join(process.cwd(), 'src/ui/Orpheus.css')

/** The declarations of the rules whose selector list names `selector` exactly. */
function rule(css: string, selector: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const [, selectors = '', body = ''] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').map((s) => s.trim()).includes(selector)) continue
    for (const decl of body.split(';')) {
      const colon = decl.indexOf(':')
      if (colon > 0) found[decl.slice(0, colon).trim()] = decl.slice(colon + 1).trim()
    }
  }
  return found
}

function props(overrides: Partial<TempoControlsProps> = {}): TempoControlsProps {
  return {
    speed: 100,
    bpm: 90,
    bpmTrusted: true,
    metronome: 'off',
    mode: 'timed',
    disabled: false,
    lampRef: vi.fn(),
    onSpeed: vi.fn(),
    onMetronome: vi.fn(),
    ...overrides,
  }
}

describe('tempo controls', () => {
  afterEach(() => {
    cleanup()
  })

  it('shows speed without inventing a tempo', () => {
    // 1. Known tempo: 75% of 90 is 67.5, rounded half up to 68.
    const known = render(<TempoControls {...props({ speed: 75, bpm: 90, bpmTrusted: true })} />)
    expect(screen.getByText('68 BPM')).toBeTruthy()
    expect(screen.getByRole('button', { name: '75%' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '50%' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: '100%' }).getAttribute('aria-pressed')).toBe('false')
    known.unmount()

    // 2. Unknown tempo: no BPM number at all.
    render(<TempoControls {...props({ speed: 75, bpmTrusted: false })} />)
    expect(screen.queryByText(/BPM/)).toBeNull()
    expect(screen.getByText('Original tempo unknown')).toBeTruthy()
    cleanup()

    // 3. A ramp speed between steps is shown as is.
    render(<TempoControls {...props({ speed: 52 })} />)
    expect(screen.getByText('52%')).toBeTruthy()
    cleanup()

    // 4. Wait mode: the metronome is disabled and both lines show.
    render(<TempoControls {...props({ mode: 'wait' })} />)
    expect((screen.getByLabelText(/Metronome/i) as HTMLSelectElement).disabled).toBe(true)
    expect(
      screen.getByText('The metronome is available in Timed mode and Listen.'),
    ).toBeTruthy()
    expect(
      screen.getByText('It still works in Listen when Wait mode is selected.'),
    ).toBeTruthy()
    cleanup()

    // 5. Click metronome asks for headphones.
    render(<TempoControls {...props({ metronome: 'click' })} />)
    expect(
      screen.getByText('Use headphones so the microphone does not hear the click.'),
    ).toBeTruthy()
  })

  it('changes speed directly', () => {
    const onSpeed = vi.fn()
    const onMetronome = vi.fn()
    render(<TempoControls {...props({ speed: 75, onSpeed, onMetronome })} />)

    fireEvent.change(screen.getByLabelText(/Speed/i), { target: { value: '60' } })
    expect(onSpeed).toHaveBeenCalledTimes(1)
    expect(onSpeed).toHaveBeenCalledWith(60)

    fireEvent.click(screen.getByRole('button', { name: '50%' }))
    expect(onSpeed).toHaveBeenCalledTimes(2)
    expect(onSpeed).toHaveBeenLastCalledWith(50)

    fireEvent.change(screen.getByLabelText(/Metronome/i), { target: { value: 'visual' } })
    expect(onMetronome).toHaveBeenCalledTimes(1)
    expect(onMetronome).toHaveBeenCalledWith('visual')
  })

  it('disables speed controls when disabled', () => {
    render(<TempoControls {...props({ disabled: true })} />)
    expect((screen.getByLabelText(/Speed/i) as HTMLInputElement).disabled).toBe(true)
    for (const name of ['50%', '75%', '100%']) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true)
    }
  })

  it('styles the beat light without moving the layout', () => {
    const css = readFileSync(CSS, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const base = rule(css, '.beat-lamp')
    const on = rule(css, ".beat-lamp[data-on='true']")
    const accent = rule(css, ".beat-lamp[data-on='true'][data-accent='true']")
    const pressed = rule(css, ".btn[aria-pressed='true']")

    // A fixed size, and an outline so the off lamp is still visible.
    expect(base).toHaveProperty('width')
    expect(base).toHaveProperty('height')
    expect(base.outline ?? '').not.toBe('')
    expect(base.outline).not.toBe('none')
    // On changes the fill and the outline, not only the colour.
    expect(on).toHaveProperty('background')
    expect(on).toHaveProperty('outline')
    // Accent is larger, by transform or shadow.
    expect(accent.transform ?? accent['box-shadow']).toBeDefined()
    // On and accent never resize the lamp, and nothing animates.
    for (const style of [on, accent]) {
      for (const prop of ['width', 'height', 'margin', 'border-width']) {
        expect(style).not.toHaveProperty(prop)
      }
    }
    for (const style of [base, on, accent]) {
      expect(style).not.toHaveProperty('transition')
      expect(style).not.toHaveProperty('animation')
    }
    // A pressed button differs by more than colour.
    expect(pressed['box-shadow'] ?? '').toMatch(/inset/)

    render(<TempoControls {...props()} />)
    for (const name of ['50%', '75%', '100%']) {
      expect(screen.getByRole('button', { name })).toHaveClass('btn')
    }
  })

  it('places the beat light outside the accessibility tree and reports it to the parent', () => {
    const lampRef = vi.fn()
    const { container, unmount } = render(<TempoControls {...props({ lampRef })} />)
    const lamp = container.querySelector('.beat-lamp')
    expect(lamp).not.toBeNull()
    expect(lamp?.getAttribute('aria-hidden')).toBe('true')
    expect(lampRef).toHaveBeenLastCalledWith(lamp)

    unmount()
    expect(lampRef).toHaveBeenLastCalledWith(null)
  })
})
