import type { VerovioToolkit } from 'verovio/esm'
import type createVerovioModule from 'verovio/wasm'

export interface ScoreEngraver {
  render(xml: string, zoom: number): string // one SVG
  destroy(): void
}

type VerovioModule = Awaited<ReturnType<typeof createVerovioModule>>

const FAILED = 'The score could not be displayed.'

// One shared wasm module; each engraver makes its own toolkit. Cleared on failure so a retry can load it again.
let modulePromise: Promise<VerovioModule> | null = null

function sharedModule(): Promise<VerovioModule> {
  modulePromise ??= import('verovio/wasm')
    .then(({ default: create }) => create())
    .catch((error: unknown) => {
      modulePromise = null
      throw error
    })
  return modulePromise
}

export async function createEngraver(): Promise<ScoreEngraver> {
  let toolkit: VerovioToolkit
  try {
    const [{ VerovioToolkit: Toolkit }, module] = await Promise.all([
      import('verovio/esm'),
      sharedModule(),
    ])
    toolkit = new Toolkit(module)
  } catch {
    throw new Error(FAILED)
  }
  let destroyed = false
  return {
    render(xml: string, zoom: number): string {
      if (destroyed) throw new Error(FAILED)
      try {
        toolkit.setOptions({
          breaks: 'none',
          adjustPageWidth: true,
          adjustPageHeight: true,
          header: 'none',
          footer: 'none',
          svgViewBox: false,
          scale: zoom,
        })
        // The engine returns numbers where its types say boolean, so test truthiness.
        if (!toolkit.loadData(xml) || toolkit.getPageCount() !== 1) {
          throw new Error(FAILED)
        }
        return toolkit.renderToSVG(1)
      } catch {
        throw new Error(FAILED)
      }
    },
    destroy(): void {
      if (destroyed) return
      destroyed = true
      toolkit.destroy()
    },
  }
}
