import { afterEach, expect, spyOn, test } from "bun:test";
import { generateBackgroundResponse } from "../src/ai/core.ts";
import { evaluateConversationChunk } from "../src/ai/evaluation.ts";
import { cacheableText } from "../src/ai/openai-client.ts";
import {
	measuredAttempt,
	providerUsage,
	withUsageContext,
} from "../src/ai/provider-usage.ts";
import { interpretRequest } from "../src/commitments/requests.ts";
import { generateEmbedding } from "../src/embeddings.ts";
import {
	loadMemoryUsage,
	summarizeMemoryUsage,
} from "../src/memory/usage-metrics.ts";
import { withSharedOperationSignal } from "../src/operation-deadline.ts";
import { FalChatProvider } from "../src/providers/fal.ts";
import { OpenAIChatProvider } from "../src/providers/openai.ts";
import { withRetry } from "../src/utils.ts";
import { generateWithWebSearch } from "../src/web-conversation.ts";

const original = { ...process.env };
let transport: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
	transport?.mockRestore();
	process.env = { ...original };
});

function configure(
	fetcher: (
		body: Record<string, unknown>,
		signal?: AbortSignal | null,
	) => Promise<Response>,
) {
	Object.assign(process.env, {
		OPENAI_API_KEY: "test",
		FAL_API_KEY: "test",
		PROMOTION_METRICS: "true",
		BACKGROUND_PROVIDER: "openai",
		BACKGROUND_MODEL: "gpt-6-luna",
		BACKGROUND_FALLBACK_TO_CHAT: "false",
		EMBEDDING_PROVIDER: "openai",
		EMBEDDING_MODEL: "test-vector",
		OPENAI_PROMPT_CACHE: "true",
	});
	transport = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (_url: unknown, init?: RequestInit) =>
				fetcher(JSON.parse(String(init?.body)), init?.signal),
			{ preconnect: globalThis.fetch.preconnect },
		),
	);
}
function answer(text: string) {
	return Response.json({
		object: "response",
		status: "completed",
		output: [
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text, annotations: [] }],
			},
		],
		usage: {
			input_tokens: 1600,
			output_tokens: 10,
			input_tokens_details: { cached_tokens: 1200, cache_write_tokens: 50 },
		},
	});
}
type Body = {
	input: {
		role: string;
		content: string | { text: string; prompt_cache_breakpoint?: unknown }[];
	}[];
	prompt_cache_options?: unknown;
};

test("direct extraction marks only shared instructions and preserves every character", async () => {
	const bodies: Body[] = [];
	configure(async (body) => {
		bodies.push(body as Body);
		return answer('{"summary":"Nothing new","importance":1,"facts":[]}');
	});
	const run = () =>
		evaluateConversationChunk("Ana: ¿Qué hora es?", [], {
			speakers: [{ name: "Ana", ref: "P1" }],
		});
	await run();
	process.env.OPENAI_PROMPT_CACHE = "false";
	await run();
	const cached = bodies[0];
	const plain = bodies[1];
	const content = cached?.input[1]?.content;
	if (!Array.isArray(content)) throw Error("expected blocks");
	expect(content).toHaveLength(2);
	expect(content[0]?.prompt_cache_breakpoint).toEqual({ mode: "explicit" });
	expect(content[0]?.text).not.toContain("SPEAKERS IN THIS CONVERSATION");
	expect(content[1]?.text).toContain("Ana: ¿Qué hora es?");
	expect(content[1]?.prompt_cache_breakpoint).toBeUndefined();
	expect(cached?.prompt_cache_options).toEqual({ mode: "explicit" });
	expect(plain?.prompt_cache_options).toBeUndefined();
	expect({
		...cached,
		prompt_cache_options: undefined,
		input: [
			cached?.input[0],
			{ role: "user", content: content.map((p) => p.text).join("") },
		],
	}).toMatchObject(plain ?? {});
	expect(cacheableText("unknown-model", "abc", 1)).toBe("abc");
});

test("agenda clock movement is opt-in and keeps the original date, voice and authorization context", async () => {
	const bodies: Body[] = [];
	configure(async (body) => {
		bodies.push(body as Body);
		return answer('{"actions":[]}');
	});
	const request = {
		chatId: 1,
		userId: 1,
		userName: "Ana",
		messageId: 1,
		text: "Sí, a esa hora.",
		voice: true,
	};
	const context = '{"pendingRequest":"¿Te aviso a las ocho?"}';
	for (const enabled of ["false", "true"]) {
		process.env.AGENDA_STABLE_PREFIX = enabled;
		await interpretRequest(request, context, Date.UTC(2026, 11, 12, 15, 30));
	}
	const first = bodies[0]?.input[0]?.content;
	const second = bodies[1]?.input[0]?.content;
	if (typeof first !== "string" || !Array.isArray(second))
		throw Error("incorrect wire format");
	expect(first.split("\n")[3]).toStartWith("Now: ");
	expect(second[0]?.text).not.toContain("Now: ");
	expect(second[1]?.text).toContain(context);
	expect(
		second
			.map((p) => p.text)
			.join("")
			.split("\n")
			.sort(),
	).toEqual(first.split("\n").sort());
	expect(bodies[0]?.input[1]).toEqual(bodies[1]?.input[1]);
});

test("lookup prefixes exclude the budget and preserve evidence on later steps", async () => {
	const bodies: Body[] = [];
	configure(async (body) => {
		bodies.push(body as Body);
		return answer(
			bodies.length === 1
				? '[WEB_READ]{"urls":["https://example.org/"],"notice":"Voy a ver."}[/WEB_READ]'
				: "Listo",
		);
	});
	process.env.OPENAI_LOOKUP_PROMPT_CACHE = "true";
	const provider = new OpenAIChatProvider("gpt-6.2-sol");
	await generateWithWebSearch({
		systemPrompt: "Be helpful.",
		messages: [{ role: "user", content: "Consulta la página." }],
		chatId: 1,
		generate: provider.generateResponse.bind(provider),
		announce: async () => {},
		useCachedContext: false,
		web: {
			isEnabled: () => false,
			read: async () => "Page evidence",
			context: async () => "",
			refreshHeadlines: async () => {},
			search: async () => "",
		},
		weather: {
			isEnabled: () => false,
			instructions: () => "",
			lookup: async () => "",
		},
	});
	const a = bodies[0]?.input[0]?.content,
		b = bodies[1]?.input[0]?.content;
	if (!Array.isArray(a) || !Array.isArray(b)) throw Error("expected blocks");
	expect(a[0]).toEqual(b[0]);
	expect(a[1]?.text).toContain("remaining: 8");
	expect(b[1]?.text).toContain("remaining: 7");
	expect(bodies[1]?.input.at(-1)?.content).toContain("Page evidence");
});

test("fal background and chat each count once, preserving cost, reads, writes and privacy", async () => {
	configure(async () =>
		Response.json({
			output: "secret response",
			usage: {
				prompt_tokens: 1500,
				completion_tokens: 15,
				prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 150 },
				cost: 0.003,
			},
		}),
	);
	process.env.BACKGROUND_PROVIDER = "fal";
	process.env.BACKGROUND_MODEL = "test-fal-metrics";
	await generateBackgroundResponse("secret system", [], "test-fal-background");
	await new FalChatProvider("test-fal-metrics").generateResponse(
		"secret system",
		[],
	);
	const records = (await loadMemoryUsage()).filter(
		(r) => r.model === "fal:test-fal-metrics",
	);
	expect(records.map((r) => r.operation)).toEqual([
		"test-fal-background",
		"chat",
	]);
	for (const r of records)
		expect(r).toMatchObject({
			inputTokens: 1500,
			outputTokens: 15,
			cachedInputTokens: 800,
			cacheWriteTokens: 150,
			reportedCost: 0.003,
		});
	expect(JSON.stringify(records)).not.toContain("secret");
});

test("missing counters stay distinct from zeros across retries, fallbacks and providers", async () => {
	process.env.PROMOTION_METRICS = "true";
	let n = 0;
	const request = measuredAttempt("test:usage", async () => {
		if (++n === 1)
			throw Object.assign(new Error("unavailable"), { status: 503 });
		return {
			usage: {
				input_tokens: 1250,
				input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
				cost: 0,
			},
		};
	});
	await withUsageContext({ operation: "test-retry", fallback: true }, () =>
		withRetry(request, 2, 1),
	);
	const summary = summarizeMemoryUsage(
		(await loadMemoryUsage()).filter((r) => r.model === "test:usage"),
	);
	expect(summary.groups["test-retry / test:usage"]).toMatchObject({
		calls: 2,
		errors: 1,
		retries: 1,
		fallbacks: 2,
		knownReadCalls: 1,
		knownWriteCalls: 1,
		knownCostCalls: 1,
		readCoveredInputTokens: 1250,
		cachedInputTokens: 0,
	});
	expect(
		providerUsage({
			usageMetadata: {
				promptTokenCount: 30,
				cachedContentTokenCount: 20,
				thoughtsTokenCount: 4,
			},
		}),
	).toMatchObject({
		inputTokens: 30,
		cachedInputTokens: 20,
		reasoningTokens: 4,
	});
	expect(
		providerUsage({
			usage: {
				input_tokens: 3,
				cache_read_input_tokens: 5,
				cache_creation_input_tokens: 2,
			},
		}).inputTokens,
	).toBe(10);
	expect(
		providerUsage({ usage: { cost: Number.NaN } }).reportedCost,
	).toBeUndefined();
});

test("concurrent cold embeddings share work with independent cancellation and vectors", async () => {
	let calls = 0;
	const start = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	configure(async (_body, signal) => {
		calls++;
		start.resolve();
		await release.promise;
		signal?.throwIfAborted();
		return Response.json({
			data: [{ embedding: [1, 2] }],
			usage: { prompt_tokens: 3 },
		});
	});
	const key = "identical cold vector";
	const controller = new AbortController();
	const first = withSharedOperationSignal(controller.signal, () =>
		generateEmbedding(key),
	);
	const others = Promise.all(
		Array.from({ length: 4 }, () => generateEmbedding(key)),
	);
	await start.promise;
	controller.abort();
	await expect(first).rejects.toThrow();
	release.resolve();
	const results = await others;
	expect(calls).toBe(1);
	expect(results[0]).not.toBe(results[1]);
	expect(await generateEmbedding(key)).toEqual([1, 2]);
	expect(calls).toBe(1);
	await generateEmbedding(`${key} `);
	expect(calls).toBe(2);
	const stats = summarizeMemoryUsage(
		(await loadMemoryUsage()).filter((r) => r.model === "openai:test-vector"),
	);
	expect(stats.coalescedEmbeddings).toBe(4);
	expect(stats.embeddingCache).toEqual({ lookups: 7, hits: 1 });
	expect(stats.groups["embedding / openai:test-vector"]?.calls).toBe(2);
});

test("a failed shared embedding is removed before the next request", async () => {
	let calls = 0;
	configure(async () =>
		++calls === 1
			? new Response("invalid", { status: 400 })
			: Response.json({ data: [{ embedding: [2, 3] }] }),
	);
	const run = () => generateEmbedding("retry after shared failure");
	expect(
		(await Promise.allSettled([run(), run()])).map((r) => r.status),
	).toEqual(["rejected", "rejected"]);
	expect(await run()).toEqual([2, 3]);
	expect(calls).toBe(2);
});

test("a rejected fal response retains provider-reported spend without logging its text", async () => {
	configure(async () =>
		Response.json({
			error: "private failure",
			usage: { cost: 0.002, prompt_tokens: 500 },
		}),
	);
	process.env.BACKGROUND_PROVIDER = "fal";
	await expect(
		generateBackgroundResponse("private input", [], "test-failed-cost"),
	).rejects.toThrow("model error");
	const records = (await loadMemoryUsage()).filter(
		(r) => r.operation === "test-failed-cost",
	);
	expect(records).toHaveLength(1);
	expect(records[0]).toMatchObject({
		status: "error",
		inputTokens: 500,
		reportedCost: 0.002,
	});
	expect(JSON.stringify(records)).not.toContain("private");
});

test("cancelling every embedding waiter aborts the shared transport and releases the key", async () => {
	const started = Promise.withResolvers<void>();
	const aborted = Promise.withResolvers<void>();
	let count = 0;
	configure(async (_body, signal) => {
		if (++count > 1) return Response.json({ data: [{ embedding: [4, 5] }] });
		started.resolve();
		return new Promise<Response>((_, reject) =>
			signal?.addEventListener(
				"abort",
				() => {
					aborted.resolve();
					reject(signal.reason);
				},
				{ once: true },
			),
		);
	});
	const controller = new AbortController();
	const key = "cancel all waiters";
	const pending = withSharedOperationSignal(controller.signal, () =>
		Promise.allSettled([generateEmbedding(key), generateEmbedding(key)]),
	);
	await started.promise;
	controller.abort();
	await aborted.promise;
	expect((await pending).every((r) => r.status === "rejected")).toBeTrue();
	expect(await generateEmbedding(key)).toEqual([4, 5]);
	expect(count).toBe(2);
});

test("primary and fallback operations stay isolated across concurrent chat requests", async () => {
	configure(async () => answer("ok"));
	const provider = new OpenAIChatProvider("test-usage-isolation");
	const run = () =>
		provider.generateResponse("system", [
			{ role: "user", content: "question" },
		]);
	await Promise.all([
		withUsageContext({ operation: "test-fallback", fallback: true }, run),
		run(),
	]);
	const entries = (await loadMemoryUsage()).filter(
		(r) => r.model === "openai:test-usage-isolation",
	);
	expect(entries).toHaveLength(2);
	expect(entries.find((r) => r.operation === "test-fallback")).toMatchObject({
		fallback: true,
		cacheWriteTokens: 50,
		cachedInputTokens: 1200,
	});
	expect(entries.find((r) => r.operation === "chat")?.fallback).toBeUndefined();
});
