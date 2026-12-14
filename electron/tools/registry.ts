/** Retrieval tools are bound to this question's document and linked repository. */
import type { AskRequest, McpToolSpec } from '@shared/types'
import { indexedScope, localIndex } from '../index/local'
import { formatPassages } from '../index/store'
import { CODE_TOOLS, describeToolCall, runCodeTool } from '../repo/tools'
import { REPO_GUIDE } from '../providers/prompts'

export interface ToolBundle {
  specs: McpToolSpec[]
  guide: string
  documentIndexed: boolean
  /** Initial retrieval also supports models without tool calling. */
  retrieve(query: string): Promise<string>
  run(name: string, input: unknown): Promise<string>
  describe(name: string, input: unknown): string
}
export const INDEX_GUIDE = `The indexed sources are searched locally using semantic vectors and keyword ranking (older snapshots may be keyword-only). The supplied excerpts are partial, not the whole source. Search with alternate terms when needed. Cite document passages as [p. 12] and code as [path/to/file:42]. Use doc_read_pages to read around a document hit when available. Never infer that absent search results mean the source does not discuss a topic.`

const searchTool = (name: string, description: string): McpToolSpec => ({
  name, description,
  parameters: { type: 'object', properties: {
    query: { type: 'string', description: 'A question, description, keywords, or code identifiers to find.' },
    limit: { type: 'integer', minimum: 1, maximum: 12 },
  }, required: ['query'], additionalProperties: false },
})
const DOC_SEARCH = searchTool('doc_search', 'Search the current PDF. Returns passages with page citations.')
const CODE_SEARCH = searchTool('code_search', 'Search the linked repository snapshot. Returns file paths and line numbers.')
const READ_PAGES: McpToolSpec = {
  name: 'doc_read_pages', description: 'Read up to five pages of the indexed PDF.',
  parameters: { type: 'object', properties: {
    start_page: { type: 'integer', minimum: 1 }, end_page: { type: 'integer', minimum: 1 },
  }, required: ['start_page'], additionalProperties: false },
}

export async function toolsFor(request: AskRequest): Promise<ToolBundle> {
  const documentIndexed = Boolean(request.useIndex && (await indexedScope(request.docId)).indexed)
  const codeIndexed = Boolean(request.useIndex && request.repoPath && (await indexedScope(request.repoPath)).indexed)
  const indexTools = [...(documentIndexed ? [DOC_SEARCH, READ_PAGES] : []), ...(codeIndexed ? [CODE_SEARCH] : [])]
  const indexNames = new Set(indexTools.map((tool) => tool.name))
  const store = localIndex()
  return {
    documentIndexed,
    specs: [...(request.repoPath ? CODE_TOOLS : []), ...indexTools],
    guide: [request.repoPath ? REPO_GUIDE : '', indexTools.length ? INDEX_GUIDE : ''].filter(Boolean).join('\n\n'),
    async retrieve(query) {
      const sections: string[] = []
      if (documentIndexed) {
        sections.push(`PDF search excerpts:\n${formatPassages(await store.search(request.docId, query)) || 'No matching passages. Try alternate keywords.'}`)
      }
      if (codeIndexed && request.repoPath) {
        sections.push(`Repository search excerpts (snapshot; re-index after edits):\n${formatPassages(await store.search(request.repoPath, query)) || 'No matching code passages.'}`)
      }
      return sections.join('\n\n').slice(0, 32_000)
    },
    async run(name, input) {
      const args = input && typeof input === 'object' ? input as Record<string, unknown> : {}
      if (indexNames.has(name)) {
        if (name === 'doc_read_pages') {
          return formatPassages(await store.readPages(request.docId, Number(args.start_page), Number(args.end_page ?? args.start_page))).slice(0, 32_000) || 'No text on those pages.'
        }
        if (typeof args.query !== 'string' || !args.query.trim()) return 'Provide a nonempty query.'
        const scope = name === 'doc_search' ? request.docId : request.repoPath!
        return formatPassages(await store.search(scope, args.query, typeof args.limit === 'number' ? args.limit : 6)).slice(0, 32_000) || 'No matching passages. Try alternate keywords.'
      }
      if (request.repoPath && CODE_TOOLS.some((tool) => tool.name === name)) return runCodeTool(request.repoPath, name, input)
      return `Unknown tool: ${name}`
    },
    describe(name, input) {
      if (!indexNames.has(name)) return describeToolCall(name, input)
      const args = input && typeof input === 'object' ? input as Record<string, unknown> : {}
      return typeof args.query === 'string' ? `Searched the index for “${args.query}”` : 'Read indexed PDF pages'
    },
  }
}
