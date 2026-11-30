import type { Measure } from '../../songs/types'

export interface LoopControlsProps {
  measures: readonly Measure[]
  first: number // measure index
  last: number
  enabled: boolean
  rampEnabled: boolean
  disabled: boolean
  error: string
  onChange: (first: number, last: number) => void
  onEnabled: (enabled: boolean) => void
  onRamp: (enabled: boolean) => void
}

// A repeated bar number is told apart by " (repeat)"; an empty number is shown as its bar position.
function barLabels(measures: readonly Measure[]): string[] {
  const seen = new Set<string>()
  return measures.map((measure, index) => {
    const base = measure.number === '' ? String(index + 1) : measure.number
    const label = seen.has(base) ? `${base} (repeat)` : base
    seen.add(base)
    return label
  })
}

export function LoopControls({
  measures,
  first,
  last,
  enabled,
  rampEnabled,
  disabled,
  error,
  onChange,
  onEnabled,
  onRamp,
}: LoopControlsProps) {
  if (measures.length === 0) return null
  const labels = barLabels(measures)
  // A pick that crosses the other end moves that end to the same bar.
  const setFirst = (value: number) => onChange(value, value > last ? value : last)
  const setLast = (value: number) => onChange(value < first ? value : first, value)
  return (
    <>
      <label className="field">
        From bar
        <select
          value={String(first)}
          disabled={disabled}
          onChange={(e) => setFirst(Number(e.target.value))}
        >
          {labels.map((label, index) => (
            <option key={index} value={String(index)}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        To bar
        <select
          value={String(last)}
          disabled={disabled}
          onChange={(e) => setLast(Number(e.target.value))}
        >
          {labels.map((label, index) => (
            <option key={index} value={String(index)}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn"
        aria-pressed={enabled}
        disabled={disabled}
        onClick={() => onEnabled(!enabled)}
      >
        Loop
      </button>
      <label className="check">
        <input
          type="checkbox"
          checked={rampEnabled}
          disabled={disabled}
          onChange={(e) => onRamp(e.target.checked)}
        />
        Speed up 5% after 3 clean passes
      </label>
      {error !== '' && <p role="alert">{error}</p>}
    </>
  )
}
