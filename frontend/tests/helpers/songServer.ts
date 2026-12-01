import { vi } from 'vitest'

interface Stored {
  id: string
  title: string
  kind: 'song' | 'musicxml'
  draft: boolean
  body: unknown // parsed JSON for a song; the raw upload for a score
}

const SCORE_TYPE = 'application/vnd.recordare.musicxml+xml'

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function pathOf(input: RequestInfo | URL): string {
  return String(input)
    .replace(/^https?:\/\/[^/]+/, '')
    .split('?')[0]
}

function titleOf(input: RequestInfo | URL): string {
  const match = String(input).match(/[?&]title=([^&]*)/)
  return match ? decodeURIComponent(match[1]) : ''
}

/**
 * An in-memory stand-in for the song library, so a test can exercise the real
 * client without a backend — and without leaving songs in the developer's
 * work/ folder.
 *
 * Returns null for anything that is not a song endpoint, so a test can route
 * the rest of the API itself.
 */
export function songServer() {
  const songs = new Map<string, Stored>()
  let next = 0

  return {
    titles(): string[] {
      return [...songs.values()].map((song) => song.title)
    },
    /** A generated score, as the server keeps one after a transcription. */
    addDraft(title: string, xml: string): void {
      const id = `song${++next}`
      songs.set(id, { id, title, kind: 'musicxml', draft: true, body: xml })
    },
    handle(input: RequestInfo | URL, init?: RequestInit): Response | null {
      const path = pathOf(input)
      if (!path.startsWith('/api/songs') && !path.startsWith('/api/scores')) return null

      if ((init?.method ?? 'GET') === 'POST') {
        const id = `song${++next}`
        if (path === '/api/scores') {
          songs.set(id, { id, title: titleOf(input), kind: 'musicxml', draft: false, body: init?.body })
        } else {
          songs.set(id, {
            id,
            title: titleOf(input),
            kind: 'song',
            draft: false,
            body: JSON.parse(String(init?.body)),
          })
        }
        return json({ id })
      }

      const prefix = '/api/songs/'
      if (path.startsWith(prefix)) {
        const found = songs.get(path.slice(prefix.length))
        if (!found) return json({ detail: 'Song not found' }, 404)
        return found.kind === 'musicxml'
          ? new Response(found.body as BodyInit, { headers: { 'Content-Type': SCORE_TYPE } })
          : json(found.body)
      }

      return json(
        [...songs.values()].map(({ id, title, kind, draft }) => ({
          id,
          title,
          created: null,
          kind,
          draft,
        }))
      )
    },
  }
}

/** Stubs fetch with a chain of handlers; the first non-null answer wins. */
export function stubFetch(...handlers: Array<(input: RequestInfo | URL, init?: RequestInit) => Response | null>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    // A jsdom Blob reads back as "[object Blob]" through Response, so handlers get its bytes.
    const seen = init?.body instanceof Blob ? { ...init, body: await init.body.arrayBuffer() } : init
    for (const handler of handlers) {
      const response = handler(input, seen)
      if (response) return response
    }
    return json({ detail: `unexpected request: ${String(input)}` }, 500)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
