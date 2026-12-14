import type { FeatureExtractionPipeline } from '@huggingface/transformers'
import type { Embedder } from './store'

// Public, general-purpose weights; no company model, endpoint, key, or database.
const MODEL = 'Xenova/all-MiniLM-L6-v2'
const REVISION = '751bff37182d3f1213fa05d7196b954e230abad9'
export const EMBEDDING_MODEL = `${MODEL}@${REVISION}:q8:mean:384:v1`

/** Inference is local. Only model files are downloaded, never passage text. */
export function createLocalEmbedder(cacheDir: string): Embedder {
  let loading: Promise<FeatureExtractionPipeline> | null = null
  const load = (): Promise<FeatureExtractionPipeline> => {
    if (!loading) {
      loading = (async () => {
        const { pipeline, env } = await import('@huggingface/transformers')
        env.cacheDir = cacheDir
        env.allowLocalModels = true
        const options = { revision: REVISION, dtype: 'q8' as const, device: 'cpu' as const }
        try {
          return await pipeline('feature-extraction', MODEL, { ...options, local_files_only: true })
        } catch {
          return pipeline('feature-extraction', MODEL, options)
        }
      })().catch((error: unknown) => {
        loading = null
        throw new Error('The local embedding model could not load. The first index needs an internet connection ' +
          'to download public model files. Your text stays on this machine. ' +
          (error instanceof Error ? error.message : ''))
      })
    }
    return loading
  }
  // Serialize inference so multiple tabs cannot multiply native model memory usage.
  let queue: Promise<unknown> = Promise.resolve()
  return {
    model: EMBEDDING_MODEL,
    dimensions: 384,
    embed(texts) {
      const pending = queue.then(async () => {
        const extractor = await load()
        const output = await extractor(texts, { pooling: 'mean', normalize: true })
        return output.tolist() as number[][]
      })
      queue = pending.catch(() => undefined)
      return pending
    },
  }
}
