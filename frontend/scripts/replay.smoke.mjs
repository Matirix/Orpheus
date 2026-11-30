/**
 * Replays labelled piano audio through the real capture buffer, model, onset
 * tracker and judge in Chrome, and checks the results against the limits in
 * replay/scenarios.ts.
 *
 * Usage: npm run test:replay            (hardware WebGL)
 *        REPLAY_SOFTWARE=1 npm run test:replay   (SwiftShader WebGL)
 *        npm run test:replay -- --json  (JSON only, for other tools)
 * Needs Chrome/Chromium on PATH (or set CHROME_PATH).
 *
 * This is not run in CI: WebGL availability and speed differ between machines.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 5187
const SOFTWARE = process.env.REPLAY_SOFTWARE === '1'
const TIMEOUT_MS = (SOFTWARE ? 20 : 10) * 60 * 1000
const JSON_ONLY = process.argv.includes('--json')
const RECORDINGS_DIR = join(ROOT, 'replay', 'recordings')
const PAGE_URL = `http://localhost:${PORT}/replay/index.html`
const CHROME =
  process.env.CHROME_PATH ||
  [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((p) => existsSync(p))
const PERIODS_MS = [150, 300, 600, 1000, 1500]
const RATE_44_SCENARIOS = ['Single notes', 'Repeated notes']
const SCENARIO_ORDER = [
  'Single notes',
  'Quiet bass',
  'Repeated notes',
  'Legato scale',
  'Chords',
  'Pedal overlap',
  'Room noise',
  'Octave pairs',
  'Twelfth pairs',
  'Wrong notes',
  'Silence and noise',
]
const EXPECTED_SCENARIO_RUNS = (() => {
  const keys = []
  for (const name of SCENARIO_ORDER) {
    const rates = RATE_44_SCENARIOS.includes(name) ? [48000, 44100] : [48000]
    for (const rate of rates) {
      for (const period of PERIODS_MS) {
        for (const offset of [0, period / 2]) keys.push(`${name}|${rate}|${period}|${offset}`)
      }
    }
  }
  return keys
})()
const RECORDING_RUNS = PERIODS_MS.length * 2

const log = (...args) => {
  if (!JSON_ONLY) console.log(...args)
}
const warn = (...args) => {
  if (!JSON_ONLY) console.error(...args)
}

/** Private recordings: pairs of <name>.wav and <name>.json directly in the folder. Links are not followed. */
function findRecordings() {
  if (!existsSync(RECORDINGS_DIR)) return { pairs: [], problems: [] }
  if (lstatSync(RECORDINGS_DIR).isSymbolicLink()) {
    return { pairs: [], problems: ['replay/recordings is a symbolic link; it is not followed'] }
  }
  const entries = readdirSync(RECORDINGS_DIR, { withFileTypes: true })
  const files = new Map()
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      warn(`  skipped symbolic link ${entry.name}`)
      continue
    }
    if (!entry.isFile()) continue
    const dot = entry.name.lastIndexOf('.')
    if (dot <= 0) continue
    const base = entry.name.slice(0, dot)
    const ext = entry.name.slice(dot).toLowerCase()
    if (ext !== '.wav' && ext !== '.json') continue
    const names = files.get(base) ?? new Set()
    names.add(ext)
    files.set(base, names)
  }
  const pairs = []
  const problems = []
  for (const [base, exts] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    if (exts.has('.wav') && exts.has('.json')) {
      pairs.push({
        name: base,
        audioUrl: `/replay/recordings/${encodeURIComponent(base + '.wav')}`,
        labelsUrl: `/replay/recordings/${encodeURIComponent(base + '.json')}`,
      })
    } else {
      const missing = exts.has('.wav') ? base + '.json' : base + '.wav'
      problems.push(`${base}: missing ${missing}`)
    }
  }
  return { pairs, problems }
}

const isRunning = (child) => child !== null && child.exitCode === null && child.signalCode === null

let vite = null

/** Starts Vite. The child is stored in `vite` straight away, so cleanup can always stop it. */
function startVite() {
  const viteBin = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  vite = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: 'pipe',
  })
  const child = vite
  return new Promise((resolveStart, reject) => {
    const timer = setTimeout(() => reject(new Error('vite did not start in 30s')), 30000)
    child.stdout.on('data', (buf) => {
      if (String(buf).includes('Local:')) {
        clearTimeout(timer)
        resolveStart()
      }
    })
    child.on('exit', () => {
      clearTimeout(timer)
      reject(new Error(`vite exited early (is port ${PORT} free?)`))
    })
  })
}

function formatRow(cells, widths) {
  return cells.map((cell, i) => String(cell).padEnd(widths[i])).join('  ')
}

function printTable(results) {
  const headers = [
    'Scenario',
    'Rate',
    'Period',
    'Offset',
    'Exp',
    'Match',
    'Miss',
    'False',
    'Counted',
    'Recall',
    'Med ms',
    'P95 ms',
    'Skip s',
    'Hits',
    'Result',
  ]
  const rows = results.map((r) => [
    r.name,
    r.rate,
    `${r.periodMs}`,
    `${r.offsetMs.toFixed(0)}`,
    r.metrics.expected,
    r.metrics.matched,
    r.metrics.missed,
    r.metrics.falseNotes,
    r.counted,
    r.metrics.recall.toFixed(2),
    r.metrics.medianErrorMs === null ? '-' : r.metrics.medianErrorMs.toFixed(1),
    r.metrics.p95ErrorMs === null ? '-' : r.metrics.p95ErrorMs.toFixed(1),
    r.skippedSeconds.toFixed(2),
    r.hits === null ? '-' : r.hits,
    r.pass === null ? 'not judged' : r.known ? 'known issue' : r.pass ? 'pass' : 'FAIL',
  ])
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => String(row[i]).length))
  )
  log(formatRow(headers, widths))
  for (const row of rows) log(formatRow(row, widths))
}

// Problems that are not already a failed run: missing results, failed checks, errors.
const problems = []
const fail = (message) => problems.push(message)

const found = findRecordings()
if (found.problems.length) {
  if (JSON_ONLY) {
    console.log(JSON.stringify({ error: 'incomplete recording pair', problems: found.problems }, null, 2))
  } else {
    for (const problem of found.problems) warn(`  FAIL recording pair incomplete: ${problem}`)
    warn('replay FAILED: fix or remove the incomplete recording files')
  }
  process.exit(1)
}
const recordings = found.pairs

if (!CHROME) {
  warn('replay: no Chrome binary found (set CHROME_PATH)')
  process.exit(2)
}

const runId = randomUUID()
let browser = null
let launching = null
let interrupted = false
let cleanupPromise = null

/**
 * Stops Vite first, then Chrome, and waits for both. Puppeteer's own signal
 * handlers are off, so Ctrl-C only reaches this script. One shared promise, so a
 * second call waits for the first to finish.
 */
function cleanup() {
  cleanupPromise ??= (async () => {
    if (isRunning(vite)) {
      const exited = new Promise((r) => vite.once('exit', r))
      vite.kill('SIGTERM')
      await exited
    }
    // Chrome may still be starting; wait for it, then close it.
    const started = launching ? await launching.catch(() => null) : browser
    await started?.close().catch(() => {})
  })()
  return cleanupPromise
}

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
]) {
  process.on(signal, () => {
    interrupted = true
    cleanup().finally(() => process.exit(code))
  })
}

const pageErrors = []
let lastProgress = ''
const summary = { backend: '', renderer: '', note: '', results: [], execution: null, error: null }

try {
  await startVite()
  if (interrupted) throw new Error('interrupted')
  launching = puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    // Puppeteer's own signal handlers would exit before Vite is stopped.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
      ...(SOFTWARE
        ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
        : ['--ignore-gpu-blocklist']),
    ],
  })
  browser = await launching
  if (interrupted) throw new Error('interrupted')
  const page = await browser.newPage()
  page.on('pageerror', (e) => pageErrors.push(e.message))
  // A crashed tab emits no pageerror, so record the crash too.
  page.on('error', (e) => pageErrors.push(`page crashed: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'info' && m.text().startsWith('replay:')) lastProgress = m.text()
    // Console errors are only logged: the browser also reports 404s for favicons and other files.
    if (m.type() === 'error') warn(`  page console: ${m.text().slice(0, 200)}`)
  })
  page.on('close', () => pageErrors.push('page closed'))

  // The config is set before any page script runs, and carries the run id so a
  // result from an older page cannot be read as this run's result.
  await page.evaluateOnNewDocument(
    (config) => {
      window.__replayConfig = config
    },
    { runId, software: SOFTWARE, recordings }
  )
  await page.goto(PAGE_URL, { waitUntil: 'load', timeout: 30000 })
  // Poll rather than waitForFunction: a long-running page task otherwise fails the wait.
  const deadline = Date.now() + TIMEOUT_MS
  for (;;) {
    const state = await page.evaluate(() => ({
      runId: window.__orpheusReplay?.runId ?? null,
      done: window.__orpheusReplay?.done === true,
    }))
    if (state.runId === runId && state.done) break
    if (Date.now() > deadline) throw new Error(`timed out after ${TIMEOUT_MS / 60000} minutes`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000))
  }
  const output = await page.evaluate(() => window.__orpheusReplay)
  summary.backend = output.backend
  summary.renderer = output.renderer
  summary.note = output.note
  summary.results = output.results
  summary.execution = output.execution
  summary.error = output.error

  if (output.backend !== 'webgl') fail(`backend is ${output.backend}, not webgl`)
  if (!SOFTWARE && /swiftshader/i.test(output.renderer)) {
    warn('  WARNING: hardware WebGL was not available; the renderer is SwiftShader.')
  }
  if (summary.error) fail(summary.error)
  if (lastProgress && pageErrors.length === 0) log(`  last progress: ${lastProgress}`)
  if (pageErrors.length) fail(pageErrors.join(' | '))

  // Every expected run must be present exactly once, so a partial result list cannot pass.
  const keys = output.results
    .filter((r) => r.kind === 'scenario')
    .map((r) => `${r.name}|${r.rate}|${r.periodMs}|${r.offsetMs}`)
  const expected = new Set(EXPECTED_SCENARIO_RUNS)
  const unexpected = keys.filter((key) => !expected.has(key))
  const missing = EXPECTED_SCENARIO_RUNS.filter((key) => !keys.includes(key))
  if (keys.length !== EXPECTED_SCENARIO_RUNS.length || new Set(keys).size !== keys.length) {
    fail(`expected ${EXPECTED_SCENARIO_RUNS.length} different scenario runs, got ${keys.length}`)
  }
  if (missing.length) fail(`missing scenario run ${missing[0]}`)
  if (unexpected.length) fail(`unexpected scenario run ${unexpected[0]}`)
  for (const recording of recordings) {
    const count = output.results.filter((r) => r.kind === 'recording' && r.name === recording.name).length
    if (count !== RECORDING_RUNS) fail(`recording ${recording.name}: ${count} results, expected ${RECORDING_RUNS}`)
  }
  if (!output.execution) {
    fail('the memory check did not run')
  } else {
    const e = output.execution
    if (e.passes !== 200 || e.modelCalls !== 200) {
      fail(`memory check: ${e.passes} passes and ${e.modelCalls} model calls; expected 200 and 200`)
    }
    if (e.tensorDelta !== 0) fail(`memory check: ${e.tensorDelta} tensor change; expected 0`)
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err))
} finally {
  await cleanup()
}

if (interrupted) process.exit(130)

const scenarioResults = summary.results
  .filter((r) => r.kind === 'scenario')
  .sort(
    (a, b) =>
      SCENARIO_ORDER.indexOf(a.name) - SCENARIO_ORDER.indexOf(b.name) ||
      a.rate - b.rate ||
      a.periodMs - b.periodMs ||
      a.offsetMs - b.offsetMs
  )
// Known issues: one run that is known to fail. It is reported as a known issue only while it
// fails in exactly the recorded way. If it passes, or fails differently, the run fails.
// Remove the entry here and its line in NOTES.md "Known issues" when the issue is fixed.
const KNOWN_ISSUES = [
  {
    name: 'Legato scale',
    rate: 48000,
    periodMs: 1000,
    offsetMs: 0,
    reasons: ['4 counted false notes; the limit is 3'],
    message:
      'Legato scale 48000 Hz, 1000 ms, offset 0: 4 counted false notes, limit 3 (known issue; see NOTES.md "Known issues")',
  },
]
const knownIssueOf = (r) =>
  KNOWN_ISSUES.find(
    (k) => k.name === r.name && k.rate === r.rate && k.periodMs === r.periodMs && k.offsetMs === r.offsetMs
  )
let knownCount = 0
for (const r of scenarioResults) {
  const known = knownIssueOf(r)
  if (!known) continue
  if (r.pass === true) {
    problems.push(`${known.message}: now passes; remove this known issue and its NOTES entry`)
  } else if (r.pass === false && JSON.stringify(r.reasons) === JSON.stringify(known.reasons)) {
    r.known = true
    knownCount++
  }
}
const recordingResults = summary.results.filter((r) => r.kind === 'recording')
const failed = scenarioResults.filter((r) => r.pass === false && !r.known)
const failedRecordings = recordingResults.filter((r) => r.pass === false)
const skipped = summary.results.reduce((sum, r) => sum + r.skippedSeconds, 0)
const ordered = [...scenarioResults.filter((r) => r.pass !== false || r.known), ...failed]
const failures = failed.length + failedRecordings.length + problems.length

if (JSON_ONLY) {
  console.log(
    JSON.stringify(
      {
        backend: summary.backend,
        renderer: summary.renderer,
        note: summary.note,
        execution: summary.execution,
        skippedSeconds: skipped,
        problems,
        failed: failures,
        results: summary.results,
      },
      null,
      2
    )
  )
} else {
  log(`Backend: ${summary.backend || '(none)'}   renderer: ${summary.renderer || '(none)'}`)
  if (ordered.length) printTable(ordered)
  if (recordingResults.length) {
    log('\nPrivate recordings (no pass limit yet):')
    printTable(recordingResults)
  } else {
    log('\nNo private recordings were tested.')
  }
  if (summary.execution) {
    const e = summary.execution
    log(`\nMemory: ${e.passes} passes, ${e.modelCalls} model calls, ${e.tensorDelta} tensor change.`)
  }
  log(`Total skipped audio: ${skipped.toFixed(2)} s`)
  log(`\n${summary.note}`)
  for (const problem of problems) warn(`  FAIL ${problem}`)
  for (const r of scenarioResults.filter((r) => r.known)) {
    log(`\nKnown issue (still failing as recorded): ${knownIssueOf(r).message}`)
  }
  if (failures === 0) log(`replay: PASS (${knownCount} known issue(s) still failing as recorded)`)
  else warn(`replay: FAIL (${failures} failed run(s) or check(s))`)
}

process.exit(failures === 0 ? 0 : 1)
