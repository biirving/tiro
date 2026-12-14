/**
 * The prompts, shared by every provider.
 *
 * Two rules hold across all of them. The document goes last in the prefix and
 * never changes byte for byte, so prefix caching can work — explicit breakpoints
 * on Anthropic, automatic prefix caching on OpenAI, KV reuse on a local model.
 * And whatever the reader is asking for goes in the user turn, never up here.
 */

import * as z from 'zod'
import type { AskRequest, Concept } from '@shared/types'
import type { StoredDoc } from '../docs'

export const GUIDE = `You are the reading companion built into Tiro, a PDF reader. Someone is reading the document below and asking about it as they go. They are mid-page and do not want to go hunting.

Ground every answer in this document.

- Cite pages inline as [p. 12]. Those render as links the reader can click, so cite the page where the thing actually is.
- When the document defines a term, use its definition, not the textbook one. When it doesn't, say so in a clause and then give the standard meaning.
- Lead with the answer. No preamble, no restating the question, no praise for the question.
- Plain prose in short paragraphs. A list only when the content is genuinely a list.
- Write every symbol, variable, and equation as LaTeX: $x_t$ inline, $$...$$ for a display equation. It is rendered, so never describe math in words that the notation says better.
- For notation, say what each symbol stands for in this document's usage.
- If the answer is not in the document, say that in one sentence and stop. Do not fill the gap with plausible detail.
- Refer to it as the paper, the document, or by its title — never "the provided text" or "the context".`

/** Appended only when a repository is linked and the tools are available. */
export const REPO_GUIDE = `A repository is linked to this paper and you can search and read it.

- Reach for it when the question is about what the code does, where something is implemented, or whether the code matches what the paper claims. Do not go looking for questions the paper answers on its own.
- Search first, then read a range around what you find. Cite code as \`path:line\`, which the reader can open.
- The repository may not implement everything the paper describes, and may have moved on since. Say so when the two disagree, rather than reconciling them.`

/** Precedes attached papers, so it sits in the cached prefix only when they do. */
export const ATTACHED_GUIDE = `The reader has attached other papers to read alongside this one. Each follows in its own <attached> block.

- A bare [p. 12] always means the document being read. Cite an attached paper as [Short title, p. 4], using a few words of its title, never a bare page number.
- Draw on the attached papers when the question compares, connects, or asks about them. Otherwise answer from the document being read.
- Whenever it could be unclear which paper a claim comes from, name it.`

export function documentBlock(doc: StoredDoc): string {
  const main = `<document title="${doc.title}" pages="${doc.pages.length}">\n${doc.text}\n</document>`
  if (!doc.attached?.length) return main
  const papers = doc.attached
    .map((paper) => `<attached title="${paper.title}" pages="${paper.pages.length}">\n${paper.text}\n</attached>`)
    .join('\n\n')
  return `${main}\n\n${ATTACHED_GUIDE}\n\n${papers}`
}

function quote(text: string, page: number): string {
  return `The reader has this selected on page ${page}:\n\n<selection>\n${text.trim()}\n</selection>`
}

/** The whole of what varies between requests. */
export function userTurn(request: AskRequest): string {
  const { mode, question, selection } = request

  switch (mode) {
    case 'define':
      return `${quote(selection?.text ?? '', selection?.page ?? 1)}

Define the key term in that selection as this document uses it, in two or three sentences. Cite the page where the document establishes it. If the document never defines it, say so first, then give the standard meaning in one sentence.`

    case 'explain':
      return `${quote(selection?.text ?? '', selection?.page ?? 1)}

Explain that passage in plain language, under 120 words. Name what it depends on from earlier in the document and cite those pages. If it rests on a term the reader had to pick up earlier, define that term in a clause so they don't have to go back.`

    case 'deeper':
      return `Go deeper on "${question}" as this document treats it: where it does the real work, how it connects to the rest of the argument, and what a careful reader should watch for. Under 200 words, with page citations.`

    case 'chat':
      return selection ? `${quote(selection.text, selection.page)}\n\n${question}` : question
  }
}

export const CONCEPTS_TASK = `Read the whole document and pull out what a reader has to hold in their head to follow it.

Include:
- terms the document defines and then leans on
- methods, models, or datasets that later sections assume
- the central claims it argues for
- notation and symbols that carry meaning
- named entities — people, systems, prior work — that recur and matter

Leave out anything a reader could skip without losing the thread, and background the document only mentions in passing. Aim for 12 to 30 entries; go past that only for a genuinely dense document.

The reader will use this as a reference while scrolling, so every definition has to stand on its own without the surrounding page.

Order the entries the way the document first introduces them.`

const ConceptSchema = z.object({
  term: z
    .string()
    .describe('The term exactly as the document writes it, so it can be found on the page.'),
  definition: z
    .string()
    .describe("One or two sentences, in this document's sense of the term. No hedging."),
  significance: z.string().describe('One sentence on what the reader loses by forgetting it.'),
  kind: z.enum(['term', 'method', 'claim', 'notation', 'entity']),
  firstPage: z.number().int().describe('1-indexed page where the document establishes it.'),
  pages: z
    .array(z.number().int())
    .describe('Every 1-indexed page where it is used in a load-bearing way.'),
})

export const ConceptsSchema = z.object({
  concepts: z.array(ConceptSchema),
})

export type ParsedConcepts = z.infer<typeof ConceptsSchema>

/** Trusts nothing: clamps pages into range and drops empty entries. */
export function normalizeConcepts(parsed: ParsedConcepts, pageCount: number): Concept[] {
  const clamp = (page: number) => Math.min(Math.max(Math.round(page), 1), pageCount)

  return parsed.concepts
    .filter((concept) => concept.term.trim().length > 0)
    .map((concept, i) => ({
      ...concept,
      id: `c${i}-${concept.term.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`,
      firstPage: clamp(concept.firstPage),
      pages: [...new Set(concept.pages.map(clamp))].sort((a, b) => a - b),
    }))
}

/**
 * Pulls a schema-valid object out of a model's reply.
 *
 * Anthropic and OpenAI guarantee the shape, but a local model asked for JSON may
 * still wrap it in prose or a code fence.
 */
export function parseStructuredReply<T>(raw: string, schema: z.ZodType<T>): T {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)
  const candidate = (fenced?.[1] ?? raw).trim()
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end <= start) {
    throw new Error('The model did not return JSON. Try a larger or instruction-tuned model.')
  }

  let json: unknown
  try {
    json = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    throw new Error('The model returned malformed JSON. Try again, or use a larger model.')
  }

  const result = schema.safeParse(json)
  if (!result.success) {
    throw new Error('The model returned JSON in the wrong shape. Try a larger model.')
  }
  return result.data
}

// --- matching concepts to code ------------------------------------------------

/**
 * The model picks candidates by id and never writes a path.
 *
 * Every location therefore comes from the local index, so a hallucinated file
 * is not merely unlikely — it is unrepresentable.
 */
export const CodeMatchSchema = z.object({
  matches: z.array(
    z.object({
      conceptId: z.string(),
      locations: z.array(
        z.object({
          candidateId: z.string().describe('The id of one of the candidates given.'),
          reason: z
            .string()
            .describe('One sentence: what this code does, and how it realises the concept.'),
        }),
      ),
    }),
  ),
})

export type ParsedCodeMatches = z.infer<typeof CodeMatchSchema>

export const CODE_TASK = `Below are concepts from this paper, each with candidate locations found in the repository by a local search over identifier names and comments. The search is deliberately loose, so most candidates are wrong.

For each concept, pick the candidates that genuinely implement it — the code a reader of the paper would actually want to see.

- Refer to candidates by id only. Never write a path yourself.
- At most three per concept, best first.
- Picking nothing is usually correct. A claim, a result, or a piece of notation normally has no implementation, and a repository rarely implements every idea a paper discusses.
- A shared word is not a match. Tests, argument parsing, logging, and configuration are not implementations of an idea.
- For each pick, say in one sentence what the code does and how it corresponds to the concept. Name the function or class where that helps.`

export interface CandidateBlock {
  id: string
  path: string
  startLine: number
  endLine: number
  symbol?: string
  code: string
}

export interface ConceptBlock {
  id: string
  term: string
  definition: string
  candidates: CandidateBlock[]
}

/** The whole of what varies for a code pass: concepts and their shortlists. */
export function codeTaskFor(repoName: string, concepts: ConceptBlock[]): string {
  const blocks = concepts
    .map((concept) => {
      const candidates = concept.candidates
        .map(
          (candidate) =>
            `  <candidate id="${candidate.id}" path="${candidate.path}" lines="${candidate.startLine}-${candidate.endLine}"` +
            `${candidate.symbol ? ` symbol="${candidate.symbol}"` : ''}>\n${candidate.code}\n  </candidate>`,
        )
        .join('\n')
      return `<concept id="${concept.id}" term="${concept.term}">\n  ${concept.definition}\n${candidates}\n</concept>`
    })
    .join('\n\n')

  return `${CODE_TASK}\n\nRepository: ${repoName}\n\n${blocks}`
}
