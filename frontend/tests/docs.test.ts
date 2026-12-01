// @vitest-environment node
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (file: string) => readFileSync(resolve(REPO, file), 'utf8')
const README = read('README.md')
const NOTES = read('NOTES.md')
const MANUAL = read('docs/MANUAL_QA.md')
const DOCS = ['README.md', 'NOTES.md', 'docs/MANUAL_QA.md']

/** Markdown with fenced code blocks removed, so example links are not checked. */
function prose(text: string): string {
  return text.replace(/^```[\s\S]*?^```/gm, '')
}

/** GitHub's heading anchor for a heading line's text. */
function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\- _]/gu, '')
    .replace(/ /g, '-')
}

function anchorsOf(file: string): Set<string> {
  const headings = prose(read(file)).matchAll(/^#{1,6}\s+(.+?)\s*$/gm)
  return new Set([...headings].map((m) => slug(m[1] ?? '')))
}

describe('documents the current app', () => {
  it('documents the current app', () => {
    for (const phrase of [
      'Wait mode',
      'loop',
      'Mic setup',
      'Web MIDI',
      'Draft',
      'Stopping use',
      'Remove Profile',
      'Certificate Trust Settings',
      'npm run test:replay',
    ]) {
      expect(README, phrase).toMatch(new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
    }
    expect(README).not.toMatch(/load from CDNs/i)
    expect(README).not.toMatch(/150 ms chunk/i)
    for (const file of DOCS) {
      expect(read(file), `${file} mentions 150 ms chunks`).not.toMatch(/150 ?ms (chunk|buffer)/i)
    }
    // Item 05 (provisional feedback) is in the app only if its module exists.
    if (existsSync(resolve(REPO, 'frontend/src/audio/expected-core.ts'))) {
      expect(README).toMatch(/provisional/i)
    } else {
      expect(README).not.toMatch(/provisional/i)
    }
  })
})

describe('local links', () => {
  it('has no broken local links', () => {
    const problems: string[] = []
    for (const file of DOCS) {
      const dir = dirname(resolve(REPO, file))
      for (const match of prose(read(file)).matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const raw = match[1] ?? ''
        if (/^(https?:|mailto:|#$)/.test(raw)) continue
        const [pathPart, anchor] = raw.split('#') as [string, string | undefined]
        const decoded = decodeURIComponent(pathPart)
        const target = decoded === '' ? resolve(REPO, file) : resolve(dir, decoded)
        const rel = relative(REPO, target)
        if (rel.startsWith('..') || isAbsolute(rel)) {
          problems.push(`${file}: ${raw} leaves the repository`)
          continue
        }
        if (!existsSync(target)) {
          problems.push(`${file}: ${raw} does not exist`)
          continue
        }
        if (anchor !== undefined && anchor !== '' && statSync(target).isFile()) {
          const anchors = anchorsOf(relative(REPO, target))
          if (!anchors.has(decodeURIComponent(anchor))) {
            problems.push(`${file}: ${raw} has no heading for #${anchor}`)
          }
        }
        // Keep realpath checks honest: a link must not point through a symlink out of the repo.
        if (existsSync(target) && !realpathSync(target).startsWith(REPO)) {
          problems.push(`${file}: ${raw} resolves outside the repository`)
        }
      }
    }
    expect(problems).toEqual([])
  })
})

describe('manual checks', () => {
  it('keeps manual checks incomplete', () => {
    const numbers = new Set<number>()
    const checklist = MANUAL.split(/^## Legacy parity/m)[0] ?? ''
    // A marker counts only if its section has a check box before the next marker or heading.
    for (const m of checklist.matchAll(/<!--\s*item:([\d\s]+?)\s*-->([\s\S]*?)(?=<!--\s*item:|^#{1,6}\s|$(?![\s\S]))/gm)) {
      if (!/^\s*[-*]\s+\[ \]/m.test(m[2] ?? '')) continue
      for (const n of (m[1] ?? '').trim().split(/\s+/)) numbers.add(Number(n))
    }
    const missing: number[] = []
    for (let i = 1; i <= 19; i++) if (!numbers.has(i)) missing.push(i)
    expect(missing, 'manual items with no check').toEqual([])
    expect(MANUAL).toMatch(/^#+\s*Legacy parity/m)
    expect(MANUAL).not.toMatch(/^\s*[-*]\s+\[[xX]\]/m)
    expect(MANUAL).toContain(
      'Keep legacy/ until every parity item is checked or the user accepts the difference.'
    )
  })
})

describe('model attribution', () => {
  it('includes model attribution', () => {
    expect(NOTES).toContain('Apache License 2.0')
    expect(NOTES).toContain('Spotify Basic Pitch')
    expect(NOTES).toContain('1.0.1')
    expect(NOTES).toContain('https://github.com/spotify/basic-pitch-ts')
  })
})
