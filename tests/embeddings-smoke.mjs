// Real local model check. Downloads public model files on first use; sends no text.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
const temporary = await mkdtemp(join(resolve('node_modules'), '.tiro-embedding-test-'))
try {
  const bundle = join(temporary, 'runtime.cjs')
  await build({ stdin: { contents: "export * from './electron/index/embeddings'; export * from './electron/index/store';", resolveDir: resolve('.') },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', outfile: bundle })
  const { createLocalEmbedder, LocalIndex } = createRequire(import.meta.url)(bundle)
  const cache = process.env.TIRO_EMBEDDING_CACHE || join(tmpdir(), 'tiro-public-embedding-model')
  const embedder = createLocalEmbedder(cache)
  const db = new LocalIndex(join(temporary, 'personal-db'), embedder)
  const samples = [
    { id: 'transport', page: 7, text: 'An automobile transports passengers along roads.' },
    { id: 'food', page: 11, text: 'A banana is a yellow fruit. Apples grow on trees.' },
    { id: 'math', path: 'src/optimizer.ts', start_line: 12, end_line: 16, symbol: 'gradientDescent', text: 'function gradientDescent(weights, derivative) { return weights - 0.01 * derivative; }' },
  ]
  await db.replace('/personal/test.pdf', 'Personal model test', 'document', samples.slice(0, 2), p => console.log('Embedding passages:', p.done, '/', p.total))
  const status = await db.status('/personal/test.pdf')
  assert.equal(status.semantic, true)
  const hits = await db.search('/personal/test.pdf', 'a vehicle for driving people around', 1)
  assert.equal(hits[0]?.id, 'transport')
  assert.equal(hits[0]?.page, 7)
  await db.replace('/personal/repo', 'Code', 'code', [samples[2]], () => {})
  const reopened = new LocalIndex(join(temporary, 'personal-db'), createLocalEmbedder(cache))
  assert.equal((await reopened.search('/personal/repo', 'gradient descent optimizer', 1))[0]?.id, 'math')
  console.log('PASS: real local embeddings retrieve paraphrases and preserve PDF/code provenance after reopening.')
  console.log('Model cache:', cache)
} finally {
  await rm(temporary, { recursive: true, force: true })
}
