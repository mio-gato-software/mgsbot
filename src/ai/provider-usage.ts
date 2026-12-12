import { AsyncLocalStorage } from "node:async_hooks";
import { recordMemoryUsage, type TokenUsage } from "../memory/usage-metrics.ts";
import { withRetry } from "../utils.ts";

interface UsageContext {
	operation: string;
	fallback?: boolean;
	inputChars?: number;
	systemPrefixLength?: number;
}

const context = new AsyncLocalStorage<UsageContext>();

export function withUsageContext<T>(
	scope: UsageContext,
	work: () => Promise<T>,
) {
	return context.run(scope, work);
}

export function systemPrefixLength() {
	return context.getStore()?.systemPrefixLength;
}

interface TokenDetails {
	cached_tokens?: number;
	cache_write_tokens?: number;
}
interface ProviderResponse {
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		input_tokens_details?: TokenDetails;
		output_tokens_details?: { reasoning_tokens?: number };
		prompt_tokens?: number;
		completion_tokens?: number;
		prompt_tokens_details?: TokenDetails;
		completion_tokens_details?: { reasoning_tokens?: number };
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
		cost?: number;
	} | null;
	usageMetadata?: {
		promptTokenCount?: number;
		candidatesTokenCount?: number;
		cachedContentTokenCount?: number;
		thoughtsTokenCount?: number;
	};
}

function count(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

// Allowlist numeric fields. Never persist arbitrary transport metadata.
export function providerUsage(response: ProviderResponse): TokenUsage {
	const u = response?.usage;
	const g = response?.usageMetadata;
	const details = u?.input_tokens_details ?? u?.prompt_tokens_details;
	const read = count(u?.cache_read_input_tokens);
	const write = count(u?.cache_creation_input_tokens);
	const input = count(
		u?.input_tokens ?? u?.prompt_tokens ?? g?.promptTokenCount,
	);
	return {
		// Anthropic reports ordinary input separately from cached input.
		inputTokens:
			input === undefined ? undefined : input + (read ?? 0) + (write ?? 0),
		outputTokens: count(
			u?.output_tokens ?? u?.completion_tokens ?? g?.candidatesTokenCount,
		),
		cachedInputTokens:
			read ?? count(details?.cached_tokens ?? g?.cachedContentTokenCount),
		cacheWriteTokens: write ?? count(details?.cache_write_tokens),
		reasoningTokens: count(
			u?.output_tokens_details?.reasoning_tokens ??
				u?.completion_tokens_details?.reasoning_tokens ??
				g?.thoughtsTokenCount,
		),
		reportedCost: count(u?.cost),
	};
}

// Some providers bill partial generations even when the output is unusable.
const failedUsage = new WeakMap<Error, TokenUsage>();
export function withFailedUsage<T extends Error>(
	error: T,
	response: ProviderResponse,
): T {
	failedUsage.set(error, providerUsage(response));
	return error;
}
export function usageForError(error: unknown) {
	return error instanceof Error ? failedUsage.get(error) : undefined;
}

// Create once per logical request and invoke inside the existing retry budget.
export function measuredAttempt<T extends ProviderResponse>(
	model: string,
	request: () => Promise<T>,
	operation = "chat",
) {
	let attempt = 0;
	return async () => {
		const scope = context.getStore();
		const start = Date.now();
		const fields = {
			model,
			operation: scope?.operation ?? operation,
			fallback: scope?.fallback,
			inputChars: scope?.inputChars,
			attempt: ++attempt,
		};
		try {
			const response = await request();
			void recordMemoryUsage({
				...fields,
				status: "ok",
				durationMs: Date.now() - start,
				...providerUsage(response),
			});
			return response;
		} catch (error) {
			void recordMemoryUsage({
				...fields,
				status: "error",
				...usageForError(error),
				durationMs: Date.now() - start,
			});
			throw error;
		}
	};
}

export function measuredRetry<T extends ProviderResponse>(
	model: string,
	request: () => Promise<T>,
	operation = "chat",
) {
	return withRetry(measuredAttempt(model, request, operation));
}
