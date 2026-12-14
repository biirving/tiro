import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { build } from 'esbuild'

const temporary = await mkdtemp(join(tmpdir(), 'tiro-index-test-'))
const output = join(temporary, 'bundle.cjs')
await build({
  stdin: { contents: `export * from './electron/index/store'; export * from './electron/index/local';
    export * from './electron/index/chunks'; export * from './electron/index/context';
    export * from './electron/tools/registry'; export * from './electron/docs';
    export { documentBlock } from './electron/providers/prompts';`, resolveDir: resolve('.') },
  bundle: true, platform: 'node', format: 'cjs', outfile: output,
  plugins: [{ name: 'isolated-electron', setup(builder) {
    builder.onResolve({ filter: /\/embeddings$/ }, () => ({ path: 'embedder', namespace: 'test-embedder' }))
    builder.onLoad({ filter: /.*/, namespace: 'test-embedder' }, () => ({ contents:
      `export const createLocalEmbedder = () => ({ model: 'test', dimensions: 3,
        embed: async (texts) => texts.map(text => /gradient|descent/i.test(text) ? [1,0,0] : /cache/i.test(text) ? [0,1,0] : [0,0,1]) });` }))
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'test' }))
    builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents:
      `export const app = { getPath: () => ${JSON.stringify(temporary)} }; export const safeStorage = {};` }))
  } }],
})
const { LocalIndex, fingerprint, formatPassages, chunkDocument, chunkCode, toolsFor, putDoc,
  indexPassages, indexedScope, retrievalContext, withAttachments, documentBlock } = createRequire(import.meta.url)(output)
const noop = () => {}
try {
  await test('persistent PDF search retains page provenance and replaces atomically', async () => {
    const directory = join(temporary, 'persistence')
    const store = new LocalIndex(directory)
    const passages = chunkDocument(['Gradient descent minimizes a differentiable objective.', 'Bananas grow on plants.'])
      .map((p, n) => ({ ...p, id: String(n) }))
    const progress = []
    await store.replace('/paper.pdf', 'Paper', 'document', passages, (p) => progress.push(p), 'v1')
    const reopened = new LocalIndex(directory)
    assert.deepEqual(await reopened.status('/paper.pdf', 'v1'), { indexed: true, passages: 2 })
    assert.equal((await reopened.status('/paper.pdf', 'v2')).indexed, false)
    assert.equal((await reopened.search('/paper.pdf', 'gradient descent'))[0].page, 1)
    assert.match(formatPassages(await reopened.readPages('/paper.pdf', 2)), /\[p\. 2\]/)
    assert.equal((await reopened.search('/other.pdf', 'gradient')).length, 0)
    await assert.rejects(store.replace('/paper.pdf', 'Paper', 'document', [], noop))
    assert.equal((await reopened.status('/paper.pdf')).passages, 2)
    await store.replace('/paper.pdf', 'Paper', 'document', [{ id: 'new', page: 3, text: 'Newton curvature' }], noop)
    assert.equal((await reopened.search('/paper.pdf', 'gradient')).length, 0)
    assert.equal((await reopened.status('/paper.pdf')).passages, 1)
    assert.deepEqual(progress, [{ done: 0, total: 2 }, { done: 2, total: 2 }])
    await assert.rejects(reopened.readPages('/paper.pdf', 0))
    await assert.rejects(reopened.readPages('/paper.pdf', 1, 8))
    const [file] = await readdir(directory)
    await writeFile(join(directory, file), '{broken')
    assert.equal((await reopened.status('/paper.pdf')).indexed, false)
  })
  await test('code search splits identifiers and preserves path and line citations', async () => {
    const store = new LocalIndex(join(temporary, 'code'))
    await store.replace('/repo', 'Repo', 'code', [
      { id: '1', path: 'src/cache.ts', start_line: 20, end_line: 24, symbol: 'invalidateCache', text: 'function invalidateCache() { cache.clear() }' },
      { id: '2', path: 'src/math.ts', start_line: 1, end_line: 2, text: 'function add(a, b) { return a + b }' },
    ], noop)
    const matches = await store.search('/repo', 'invalidate cache')
    assert.equal(matches[0].path, 'src/cache.ts')
    assert.match(formatPassages(matches), /src\/cache.ts:20-24/)
    assert.deepEqual(await store.search('/repo', 'the and is'), [])
    const chunks = chunkCode([{ path: 'a.ts', lines: Array.from({ length: 200 }, (_, i) => `line${i + 1}`) }],
      new Map([['a.ts', [{ name: 'lateDeclaration', line: 190 }]]]))
    assert.match(chunks.map((p) => p.text).join('\n'), /line189/)
  })
  await test('retrieval is scoped, survives reopening, and omits full PDF only when indexed', async () => {
    const pages = ['Gradient descent follows the negative derivative.', 'SECRET_UNRELATED_FULL_TEXT']
    const doc = putDoc({ docId: '/active.pdf', title: 'Active', pages })
    const request = { docId: doc.id, question: 'gradient descent', mode: 'chat', history: [], useIndex: true }
    assert.equal((await toolsFor(request)).specs.length, 0)
    assert.equal(await indexPassages(doc.id, doc.title, 'document', chunkDocument(pages).map((p, i) => ({ ...p, id: String(i) })), noop), null)
    assert.equal((await indexedScope(doc.id)).indexed, true)
    const bundle = await toolsFor(request)
    assert.deepEqual(bundle.specs.map((s) => s.name), ['doc_search', 'doc_read_pages'])
    assert.match(await bundle.run('doc_search', { query: 'gradient', scope_id: '/other.pdf' }), /negative derivative/)
    assert.match(await bundle.run('doc_index', {}), /Unknown tool/)
    const context = await retrievalContext(doc, request, bundle)
    assert.match(context.text, /\[p\. 1\]/)
    assert.doesNotMatch(context.text, /SECRET_UNRELATED_FULL_TEXT/)
    assert.equal(context.pages.length, 2)
    const plain = await toolsFor({ ...request, useIndex: false })
    assert.equal(await retrievalContext(doc, request, plain), doc)
    putDoc({ docId: doc.id, title: doc.title, pages: ['Changed content'] })
    assert.equal((await toolsFor(request)).documentIndexed, false)
    assert.equal((await indexedScope(doc.id)).indexed, false)
    assert.notEqual(fingerprint(pages), fingerprint(['changed']))
  })
  await test('repo-only retrieval preserves the unindexed PDF context', async () => {
    const doc = putDoc({ docId: '/plain.pdf', title: 'Plain', pages: ['Full PDF must remain.'] })
    await indexPassages('/repo2', 'Repo', 'code', [{ id: 'c', path: 'cache.ts', start_line: 1, end_line: 2, text: 'invalidate cache' }], noop)
    const request = { docId: doc.id, repoPath: '/repo2', question: 'invalidate cache', mode: 'chat', history: [], useIndex: true }
    const bundle = await toolsFor(request)
    assert.equal(bundle.documentIndexed, false)
    assert.ok(bundle.specs.some((s) => s.name === 'code_search'))
    assert.ok(!bundle.specs.some((s) => s.name === 'doc_search'))
    const context = await retrievalContext(doc, request, bundle)
    assert.match(context.text, /Full PDF must remain/)
    assert.match(context.text, /cache.ts:1-2/)
  })
  await test('personal vectors retrieve synonyms, persist, and reject incompatible models', async () => {
    const directory = join(temporary, 'vectors')
    const embedder = { model: 'owned-model-v1', dimensions: 2,
      embed: async texts => texts.map(text => /car|automobile/.test(text) ? [1,0] : [0,1]) }
    const store = new LocalIndex(directory, embedder)
    const passages = [{ id: 'car', page: 1, text: 'An automobile moves on a road.' },
      { id: 'fruit', page: 2, text: 'A banana grows on a tree.' }]
    await store.replace('/personal', 'Personal', 'document', passages, noop)
    assert.equal((await store.status('/personal')).semantic, true)
    assert.equal((await new LocalIndex(directory, embedder).search('/personal', 'car'))[0].id, 'car')
    assert.equal((await store.search('/personal', 'car')).length, 1)
    await assert.rejects(new LocalIndex(directory, { ...embedder, model: 'other' }).search('/personal', 'car'), /different embedding/)
    const broken = new LocalIndex(directory, { ...embedder, embed: async () => [[NaN, 0]] })
    await assert.rejects(broken.replace('/personal', 'Personal', 'document', [passages[0]], noop), /Invalid embedding/)
    assert.equal((await store.status('/personal')).passages, 2)
    await store.replace('/personal', 'Personal', 'document', [passages[1]], noop)
    assert.equal((await store.search('/personal', 'car')).length, 0)
  })
  await test('attached papers follow the document and change its cache key', () => {
    const doc = putDoc({ docId: '/a.pdf', title: 'Paper A', pages: ['Alpha claims.'] })
    const other = putDoc({ docId: '/b.pdf', title: 'Paper B', pages: ['Beta replies.', 'More.'] })
    assert.equal(withAttachments(doc, []), doc)
    assert.doesNotMatch(documentBlock(doc), /<attached/)
    const both = withAttachments(doc, [other])
    assert.notEqual(both.cacheKey, doc.cacheKey)
    assert.equal(withAttachments(doc, [other]).cacheKey, both.cacheKey)
    const block = documentBlock(both)
    assert.ok(block.startsWith(documentBlock(doc)), 'the document stays first so its prefix is unchanged')
    assert.match(block, /<attached title="Paper B" pages="2">[\s\S]*Beta replies/)
    assert.match(block, /\[Short title, p\. 4\]/)
    const huge = putDoc({ docId: '/c.pdf', title: 'Huge', pages: ['x'.repeat(2_000_000)] })
    assert.throws(() => withAttachments(huge, [putDoc({ docId: '/d.pdf', title: 'D', pages: ['y'.repeat(600_000)] })]),
      /Detach a paper/)
  })
  await test('Index buttons render without a configured model or external service', async () => {
    const uiOutput = join(temporary, 'ui.cjs')
    await build({
      stdin: { contents: `import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
        import { AskTab } from './renderer/src/components/AskTab';
        import { CodeTab } from './renderer/src/components/CodeTab';
        export const renderAsk = (props) => renderToStaticMarkup(React.createElement(AskTab, props));
        export const renderCode = (props) => renderToStaticMarkup(React.createElement(CodeTab, props));`, resolveDir: resolve('.') },
      bundle: true, platform: 'node', format: 'cjs', outfile: uiOutput, jsx: 'automatic',
      alias: { '@': resolve('renderer/src') },
    })
    const { renderAsk, renderCode } = createRequire(import.meta.url)(uiOutput)
    const state = { indexed: false, progress: null, error: null }
    const none = { attached: [], attachError: null, attachable: [] }
    const ask = renderAsk({ ...none, chat: [], selection: null, repoName: null, docIndex: state,
      setupMessage: 'Add an API key', streaming: false })
    assert.match(ask, />Index<\/button>/)
    assert.match(ask, /Not set up yet/)
    const pinned = renderAsk({ ...none, chat: [], selection: { text: 'A selected passage', page: 2 },
      repoName: null, docIndex: state, setupMessage: 'Add an API key', streaming: false })
    assert.match(pinned, /composer-quote-text/)
    assert.match(pinned, /A selected passage/)
    assert.match(pinned, /p\. 2/)
    const code = renderCode({ repo: { path: '/repo', name: 'Repo', fileCount: 2 },
      concepts: [], matches: [], status: 'idle', error: null, setupMessage: 'Add an API key', repoIndex: state })
    assert.match(code, />Index<\/button>/)
    assert.match(renderAsk({ ...none, chat: [], selection: null, repoName: null,
      docIndex: { ...state, indexed: true }, setupMessage: null, streaming: false }), />Re-index<\/button>/)
    const withPapers = renderAsk({ ...none, attached: [{ path: '/b.pdf', title: 'Paper B', pages: 2 }],
      attachError: 'Could not read Paper C, so it was detached.', chat: [], selection: null, repoName: null,
      docIndex: state, setupMessage: null, streaming: false })
    assert.match(withPapers, /attached-chip-title">Paper B</)
    assert.match(withPapers, /Ask about these papers/)
    assert.match(withPapers, /Could not read Paper C/)
  })
} finally {
  await rm(temporary, { recursive: true, force: true })
}
