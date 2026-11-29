import type { Mode } from '../../game/modes'
import type { OtherNotes, PracticeOption } from '../../game/practice'

export interface PracticeControlsProps {
  options: readonly PracticeOption[]
  selectedKey: string
  otherNotes: OtherNotes
  mode: Mode
  disabled: boolean
  onSelect: (key: string) => void
  onOtherNotes: (mode: OtherNotes) => void
}

export function PracticeControls({
  options,
  selectedKey,
  otherNotes,
  mode,
  disabled,
  onSelect,
  onOtherNotes,
}: PracticeControlsProps) {
  const waiting = mode === 'wait'
  return (
    <>
      {options.length > 1 && (
        <label className="field">
          Practise
          <select
            value={selectedKey}
            disabled={disabled}
            onChange={(e) => onSelect(e.target.value)}
          >
            {options.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {selectedKey !== 'all' && (
        <label className="field">
          Other notes
          <select
            value={otherNotes}
            onChange={(e) => onOtherNotes(e.target.value as OtherNotes)}
          >
            <option value="show">Show silently</option>
            <option value="hide">Hide</option>
            <option value="play" disabled={waiting}>
              {waiting ? 'Play along (Only available in Timed mode.)' : 'Play along'}
            </option>
          </select>
        </label>
      )}
      {otherNotes === 'play' && (
        <span className="field">
          Use headphones so the microphone does not hear these notes.
        </span>
      )}
    </>
  )
}
