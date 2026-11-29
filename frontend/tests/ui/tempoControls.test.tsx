import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TempoControls, type TempoControlsProps } from '../../src/ui/controls/TempoControls'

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
    render(<TempoControls {...props({ speed: 80 })} />)
    expect(screen.getByText('80%')).toBeTruthy()
    expect((screen.getByLabelText(/Speed/i) as HTMLInputElement).value).toBe('80')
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
