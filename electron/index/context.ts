import type { AskRequest } from '@shared/types'
import type { StoredDoc } from '../docs'
import type { ToolBundle } from '../tools/registry'

/** Shared by all providers, including local models without tool calling. */
export async function retrievalContext(doc: StoredDoc, request: AskRequest, tools: ToolBundle): Promise<StoredDoc> {
  const query = [request.question, request.selection?.text,
    ...request.history.filter((turn) => turn.role === 'user').slice(-2).map((turn) => turn.content),
  ].filter(Boolean).join(' ')
  const excerpts = await tools.retrieve(query)
  if (!excerpts) return doc
  return {
    ...doc,
    text: `${tools.documentIndexed ? 'This PDF is indexed; its full text is omitted.' : doc.text}\n\n` +
      'These are partial search excerpts. Cite only what they support. Do not assume the full source is provided.\n\n' + excerpts,
  }
}
