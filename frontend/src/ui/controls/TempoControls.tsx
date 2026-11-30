import { useEffect, useRef } from 'react'
import type { MetronomeMode } from '../../game/metronome'
import type { Mode } from '../../game/modes'

export interface TempoControlsProps {
  speed: number
  bpm: number
  bpmTrusted: boolean
  metronome: MetronomeMode
  mode: Mode
  disabled: boolean
  lampRef: (el: HTMLElement | null) => void
  onSpeed: (percent: number) => void
  onMetronome: (mode: MetronomeMode) => void
}

const PRESETS = [50, 75, 100]

export function TempoControls({
  speed,
  bpm,
  bpmTrusted,
  metronome,
  mode,
  disabled,
  lampRef,
  onSpeed,
  onMetronome,
}: TempoControlsProps) {
  const lamp = useRef<HTMLSpanElement>(null)
  // The parent drives the beat light; a ref callback would re-run on every render.
  useEffect(() => {
    lampRef(lamp.current)
    return () => lampRef(null)
  }, [lampRef])

  const waiting = mode === 'wait'
  return (
    <>
      <label className="field">
        Speed
        <input
          type="range"
          min={25}
          max={100}
          step={5}
          value={speed}
          disabled={disabled}
          onChange={(e) => onSpeed(Number(e.target.value))}
        />
      </label>
      <output>{speed}%</output>
      {PRESETS.map((preset) => (
        <button
          key={preset}
          type="button"
          className="btn"
          aria-pressed={speed === preset}
          disabled={disabled}
          onClick={() => onSpeed(preset)}
        >
          {preset}%
        </button>
      ))}
      {bpmTrusted ? (
        <span>{`${Math.floor((bpm * speed) / 100 + 0.5)} BPM`}</span>
      ) : (
        <span>Original tempo unknown</span>
      )}
      <span className="beat-lamp" ref={lamp} aria-hidden="true" />
      <label className="field">
        Metronome
        <select
          value={metronome}
          disabled={waiting}
          onChange={(e) => onMetronome(e.target.value as MetronomeMode)}
        >
          <option value="off">Off</option>
          <option value="visual">Beat light</option>
          <option value="click">Beat light and click</option>
        </select>
      </label>
      {waiting && (
        <>
          <span className="field">
            The metronome is available in Timed mode and Listen.
          </span>
          <span className="field">It still works in Listen when Wait mode is selected.</span>
        </>
      )}
      {metronome === 'click' && (
        <span className="field">
          Use headphones so the microphone does not hear the click.
        </span>
      )}
    </>
  )
}
