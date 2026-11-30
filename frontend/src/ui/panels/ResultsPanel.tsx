import { useEffect, useId, useState } from 'react'
import type { RunLog } from '../../game/engine'
import { summarizeRun, type BarResult } from '../../game/summary'
import type { Song } from '../../songs/types'
import type { PanelProps } from './types'
import './ResultsPanel.css'

/** A run that has ended, with the song it was played on. */
interface SavedRun {
  log: RunLog
  song: Song
}

/** Timing offsets smaller than this many milliseconds count as on the beat. */
const ON_BEAT_MS = 20

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many
}

function timingLine(median: number): string {
  const ms = Math.abs(median)
  if (ms < ON_BEAT_MS) return 'Timing: on the beat'
  return `Usually ${ms} ms ${median < 0 ? 'early' : 'late'}`
}

/**
 * Bar numbers can repeat in the played order, and a bar whose number appeared earlier is a repeat.
 * A bar with an empty number is named by its position, as the loop controls name it.
 */
function barLabel(bar: BarResult, song: Song): string {
  const base = (number: string, index: number) => (number === '' ? String(index + 1) : number)
  const own = base(bar.number, bar.index)
  const repeat = song.measures.some((m, i) => i < bar.index && base(m.number, i) === own)
  return repeat ? `${own} (repeat)` : own
}

function barLine(bar: BarResult, label: string): string {
  if (bar.total === 0) return `Bar ${label}: ${bar.extra} extra`
  const extra = bar.extra > 0 ? `, ${bar.extra} extra` : ''
  return `Bar ${label}: ${bar.correct} of ${bar.total} correct${extra}`
}

/** The result of the last run, for the song it was played on. */
export function ResultsPanel({ engine, song, running, practiseRange }: PanelProps) {
  const [saved, setSaved] = useState<SavedRun | null>(null)
  const headingId = useId()

  // Each run is saved with the song it was played on. A different song drops the old result.
  useEffect(() => {
    setSaved(null)
    if (!song) return
    return engine.onRunEnd((log) => setSaved({ log, song }))
  }, [engine, song])

  // The saved run is shown only for its own song, even before the effect above has cleared it.
  if (running || !saved || saved.song !== song) return null
  const { log } = saved
  if (log.entries.length === 0) return null

  const summary = summarizeRun(log, saved.song)
  const reliable = log.timingReliable
  const correct = summary.hit + (reliable ? 0 : summary.early + summary.late)
  const judged = summary.hit + summary.early + summary.late + summary.missed
  const accuracy =
    summary.accuracy === null
      ? 'Not enough notes to score'
      : `Accuracy ${Math.round(summary.accuracy * 100)}%`
  const calibrate = log.mode === 'timed' && !reliable

  return (
    <section className="results" aria-labelledby={headingId}>
      <h2 id={headingId} className="results__heading">
        {log.completed ? 'Results' : 'Practice so far'}
      </h2>
      <p role="status" className="results__summary">
        {accuracy}
      </p>
      <dl className="results__counts">
        <div>
          <dt>Correct</dt>
          <dd>{correct}</dd>
        </div>
        {reliable && (
          <div>
            <dt>Early</dt>
            <dd>{summary.early}</dd>
          </div>
        )}
        {reliable && (
          <div>
            <dt>Late</dt>
            <dd>{summary.late}</dd>
          </div>
        )}
        <div>
          <dt>Missed</dt>
          <dd>{summary.missed}</dd>
        </div>
        <div>
          <dt>Extra</dt>
          <dd>{summary.extra}</dd>
        </div>
      </dl>

      {reliable && summary.medianOffsetMs !== null && <p>{timingLine(summary.medianOffsetMs)}</p>}
      {calibrate && <p>Set up the microphone to see early and late notes.</p>}
      {summary.unknown > 0 && (
        <p>
          {`${summary.unknown} ${plural(summary.unknown, 'note', 'notes')} could not be checked because audio was skipped.`}
        </p>
      )}
      {summary.unsure > 0 && (
        <p>
          {`${summary.unsure} uncertain ${plural(summary.unsure, 'sound was', 'sounds were')} not counted.`}
        </p>
      )}

      {summary.weakBars.length > 0 ? (
        <ul className="results__list">
          {summary.weakBars.map((bar) => {
            const label = barLabel(bar, saved.song)
            return (
              <li key={bar.index} className="results__item">
                <span>{barLine(bar, label)}</span>
                <button
                  type="button"
                  className="results__practise"
                  onClick={() => practiseRange(bar.startBeat, bar.endBeat)}
                >
                  {`Practise bar ${label}`}
                </button>
              </li>
            )
          })}
        </ul>
      ) : (
        judged > 0 && <p>No weak bars in this run.</p>
      )}
    </section>
  )
}
