import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface Passage {
  id: string
  text: string
  page?: number
  path?: string
  start_line?: number
  end_line?: number
  symbol?: string
}
export interface Embedder {
  model: string
  dimensions: number
  embed(texts: string[]): Promise<number[][]>
}
interface VectorIndex {
  model: string
  dimensions: number
  values: number[][]
}
function normalize(vector: number[], dimensions: number): number[] {
  if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite)) {
    throw new Error('Invalid embedding dimensions or values. The previous index has been kept.')
  }
  const norm = Math.hypot(...vector)
  if (!norm) throw new Error('The embedding model returned an empty vector.')
  return vector.map((value) => value / norm)
}

interface Snapshot {
  version: 1
  scope: string
  title: string
  kind: 'document' | 'code'
  fingerprint?: string
  passages: Passage[]
  vectors?: VectorIndex
}
const STOP = new Set('a an the is are was were be been to of in on for and or with this that it how what does do can i you please'.split(' '))
export function tokens(text: string): string[] {
  return (text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => !STOP.has(word))
}
export function fingerprint(pages: string[]): string {
  return createHash('sha256').update(JSON.stringify(pages)).digest('hex')
}
export function formatPassages(passages: Passage[]): string {
  return passages.map((p) => `${p.page ? `[p. ${p.page}]` : `[${p.path}:${p.start_line}-${p.end_line}] ${p.symbol ?? ''}`}\n${p.text}`).join('\n\n')
}

/** Atomic snapshots: a failed or concurrent rebuild never exposes a partial index. */
export class LocalIndex {
  constructor(private readonly directory: string, private readonly embedder?: Embedder) {}

  private file(scope: string): string {
    return join(this.directory, `${createHash('sha256').update(scope).digest('hex')}.json`)
  }

  async load(scope: string): Promise<Snapshot | null> {
    try {
      const saved = JSON.parse(await readFile(this.file(scope), 'utf8')) as Snapshot
      if (!saved || saved.version !== 1 || saved.scope !== scope || !Array.isArray(saved.passages) ||
        !saved.passages.every((p) => typeof p.text === 'string' && typeof p.id === 'string')) return null
      if (saved.vectors) {
        const { values, dimensions, model } = saved.vectors
        if (typeof model !== 'string' || !Number.isInteger(dimensions) || dimensions < 1 || dimensions > 4096 ||
          !Array.isArray(values) || values.length !== saved.passages.length ||
          !values.every((row) => Array.isArray(row) && row.length === dimensions && row.every(Number.isFinite))) return null
      }
      return saved
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async status(scope: string, expectedFingerprint?: string): Promise<{ indexed: boolean; passages: number; semantic?: boolean }> {
    const saved = await this.load(scope)
    const valid = saved && (!expectedFingerprint || saved.fingerprint === expectedFingerprint)
    return { indexed: Boolean(valid && saved.passages.length), passages: valid ? saved.passages.length : 0,
      ...(valid && saved.vectors ? { semantic: true } : {}) }
  }

  async replace(scope: string, title: string, kind: Snapshot['kind'], passages: Passage[],
    onProgress: (value: { done: number; total: number }) => void, contentFingerprint?: string): Promise<void> {
    if (!passages.length) throw new Error('No extractable text to index. Scanned PDFs need OCR first.')
    onProgress({ done: 0, total: passages.length })
    const snapshot: Snapshot = { version: 1, scope, title, kind, fingerprint: contentFingerprint, passages }
    if (this.embedder) {
      const values: number[][] = []
      for (let at = 0; at < passages.length; at += 16) {
        const batch = passages.slice(at, at + 16)
        const vectors = await this.embedder.embed(batch.map((p) =>
          kind === 'code' ? `${p.path ?? ''} › ${p.symbol ?? ''}\n${p.text}` : p.text))
        if (vectors.length !== batch.length) throw new Error('The embedding model returned an incomplete batch.')
        values.push(...vectors.map((v) => normalize(v, this.embedder!.dimensions)))
        onProgress({ done: values.length, total: passages.length })
      }
      snapshot.vectors = { model: this.embedder.model, dimensions: this.embedder.dimensions, values }
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const target = this.file(scope)
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 })
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true })
    }
    onProgress({ done: passages.length, total: passages.length })
  }

  async search(scope: string, query: string, limit = 6): Promise<Passage[]> {
    const saved = await this.load(scope)
    if (!saved) return []
    const terms = [...new Set(tokens(query))].slice(0, 128)
    if (!terms.length) return []
    const rows = saved.passages.map((passage) => {
      const words = tokens(`${passage.path ?? ''} ${passage.symbol ?? ''} ${passage.text}`)
      const counts = new Map<string, number>()
      for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
      return { passage, counts, length: words.length }
    })
    const average = rows.reduce((sum, row) => sum + row.length, 0) / Math.max(1, rows.length) || 1
    const frequencies = new Map(terms.map((term) => [term, rows.filter((row) => row.counts.has(term)).length]))
    const lexical = rows.map((row, index) => {
      let score = 0
      for (const term of terms) {
        const tf = row.counts.get(term) ?? 0
        const df = frequencies.get(term) ?? 0
        const idf = Math.log(1 + (rows.length - df + 0.5) / (df + 0.5))
        score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * row.length / average))
      }
      return { index, score }
    }).filter((row) => row.score > 0).sort((a, b) => b.score - a.score)

    const count = Math.max(1, Math.min(12, Number.isFinite(limit) ? Math.floor(limit) : 6))
    if (!saved.vectors) return lexical.slice(0, count).map((row) => saved.passages[row.index])
    if (!this.embedder || saved.vectors.model !== this.embedder.model ||
      saved.vectors.dimensions !== this.embedder.dimensions) {
      throw new Error('This index uses a different embedding model. Re-index this source before searching it.')
    }
    const [raw] = await this.embedder.embed([query])
    const vector = normalize(raw, saved.vectors.dimensions)
    const semantic = saved.vectors.values.map((value, index) => ({ index,
      score: value.reduce((sum, component, i) => sum + component * vector[i], 0),
    })).filter((row) => row.score >= 0.25).sort((a, b) => b.score - a.score)
    // Reciprocal-rank fusion combines meanings with exact code identifiers.
    const scores = new Map<number, number>()
    for (const ranking of [lexical, semantic]) {
      ranking.slice(0, 60).forEach(({ index }, rank) => {
        scores.set(index, (scores.get(index) ?? 0) + 1 / (60 + rank + 1))
      })
    }
    return [...scores].sort((a, b) => b[1] - a[1]).slice(0, count).map(([index]) => saved.passages[index])
  }

  async readPages(scope: string, start: number, end = start): Promise<Passage[]> {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start > 4) {
      throw new Error('Provide a page range of 1–5 pages, starting at page 1 or later.')
    }
    const saved = await this.load(scope)
    return saved?.passages.filter((p) => p.page !== undefined && p.page >= start && p.page <= end) ?? []
  }
}
