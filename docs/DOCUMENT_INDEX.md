# The built-in document and code index

Tiro owns indexing and retrieval. The earlier external Ferry/MCP proposal has
been replaced; no company server, executable discovery, or credentials are required.
A public embedding model downloads on the first indexing operation; inference
runs locally on the CPU. Indexing remains an explicit button action.

## Using it

- Open a PDF, select **Ask**, and click **Index**. This works before configuring
  an answer model. Scanned PDFs with no extracted text need OCR first.
- Link a repository in **Code**, then click **Index** there.
- Ask a question. Tiro retrieves matching passages and gives them to the selected
  model. A configured model is needed for answers, not for building an index.
- Use **Re-index** after repository edits. This forces a fresh source scan.

Settings explains the local backend. There are no hidden availability gates.

## Storage and ranking

`electron/index/store.ts` stores a versioned JSON snapshot per scope under
`<Electron userData>/document-index`. Filenames are SHA-256 hashes of the PDF or
repository path. Snapshots contain source text and provenance, are written with
mode 0600, and are replaced with an atomic rename. They are not encrypted.
A failed rebuild retains the previous snapshot. Nothing is sent to a service
while indexing, and no model/API key is required.

The vector database is Tiro-owned TypeScript in `electron/index/store.ts`, not
Ferry or a company database. Each snapshot contains normalized 384-dimensional
vectors, the embedding model/revision identity, passages, and provenance.
Search computes exact cosine similarity and fuses the top semantic and BM25
rankings using reciprocal-rank fusion. Semantic candidates below 0.25 cosine
similarity are excluded. Exact search is simple and suitable for individual
papers and bounded repository snapshots; it is not an ANN service for millions
of passages. A query returns up to 12 passages (six by default).

`electron/index/embeddings.ts` uses Transformers.js and the public
`Xenova/all-MiniLM-L6-v2` model, pinned to revision
`751bff37182d3f1213fa05d7196b954e230abad9`, q8 weights, mean pooling and
normalization. Model files are cached under `<Electron userData>/embedding-models`.
Only model files are fetched from Hugging Face; document/code text is processed
locally, without a company endpoint or API key. Embedding operations are serialized
and batched in groups of 16. Progress is reported per batch. The full passage is
saved, but the model's token limit can truncate the text used to embed long chunks.

A model/dimension mismatch requires re-indexing rather than comparing incompatible
vectors. Invalid vectors or failed downloads leave the old snapshot intact.
Older keyword-only snapshots remain readable; click **Re-index** to add vectors.
The same tokenizer splits camelCase and snake_case for the lexical ranking.

PDF chunks are confined to one page and capped at 1,400 characters. Code chunks
follow approximate declaration boundaries, split long bodies at 80 lines, and
use 60-line windows when declarations are unavailable. All preamble lines are
included. Code provenance carries path, start/end line, and symbol; PDF provenance
carries the exact page. See `electron/index/chunks.ts`.

## Question flow

`electron/tools/registry.ts` verifies index status and binds tools to the active
PDF and linked repository. A model cannot choose an unrelated scope or mutate
an index. The read-only tools are:

- `doc_search({ query, limit? })`
- `doc_read_pages({ start_page, end_page? })` — at most five pages
- `code_search({ query, limit? })`

Existing repository search/read tools remain available for linked repositories.

`electron/index/context.ts` retrieves initial excerpts using the question,
selection, and recent user turns. When the PDF is indexed, these replace the full
PDF text for questions. Repository-only indexing does not discard the unindexed
PDF. All providers use this context, including Ollama, which currently has no
iterative tool loop. Anthropic and OpenAI may retrieve further passages using
the tools. Initial excerpts and individual tool outputs are capped at 32,000
characters; they are partial evidence, not a complete source.

Retrieval retains `[p. N]` and `[path:line]` citations. Retrieved text is sent to
the selected answer provider. Choosing a cloud model therefore sends excerpts
to that provider even though building and searching the index is local.

## Lifecycle and limits

- Index status is restored when a PDF is opened or a repository is linked.
- PDF snapshots carry a hash of extracted pages. Changed PDF text is treated as
  unindexed until rebuilt. The main process checks this before every question.
- Repository indexes are explicit snapshots. They do not watch files; re-index
  after edits. Existing source scanner exclusions and size limits still apply.
- Corrupt JSON or missing snapshots are treated as unindexed. Write failures are
  shown beside the button, and the progress state clears on failure.
- No automatic OCR, language-specific stemming, or code graph edges. The small
  general-purpose embedding model is not specialized for code; exact identifiers
  remain useful. Search results are evidence, not a guarantee of complete coverage.
- Paragraph detection is approximate, especially for two-column PDFs.
- Concept extraction and concept-to-code matching still use full-document
  structured calls. The existing document registration size limit still applies.

## Verification

Run `npm test` and `npm run build`.

`node tests/embeddings-smoke.mjs` checks the real model against paraphrased queries;
it downloads the public model on first use and caches it in a temporary directory.
`./node_modules/.bin/electron tests/selection-smoke.cjs` tests native multi-line
mouse selection, saved highlights, and both sidebar Ask actions in an isolated
profile. Set `TIRO_SMOKE_MAIN` to a packaged `app.asar/out/main/index.js` to verify
that app's code instead of the development output.

`npm run build` updates `out/` only. It does **not** update a running `.app` bundle.
Use electron-builder to package and replace the bundle actually launched by the
reader; retain the old bundle as a rollback copy until the replacement is verified.

Tests cover persistence, replacement and failed rebuilds, stale PDF detection,
page and code citations, identifier search, scope isolation, read-only tool
exposure, repository-only retrieval, and removal of full PDF text from indexed
question context. They use temporary local storage and require no API key.
