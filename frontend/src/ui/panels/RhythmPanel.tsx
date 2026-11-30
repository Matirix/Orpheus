import { useEffect, useId, useRef, useState } from 'react'
import { getRhythm, reanalyze, saveRhythm } from '../../api/rhythm'
import type { RhythmCorrections, RhythmInfo, RhythmNote } from '../../api/rhythm'
import { noteName } from '../../render/layout'
import type { PanelProps } from './types'
import './RhythmPanel.css'

const DEFAULTS: RhythmCorrections = { tempo_factor: 1, downbeat_shift: 0, meter: null, grid: 'auto', hands: {} }

const METERS: ReadonlyArray<readonly [number, number]> = [
  [2, 4],
  [3, 4],
  [4, 4],
  [5, 4],
  [6, 8],
  [9, 8],
  [12, 8],
]

const CONFIRM_TEXT = 'Download this song again and find its beats? Your transcription will not change.'
const RELOAD_FAILED_AFTER_SAVE = 'The fixes were saved, but the score did not reload. Select the song again.'
const RELOAD_FAILED_AFTER_ANALYSIS = 'The new beats were saved, but the score did not reload. Select the song again.'

type Meter = RhythmCorrections['meter']
type Loaded =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'failed'; message: string }
  | { kind: 'ready'; info: RhythmInfo }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.'
}

function copyOf(corrections: RhythmCorrections): RhythmCorrections {
  const { meter } = corrections
  return {
    tempo_factor: corrections.tempo_factor,
    downbeat_shift: corrections.downbeat_shift,
    meter: meter ? { numerator: meter.numerator, denominator: meter.denominator } : null,
    grid: corrections.grid,
    hands: { ...corrections.hands },
  }
}

/** Moves a note to its other hand. Moving it back restores the saved correction, or none. */
function toggleHand(
  draft: RhythmCorrections,
  note: RhythmNote,
  saved: RhythmCorrections['hands']
): RhythmCorrections {
  const hand = (draft.hands[note.id] ?? note.hand) === 'left' ? 'right' : 'left'
  const hands = { ...draft.hands }
  const savedHand = saved[note.id]
  if (hand !== note.hand) hands[note.id] = hand
  else if (savedHand) hands[note.id] = savedHand
  else delete hands[note.id]
  return { ...draft, hands }
}

function sameMeter(a: Meter, b: Meter): boolean {
  if (a === null || b === null) return a === b
  return a.numerator === b.numerator && a.denominator === b.denominator
}

function sameHands(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

function sameCorrections(a: RhythmCorrections, b: RhythmCorrections): boolean {
  return (
    a.tempo_factor === b.tempo_factor &&
    a.downbeat_shift === b.downbeat_shift &&
    sameMeter(a.meter, b.meter) &&
    a.grid === b.grid &&
    sameHands(a.hands, b.hands)
  )
}

/** Simple time counts the numerator; compound time (denominator 8) counts numerator / 3 dotted beats. */
function beatsPerBar(meter: { numerator: number; denominator: number }): number {
  return meter.denominator === 8 ? meter.numerator / 3 : meter.numerator
}

function meterKey(meter: Meter): string {
  return meter ? `${meter.numerator}/${meter.denominator}` : 'detect'
}

function meterOf(value: string): Meter {
  const found = METERS.find(([n, d]) => `${n}/${d}` === value)
  return found ? { numerator: found[0], denominator: found[1] } : null
}

function tempoOf(value: string): 0.5 | 1 | 2 {
  return value === '0.5' ? 0.5 : value === '2' ? 2 : 1
}

function gridOf(value: string): RhythmCorrections['grid'] {
  return value === 'straight' ? 'straight' : value === 'triplet' ? 'triplet' : 'auto'
}

/** A note's beat is quarter notes from the start of its bar, so the label is 1-based from there. */
function beatLabel(beat: number): string {
  return String(Number((beat + 1).toFixed(2)))
}

type SongRhythmProps = Pick<PanelProps, 'song' | 'running' | 'reloadSong'> & { songId: string }

/**
 * One song's rhythm panel. The parent keys it by song id, so each song gets a
 * fresh instance: a late result from an earlier song lands in an unmounted
 * instance and is dropped.
 */
function SongRhythm({ songId, song, running, reloadSong }: SongRhythmProps) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' })
  const [draft, setDraft] = useState<RhythmCorrections>(DEFAULTS)
  const [attempt, setAttempt] = useState(0)
  const [barIndex, setBarIndex] = useState(0)
  const [barText, setBarText] = useState<string | null>(null)
  const [busy, setBusy] = useState<'saving' | 'analysing' | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [analyseError, setAnalyseError] = useState<string | null>(null)
  const ids = useId()

  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // Loads only when not playing. If the song is selected while playing, the load waits for the stop.
  const requested = useRef('')
  useEffect(() => {
    const request = `${songId}:${attempt}`
    if (running || requested.current === request) return
    requested.current = request
    getRhythm(songId).then(
      (info) => {
        if (!alive.current) return
        if (info) {
          setDraft(copyOf(info.corrections))
          setLoaded({ kind: 'ready', info })
        } else {
          setLoaded({ kind: 'missing' })
        }
      },
      (error: unknown) => {
        if (alive.current) setLoaded({ kind: 'failed', message: messageOf(error) })
      }
    )
  }, [attempt, running, songId])

  if (loaded.kind === 'loading') {
    return running ? null : <p className="rhythm__muted">Loading the rhythm fixes...</p>
  }

  const info = loaded.kind === 'ready' ? loaded.info : null
  const locked = running || busy !== null
  const changed = info !== null && !sameCorrections(draft, info.corrections)

  async function apply() {
    setBusy('saving')
    setSaveError(null)
    setNotice(null)
    let saved: RhythmInfo
    try {
      saved = await saveRhythm(songId, draft)
    } catch (error) {
      if (alive.current) {
        setSaveError(messageOf(error))
        setBusy(null)
      }
      return
    }
    if (!alive.current) return
    setLoaded({ kind: 'ready', info: saved })
    setDraft(copyOf(saved.corrections))
    setBusy(null)
    try {
      await reloadSong()
    } catch {
      if (alive.current) setNotice(RELOAD_FAILED_AFTER_SAVE)
    }
  }

  async function analyse() {
    setConfirming(false)
    setNotice(null)
    setBusy('analysing')
    setAnalyseError(null)
    setProgress(null)
    try {
      await reanalyze(songId, (message) => {
        if (alive.current) setProgress(message)
      })
    } catch (error) {
      if (alive.current) {
        setAnalyseError(messageOf(error))
        setBusy(null)
      }
      return
    }
    if (!alive.current) return
    let next: Loaded
    try {
      const fresh = await getRhythm(songId)
      next = fresh ? { kind: 'ready', info: fresh } : { kind: 'missing' }
    } catch (error) {
      next = { kind: 'failed', message: messageOf(error) }
    }
    if (!alive.current) return
    setBusy(null)
    setProgress(null)
    setLoaded(next)
    if (next.kind === 'ready') setDraft(copyOf(next.info.corrections))
    if (next.kind === 'missing') setAnalyseError('The new beats could not be found.')
    try {
      await reloadSong()
    } catch {
      if (alive.current) setNotice(RELOAD_FAILED_AFTER_ANALYSIS)
    }
  }

  function analyseControls(label: string, blocked: boolean) {
    if (confirming) {
      return (
        <div className="rhythm__confirm">
          <p>{CONFIRM_TEXT}</p>
          <div className="rhythm__row">
            <button type="button" className="rhythm__button rhythm__button--primary" disabled={locked || blocked} onClick={() => void analyse()}>
              Confirm
            </button>
            <button type="button" className="rhythm__button" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
          {blocked && <p className="rhythm__muted">Apply or undo your fixes before analysing again.</p>}
        </div>
      )
    }
    return (
      <div className="rhythm__analyse">
        <button
          type="button"
          className="rhythm__button"
          disabled={running || busy !== null || blocked}
          onClick={() => setConfirming(true)}
        >
          {label}
        </button>
        {blocked && <p className="rhythm__muted">Apply or undo your fixes before analysing again.</p>}
      </div>
    )
  }

  const analysisOutput = (
    <>
      {busy === 'analysing' && <p role="status">{progress ?? 'Starting the analysis...'}</p>}
      {analyseError && <p role="alert">{analyseError}</p>}
    </>
  )

  if (loaded.kind === 'failed') {
    return (
      <section className="rhythm">
        <p role="alert">{loaded.message}</p>
        <button
          type="button"
          className="rhythm__button"
          disabled={running}
          onClick={() => {
            setLoaded({ kind: 'loading' })
            setAttempt((a) => a + 1)
          }}
        >
          Try again
        </button>
      </section>
    )
  }

  if (loaded.kind === 'missing') {
    if (song?.source !== 'transcription') return null
    return (
      <section className="rhythm">
        {running && <p className="rhythm__muted">Stop playing before changing the score.</p>}
        <p>No beats have been found for this song.</p>
        {analyseControls('Analyse rhythm', false)}
        {analysisOutput}
      </section>
    )
  }

  if (!info) return null
  // Until the server rebuilds the score, Detect is shown as 4/4, the server's fallback.
  const meter =
    draft.meter ?? (info.corrections.meter === null ? info.meter : { numerator: 4, denominator: 4 })
  const beats = beatsPerBar(meter)
  const compound = meter.denominator === 8
  const barCount = info.notes.reduce((max, note) => Math.max(max, note.bar + 1), 0)
  const bar = Math.min(barIndex, Math.max(barCount - 1, 0))
  const notesInBar = info.notes.filter((note) => note.bar === bar)

  return (
    <section className="rhythm">
      <details className="rhythm__details">
        <summary>Fix rhythm</summary>
        <div className="rhythm__body">
          <p>{`About ${Math.round(info.bpm)} BPM, ${info.meter.numerator}/${info.meter.denominator}`}</p>
          {!info.meter_confident && <p>Please check the time signature.</p>}
          {info.source === 'librosa' && <p>Bar lines are a guess because downbeats were not found.</p>}
          {running && <p className="rhythm__muted">Stop playing before changing the score.</p>}

          <div className="rhythm__row">
            <div className="rhythm__field">
              <label htmlFor={`${ids}-tempo`}>Tempo</label>
              <select
                id={`${ids}-tempo`}
                value={String(draft.tempo_factor)}
                disabled={locked}
                onChange={(e) => setDraft((d) => ({ ...d, tempo_factor: tempoOf(e.target.value) }))}
              >
                <option value="0.5">Half</option>
                <option value="1">Normal</option>
                <option value="2">Double</option>
              </select>
            </div>

            <div className="rhythm__field">
              <label htmlFor={`${ids}-meter`}>Time signature</label>
              <select
                id={`${ids}-meter`}
                value={meterKey(draft.meter)}
                disabled={locked}
                onChange={(e) => setDraft((d) => ({ ...d, meter: meterOf(e.target.value), downbeat_shift: 0 }))}
              >
                <option value="detect">Detect</option>
                {METERS.map(([n, d]) => (
                  <option key={`${n}/${d}`} value={`${n}/${d}`}>{`${n}/${d}`}</option>
                ))}
              </select>
            </div>

            <div className="rhythm__field">
              <label htmlFor={`${ids}-grid`}>Rhythm</label>
              <select
                id={`${ids}-grid`}
                value={draft.grid}
                disabled={locked || compound}
                onChange={(e) => setDraft((d) => ({ ...d, grid: gridOf(e.target.value) }))}
              >
                <option value="auto">Automatic</option>
                <option value="straight">Straight</option>
                <option value="triplet">Triplets</option>
              </select>
              {compound && <p className="rhythm__muted">Compound time already divides each beat into three.</p>}
            </div>
          </div>

          <div className="rhythm__row">
            <button
              type="button"
              className="rhythm__button"
              disabled={locked}
              onClick={() => setDraft((d) => ({ ...d, downbeat_shift: (d.downbeat_shift + 1) % beats }))}
            >
              Move bar line
            </button>
            <span>{`Bar line offset: ${draft.downbeat_shift} of ${beats} beats`}</span>
          </div>

          {barCount > 0 && (
            <div className="rhythm__hands">
              <h3 className="rhythm__heading">Hands</h3>
              <div className="rhythm__row">
                <button
                  type="button"
                  className="rhythm__button"
                  disabled={bar === 0}
                  onClick={() => {
                    setBarText(null)
                    setBarIndex(Math.max(0, bar - 1))
                  }}
                >
                  Previous bar
                </button>
                <div className="rhythm__field">
                  <label htmlFor={`${ids}-bar`}>Bar</label>
                  <input
                    id={`${ids}-bar`}
                    type="number"
                    min={1}
                    max={barCount}
                    value={barText ?? String(bar + 1)}
                    onBlur={() => setBarText(null)}
                    onChange={(e) => {
                      setBarText(e.target.value)
                      const typed = Number(e.target.value)
                      if (Number.isInteger(typed) && typed >= 1 && typed <= barCount) setBarIndex(typed - 1)
                    }}
                  />
                  <span>{`of ${barCount}`}</span>
                </div>
                <button
                  type="button"
                  className="rhythm__button"
                  disabled={bar >= barCount - 1}
                  onClick={() => {
                    setBarText(null)
                    setBarIndex(Math.min(barCount - 1, bar + 1))
                  }}
                >
                  Next bar
                </button>
              </div>
              <div className="rhythm__row">
                {notesInBar.length === 0 && <p className="rhythm__muted">No notes in this bar.</p>}
                {notesInBar.map((note) => {
                  const hand = draft.hands[note.id] ?? note.hand
                  return (
                    <button
                      key={note.id}
                      type="button"
                      className="rhythm__button"
                      disabled={locked}
                      onClick={() => setDraft((d) => toggleHand(d, note, info.corrections.hands))}
                    >
                      {`${noteName(note.midi)}, beat ${beatLabel(note.beat)}: ${hand} hand`}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="rhythm__row">
            <button
              type="button"
              className="rhythm__button rhythm__button--primary"
              disabled={!changed || locked}
              onClick={() => void apply()}
            >
              Apply
            </button>
            <button
              type="button"
              className="rhythm__button"
              disabled={!changed || locked}
              onClick={() => {
                setDraft(copyOf(info.corrections))
                setSaveError(null)
              }}
            >
              Undo changes
            </button>
            <button type="button" className="rhythm__button" disabled={locked} onClick={() => setDraft(copyOf(DEFAULTS))}>
              Reset fixes
            </button>
          </div>
          {saveError && <p role="alert">{saveError}</p>}

          {analyseControls('Analyse again', changed)}
          {analysisOutput}
        </div>
      </details>
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}

/** The rhythm fixes for the selected transcription. Shows nothing when no song is selected. */
export function RhythmPanel({ songId, song, running, reloadSong }: PanelProps) {
  if (songId === null) return null
  return <SongRhythm key={songId} songId={songId} song={song} running={running} reloadSong={reloadSong} />
}
