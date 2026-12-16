import { createHash } from "node:crypto";
import type { GoogleGenAI } from "@google/genai";
import { createGoogleClient } from "./ai/google-client.ts";
import { getOpenAIClient } from "./ai/openai-client.ts";
import {
	resolveEmbeddingDim,
	resolveEmbeddingModel,
	resolveEmbeddingProvider,
} from "./ai/platform.ts";
import { EmbeddingCache } from "./embedding-cache.ts";
import { log, summarizeError } from "./logger.ts";
import { recordMemoryUsage } from "./memory/usage-metrics.ts";
import {
	abortable,
	abortableDelay,
	currentOperationSignal,
	EMBEDDING_TIMEOUT_MS,
	withDeadline,
	withSharedOperationSignal,
} from "./operation-deadline.ts";
import { memoryPath } from "./runtime-paths.ts";

let _ai: GoogleGenAI | null = null;
function getAI(): GoogleGenAI {
	if (!_ai) _ai = createGoogleClient();
	return _ai;
}

export function getEmbeddingModel(): string {
	return resolveEmbeddingModel();
}

export function getEmbeddingDim(): number {
	return resolveEmbeddingDim();
}

const MAX_CACHE_ENTRIES = 5000;
let cachePromise: Promise<EmbeddingCache | undefined> | undefined;

export function initEmbeddingCache() {
	if (resolveEmbeddingProvider() === "none") return Promise.resolve(undefined);
	cachePromise ??= EmbeddingCache.open(memoryPath(), MAX_CACHE_ENTRIES).catch(
		(error) => {
			log.warn(
				"[embeddings] Disk cache is unavailable:",
				summarizeError(error),
			);
			return undefined;
		},
	);
	return cachePromise;
}

function hashText(text: string): string {
	// Include model+dim so a provider/model switch cannot reuse stale vectors.
	// Existing cache entries from before this prefix become unreachable and
	// age out via LRU.
	return createHash("sha256")
		.update(`${getEmbeddingModel()}:${getEmbeddingDim()}:${text}`)
		.digest("hex");
}

async function embedWithGemini(
	text: string,
): Promise<{ embedding: number[]; inputTokens?: number }> {
	const response = await getAI().models.embedContent({
		model: getEmbeddingModel(),
		contents: text,
		config: { outputDimensionality: getEmbeddingDim() },
	});
	const embedding = response.embeddings?.[0]?.values;
	if (!embedding) throw new Error("No embedding returned from Gemini");
	return { embedding };
}

async function embedWithOpenAI(
	text: string,
): Promise<{ embedding: number[]; inputTokens?: number }> {
	const response = await getOpenAIClient().embeddings.create({
		model: getEmbeddingModel(),
		input: text,
		dimensions: getEmbeddingDim(),
		encoding_format: "float",
	});
	const embedding = response.data[0]?.embedding;
	if (!embedding) throw new Error("No embedding returned from OpenAI");
	return { embedding, inputTokens: response.usage?.prompt_tokens };
}

export async function generateEmbedding(text: string): Promise<number[]> {
	// Text and participant retrieval still work without semantic vectors.
	if (resolveEmbeddingProvider() === "none") return [];
	return withDeadline("embedding", EMBEDDING_TIMEOUT_MS, () =>
		generateEmbeddingWithinDeadline(text),
	);
}

interface PendingEmbedding {
	controller: AbortController;
	result: Promise<number[]>;
	waiters: number;
}
const inFlight = new Map<string, PendingEmbedding>();

async function generateEmbeddingWithinDeadline(
	text: string,
): Promise<number[]> {
	const cache = await initEmbeddingCache();
	const hash = hashText(text);
	let cached: number[] | undefined;
	try {
		cached = cache?.get(hash);
	} catch (error) {
		log.warn("[embeddings] Cache read failed:", summarizeError(error));
	}
	if (cached) {
		await recordMemoryUsage({
			operation: "embedding",
			model: `${resolveEmbeddingProvider()}:${getEmbeddingModel()}`,
			status: "ok",
			cacheHit: true,
			inputChars: text.length,
		});
		return cached;
	}

	const signal = currentOperationSignal();
	signal?.throwIfAborted();
	const model = `${resolveEmbeddingProvider()}:${getEmbeddingModel()}`;
	const key = `${model}:${hash}`;
	let pending = inFlight.get(key);
	if (!pending) {
		const controller = new AbortController();
		const result = withSharedOperationSignal(controller.signal, () =>
			requestEmbedding(text, cache, hash),
		);
		pending = { controller, result, waiters: 0 };
		inFlight.set(key, pending);
	} else {
		void recordMemoryUsage({
			operation: "embedding",
			model,
			status: "ok",
			coalesced: true,
			inputChars: text.length,
		});
	}
	pending.waiters++;
	try {
		const vector = await abortable(pending.result, signal);
		return vector.slice();
	} finally {
		if (--pending.waiters === 0) {
			inFlight.delete(key);
			pending.controller.abort();
		}
	}
}

async function requestEmbedding(
	text: string,
	cache: EmbeddingCache | undefined,
	hash: string,
) {
	const MAX_RETRIES = 3;
	let lastError: unknown;
	const provider = resolveEmbeddingProvider();

	for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
		currentOperationSignal()?.throwIfAborted();
		const start = Date.now();
		try {
			const { embedding, inputTokens } =
				provider === "openai"
					? await embedWithOpenAI(text)
					: await embedWithGemini(text);
			currentOperationSignal()?.throwIfAborted();

			await recordMemoryUsage({
				operation: "embedding",
				model: `${provider}:${getEmbeddingModel()}`,
				status: "ok",
				attempt: attempt + 1,
				cacheHit: false,
				inputChars: text.length,
				inputTokens,
				durationMs: Date.now() - start,
			});
			try {
				cache?.set(hash, embedding);
			} catch (error) {
				log.warn("[embeddings] Cache write failed:", summarizeError(error));
			}
			log.debug(
				`[embeddings:${provider}] Generated embedding for ${text.length} characters`,
			);
			return embedding;
		} catch (err: unknown) {
			await recordMemoryUsage({
				operation: "embedding",
				model: `${provider}:${getEmbeddingModel()}`,
				status: "error",
				attempt: attempt + 1,
				cacheHit: false,
				inputChars: text.length,
				durationMs: Date.now() - start,
			});
			lastError = err;
			currentOperationSignal()?.throwIfAborted();
			const status =
				err instanceof Error && "status" in err
					? (err as { status: number }).status
					: undefined;
			if (status === 429 && attempt < MAX_RETRIES - 1) {
				const delay = 1000 * 2 ** attempt;
				log.debug(
					`[embeddings] Rate limited (429), retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`,
				);
				await abortableDelay(delay);
				continue;
			}
			throw err;
		}
	}

	throw lastError;
}

export async function flushEmbeddingCache(): Promise<void> {
	try {
		(await cachePromise)?.flush();
	} catch (error) {
		log.warn("[embeddings] Cache flush failed:", summarizeError(error));
	}
}

export async function clearEmbeddingCache(): Promise<void> {
	(await initEmbeddingCache())?.clear();
}

export async function generateEmbeddings(texts: string[]): Promise<number[][]> {
	const results: number[][] = [];
	const BATCH_SIZE = 10;

	for (let i = 0; i < texts.length; i += BATCH_SIZE) {
		const batch = texts.slice(i, i + BATCH_SIZE);
		const batchResults = await Promise.all(
			batch.map((text) => generateEmbedding(text)),
		);
		results.push(...batchResults);
	}

	return results;
}

export function cosineSimilarity(a: number[], b: number[]): number {
	if (a.length !== b.length) return 0;

	let dotProduct = 0;
	let normA = 0;
	let normB = 0;

	for (let i = 0; i < a.length; i++) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		dotProduct += x * y;
		normA += x * x;
		normB += y * y;
	}

	const denominator = Math.sqrt(normA) * Math.sqrt(normB);
	return denominator === 0 ? 0 : dotProduct / denominator;
}

export function findMostSimilar(
	query: number[],
	candidates: { embedding: number[] }[],
	threshold = 0.5,
): { index: number; score: number }[] {
	const scored = candidates
		.map((candidate, index) => ({
			index,
			score: cosineSimilarity(query, candidate.embedding),
		}))
		.filter((item) => item.score >= threshold);

	scored.sort((a, b) => b.score - a.score);
	return scored;
}
