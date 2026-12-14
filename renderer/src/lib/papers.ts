/**
 * Papers attached to a conversation without being opened in a tab.
 *
 * Their text is extracted once and kept, so re-registering them after the main
 * process drops its copy does not mean parsing the PDF again.
 */

import type { DocPayload, OpenedPdf } from '@shared/types'
import { documentTitle, extractPageText, openDocument } from './pdf'

const loaded = new Map<string, Promise<DocPayload>>()

async function extract(file: OpenedPdf): Promise<DocPayload> {
  const { pdf, destroy } = await openDocument(file.bytes)
  try {
    const title = await documentTitle(pdf, file.name)
    return { docId: file.path, title, pages: await extractPageText(pdf) }
  } finally {
    void destroy()
  }
}

function remember(path: string, pending: Promise<DocPayload>): Promise<DocPayload> {
  loaded.set(path, pending)
  // A failed read must not stick, or a file put back later stays unreadable.
  pending.catch(() => loaded.delete(path))
  return pending
}

export function paperFromFile(file: OpenedPdf): Promise<DocPayload> {
  return loaded.get(file.path) ?? remember(file.path, extract(file))
}

export function paperAt(path: string): Promise<DocPayload> {
  return (
    loaded.get(path) ??
    remember(
      path,
      window.tiro.readPdf(path).then((file) => {
        if (!file) throw new Error('That file has moved or been deleted.')
        return extract(file)
      }),
    )
  )
}
