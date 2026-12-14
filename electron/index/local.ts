import { app } from 'electron'
import { join } from 'node:path'
import { createLocalEmbedder } from './embeddings'
import { getDoc } from '../docs'
import { fingerprint, LocalIndex, type Passage } from './store'

let store: LocalIndex | null = null
export function localIndex(): LocalIndex {
  if (!store) {
    const userData = app.getPath('userData')
    store = new LocalIndex(join(userData, 'document-index'), createLocalEmbedder(join(userData, 'embedding-models')))
  }
  return store
}
export async function indexedScope(scope: string) {
  const doc = getDoc(scope)
  return localIndex().status(scope, doc ? fingerprint(doc.pages) : undefined)
}
export async function indexPassages(scope: string, title: string, kind: 'document' | 'code',
  passages: Passage[], onProgress: (value: { done: number; total: number }) => void): Promise<string | null> {
  try {
    const doc = kind === 'document' ? getDoc(scope) : undefined
    await localIndex().replace(scope, title, kind, passages, onProgress, doc ? fingerprint(doc.pages) : undefined)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'The local index could not be saved.'
  }
}
