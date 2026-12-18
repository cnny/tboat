export const EMBEDDING_DIMENSIONS = 384;

export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
}

export interface MemoryDocumentEmbeddingInput {
  title: string;
  content: string;
  tags?: string[];
  relatedPaths?: string[];
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function l2Normalize(vec: Float64Array): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  const out = new Array<number>(vec.length);
  if (norm === 0 || !Number.isFinite(norm)) {
    out.fill(0);
    return out;
  }
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

function projectFeature(vec: Float64Array, feature: string, weight: number): void {
  const h1 = fnv1a32(feature, 0x811c9dc5);
  const h2 = fnv1a32(feature, 0x9e3779b1);
  const idx = h1 % vec.length;
  const sign = (h2 & 1) === 0 ? 1 : -1;
  vec[idx] += sign * weight;
}

function splitIdentifierSubwords(token: string): string[] {
  // Split CamelCase before lowercasing, plus snake_case / kebab-case / dot / slash
  const withSpaces = token.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return withSpaces
    .toLowerCase()
    .split(/[_\-./:\\\s]+/)
    .filter((part) => part.length > 0);
}

function accumulateTextFeatures(
  vec: Float64Array,
  rawText: string,
  sectionWeight: number,
): void {
  if (!rawText) return;
  const text = rawText.trim();
  if (!text) return;

  // 1. Latin / code identifiers & numbers (preserve original case for CamelCase splitting)
  const latinMatches = text.match(/[A-Za-z0-9][A-Za-z0-9_./:-]*/g);
  if (latinMatches) {
    for (const rawToken of latinMatches) {
      const lowered = rawToken.toLowerCase();
      if (lowered.length >= 2) {
        projectFeature(vec, `tok:${lowered}`, 1.5 * sectionWeight);
      } else if (/^\d$/.test(lowered)) {
        projectFeature(vec, `num:${lowered}`, 0.8 * sectionWeight);
      }

      const subwords = splitIdentifierSubwords(rawToken);
      for (const sub of subwords) {
        if (sub.length >= 2) {
          if (sub !== lowered) {
            projectFeature(vec, `sub:${sub}`, 1.15 * sectionWeight);
          }
          // Character 3-grams for morphological/stem similarity (e.g. connect / connection)
          if (sub.length >= 4 && !/^\d+$/.test(sub)) {
            const padded = `^${sub}$`;
            const maxGrams = Math.min(padded.length - 2, 18);
            for (let i = 0; i < maxGrams; i += 1) {
              projectFeature(
                vec,
                `tri:${padded.slice(i, i + 3)}`,
                0.42 * sectionWeight,
              );
            }
          }
        }
      }
    }
  }

  // 2. CJK Unified Ideographs + Hiragana/Katakana/Hangul runs
  // In CJK, single characters carry morpheme-level semantics, bigrams capture compound terms,
  // and lighter trigrams preserve phrase order without over-penalizing synonym substitutions.
  const cjkRuns = text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run);
      for (let i = 0; i < chars.length; i += 1) {
        projectFeature(vec, `c1:${chars[i]}`, 1.15 * sectionWeight);
        if (i + 1 < chars.length) {
          projectFeature(
            vec,
            `c2:${chars[i]}${chars[i + 1]}`,
            1.2 * sectionWeight,
          );
        }
        if (i + 2 < chars.length) {
          projectFeature(
            vec,
            `c3:${chars[i]}${chars[i + 1]}${chars[i + 2]}`,
            0.45 * sectionWeight,
          );
        }
      }
    }
  }
}

export class DeterministicBilingualEmbeddingProvider implements EmbeddingProvider {
  public readonly name = 'deterministic-bilingual-384d';
  public readonly dimensions = EMBEDDING_DIMENSIONS;

  public embedSync(text: string): number[] {
    const vec = new Float64Array(this.dimensions);
    accumulateTextFeatures(vec, text, 1.0);
    return l2Normalize(vec);
  }

  public embedDocumentSync(doc: MemoryDocumentEmbeddingInput): number[] {
    const vec = new Float64Array(this.dimensions);
    accumulateTextFeatures(vec, doc.title, 1.35);
    if (doc.tags && doc.tags.length > 0) {
      accumulateTextFeatures(vec, doc.tags.join(' '), 1.3);
    }
    accumulateTextFeatures(vec, doc.content, 1.15);
    return l2Normalize(vec);
  }

  public async embed(text: string): Promise<number[]> {
    return this.embedSync(text);
  }

  public async embedBatch(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedSync(t));
  }
}

type TransformersExtractor = (
  text: string,
  options: { pooling: 'mean'; normalize: true },
) => Promise<{ data: Float32Array | number[] }>;

class OptionalLocalOnnxEmbeddingProvider implements EmbeddingProvider {
  public readonly name = 'local-onnx-384d';
  public readonly dimensions = EMBEDDING_DIMENSIONS;
  private readonly fallback = new DeterministicBilingualEmbeddingProvider();
  private extractorPromise: Promise<TransformersExtractor | null> | null = null;
  private warned = false;

  private async getExtractor(): Promise<TransformersExtractor | null> {
    if (!this.extractorPromise) {
      this.extractorPromise = (async () => {
        try {
          // Optional local runtime; never statically imported so server has zero mandatory ML deps.
          const dynamicImport = new Function(
            'specifier',
            'return import(specifier)',
          ) as (specifier: string) => Promise<Record<string, unknown>>;
          const mod = await dynamicImport('@huggingface/transformers');
          const pipelineFn = mod.pipeline as
            | ((
                task: string,
                model: string,
                opts?: Record<string, unknown>,
              ) => Promise<TransformersExtractor>)
            | undefined;
          if (!pipelineFn) {
            return null;
          }
          const modelId =
            process.env.TBOAT_EMBEDDING_MODEL_DIR ||
            process.env.TBOAT_EMBEDDING_MODEL ||
            'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
          return await pipelineFn('feature-extraction', modelId, {
            local_files_only: process.env.TBOAT_EMBEDDING_ALLOW_DOWNLOAD !== 'true',
          });
        } catch (err) {
          if (!this.warned && process.env.NODE_ENV !== 'test') {
            this.warned = true;
            console.warn(
              '[tboat-server] Local ONNX embedding backend unavailable; falling back to deterministic 384d provider:',
              err instanceof Error ? err.message : String(err),
            );
          }
          return null;
        }
      })();
    }
    return this.extractorPromise;
  }

  public async embed(text: string): Promise<number[]> {
    const extractor = await this.getExtractor();
    if (!extractor) {
      return this.fallback.embed(text);
    }
    try {
      const output = await extractor(text, { pooling: 'mean', normalize: true });
      const raw = Array.from(output.data);
      if (raw.length === this.dimensions) {
        return raw.map((v) => Number(v.toFixed(6)));
      }
      // Project/pad safely if a custom local ONNX model differs from 384d
      const fitted = new Float64Array(this.dimensions);
      for (let i = 0; i < raw.length; i += 1) {
        fitted[i % this.dimensions] += raw[i];
      }
      return l2Normalize(fitted);
    } catch {
      return this.fallback.embed(text);
    }
  }

  public async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((t) => this.embed(t)));
  }
}

const deterministicProvider = new DeterministicBilingualEmbeddingProvider();
let cachedProvider: EmbeddingProvider | null = null;
let cachedProviderEnv: string | null = null;

export function getEmbeddingProvider(): EmbeddingProvider {
  const configured = (
    process.env.TBOAT_EMBEDDING_BACKEND ??
    process.env.TBOAT_EMBEDDING_PROVIDER ??
    'deterministic'
  )
    .trim()
    .toLowerCase();

  if (cachedProvider && cachedProviderEnv === configured) {
    return cachedProvider;
  }

  cachedProviderEnv = configured;
  if (configured === 'onnx') {
    cachedProvider = new OptionalLocalOnnxEmbeddingProvider();
  } else {
    cachedProvider = deterministicProvider;
  }
  return cachedProvider;
}

export async function embedText(text: string): Promise<number[]> {
  return getEmbeddingProvider().embed(text);
}

export async function embedMemoryDocument(
  doc: MemoryDocumentEmbeddingInput,
): Promise<number[]> {
  const provider = getEmbeddingProvider();
  if (provider instanceof DeterministicBilingualEmbeddingProvider) {
    return provider.embedDocumentSync(doc);
  }
  const parts = [
    doc.title,
    doc.tags && doc.tags.length > 0 ? `Tags: ${doc.tags.join(', ')}` : '',
    doc.relatedPaths && doc.relatedPaths.length > 0
      ? `Paths: ${doc.relatedPaths.join(', ')}`
      : '',
    doc.content,
  ].filter(Boolean);
  return provider.embed(parts.join('\n'));
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (!Number.isFinite(sim)) return 0;
  return Math.max(-1, Math.min(1, sim));
}

export function formatPgVector(vec: readonly number[]): string {
  const fixed = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const v = vec[i] ?? 0;
    fixed[i] = Number.isFinite(v) ? v : 0;
  }
  return `[${fixed.join(',')}]`;
}
