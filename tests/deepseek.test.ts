import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	classifyEditIntent,
	classifyGroupSocialIntent,
} from "../src/ai/classifiers.ts";
import { generateBackgroundResponseWithModel } from "../src/ai/core.ts";
import { analyzePdf } from "../src/ai/documents.ts";
import {
	hasAnyAiKey,
	resolveAiPlatform,
	resolveBackgroundModel,
	resolveBackgroundProvider,
	resolveClassifierModel,
	resolveClassifierProvider,
	resolveDocumentProvider,
	resolveEmbeddingModel,
	resolveEmbeddingProvider,
	resolveVisionProvider,
} from "../src/ai/platform.ts";
import { evaluateTypedQuestions } from "../src/ai/typed-classifier.ts";
import { generateEmbedding } from "../src/embeddings.ts";
import { isImageGenAvailable } from "../src/image/index.ts";
import { getQueryEmbedding } from "../src/memory/queries.ts";
import { itemNeedsReembed, reembedStaleMemory } from "../src/memory/reembed.ts";
import { buildPromptContext } from "../src/prompt/context.ts";
import { getSuppressedIds } from "../src/prompt/modes.ts";
import { rulesBehavior } from "../src/prompt/sections/rules.ts";
import {
	resolveChatProviderName,
	resolveImageProviderName,
	resolveSttProviderOrder,
	resolveTtsProviderName,
	validateProviderConfiguration,
} from "../src/provider-options.ts";
import { DeepSeekChatProvider } from "../src/providers/deepseek.ts";
import { supportsInlineImages } from "../src/providers/types.ts";
import { memoryPath } from "../src/runtime-paths.ts";
import { DeepSeekSttProvider } from "../src/stt/deepseek.ts";
import { transcribeAudio } from "../src/stt/index.ts";
import { buildWizardEnv } from "../src/wizard.ts";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const only = { DEEPSEEK_API_KEY: "test-deepseek" };
const requests: Request[] = [];
const replies: unknown[] = [];
function completion(content: string, finish_reason = "stop") {
	return { choices: [{ finish_reason, message: { content } }] };
}
beforeEach(() => {
	process.env = {
		PATH: originalEnv.PATH,
		MEMORY_DIR: originalEnv.MEMORY_DIR,
		...only,
	};
	requests.length = 0;
	replies.length = 0;
	globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input) === "data:,") return new Response("");
			requests.push(
				input instanceof Request
					? new Request(input, init)
					: new Request(String(input), init),
			);
			return Response.json(replies.shift() ?? {});
		},
		{ preconnect: originalFetch.preconnect },
	);
});
afterEach(() => {
	process.env = { ...originalEnv };
	globalThis.fetch = originalFetch;
});

test("a single DeepSeek key enables only supported features, including structured decisions", () => {
	expect(hasAnyAiKey(only)).toBe(true);
	expect(hasAnyAiKey({ DEEPSEEK_API_KEY: " " })).toBe(false);
	expect(validateProviderConfiguration(only).errors).toEqual([]);
	expect(resolveAiPlatform(only)).toBe("deepseek");
	expect(resolveChatProviderName()).toBe("deepseek");
	expect(resolveBackgroundModel()).toBe("deepseek-flash");
	expect(resolveClassifierModel()).toBe("deepseek-flash");
	expect(resolveVisionProvider()).toBe("deepseek");
	expect(resolveDocumentProvider()).toBe("deepseek");
	expect(resolveSttProviderOrder()).toEqual(["deepseek"]);
	expect(resolveTtsProviderName()).toBeNull();
	expect(isImageGenAvailable()).toBe(false);
	expect(resolveEmbeddingProvider()).toBe("none");
	expect(
		validateProviderConfiguration({
			...only,
			DEEPSEEK_MODEL: "deepseek-v4-pro",
		}).errors.join(),
	).toContain("deepseek-flash");
	expect(() => new DeepSeekChatProvider("deepseek-v4-pro")).toThrow(
		"deepseek-flash",
	);
});

test("each feature can override the platform and still requires its own credentials", () => {
	const mixed = {
		...only,
		AI_PLATFORM: "deepseek",
		OPENAI_API_KEY: "openai",
		GOOGLE_API_KEY: "google",
		FAL_API_KEY: "fal",
		IMAGE_PROVIDER: "fal",
		EMBEDDING_PROVIDER: "openai",
		EMBEDDING_MODEL: "vector-example",
		STT_PROVIDER: "gemini",
		VISION_PROVIDER: "gemini",
		DOCUMENT_PROVIDER: "openai",
		BACKGROUND_PROVIDER: "fal",
		BACKGROUND_MODEL: "background-example",
	};
	expect(validateProviderConfiguration(mixed).errors).toEqual([]);
	expect(resolveChatProviderName(mixed)).toBe("deepseek");
	expect(resolveImageProviderName(mixed)).toBe("fal");
	expect(resolveEmbeddingProvider(mixed)).toBe("openai");
	expect(resolveEmbeddingModel(mixed)).toBe("vector-example");
	expect(resolveVisionProvider(mixed)).toBe("gemini");
	expect(resolveDocumentProvider(mixed)).toBe("openai");
	expect(resolveSttProviderOrder(mixed)).toEqual(["gemini"]);
	expect(resolveBackgroundProvider(mixed)).toBe("fal");
	expect(resolveBackgroundModel(mixed)).toBe("background-example");
	expect(resolveClassifierProvider(mixed)).toBe("deepseek");
	expect(
		resolveClassifierProvider({
			...mixed,
			CLASSIFIER_PROVIDER: "openai-decisions",
		}),
	).toBe("openai-decisions");
	expect(
		resolveClassifierProvider({
			...mixed,
			AI_PLATFORM: "openai",
			CLASSIFIER_PROVIDER: "deepseek",
		}),
	).toBe("deepseek");
	expect(resolveAiPlatform({ ...only, OPENAI_API_KEY: "openai" })).toBe(
		"openai",
	);
	expect(
		validateProviderConfiguration({
			...only,
			IMAGE_PROVIDER: "fal",
			EMBEDDING_PROVIDER: "gemini",
		}).errors,
	).toHaveLength(2);
	expect(
		validateProviderConfiguration({
			OPENAI_API_KEY: "example",
			CLASSIFIER_PROVIDER: "deepseek",
		}).errors.join(),
	).toContain("DEEPSEEK_API_KEY");
});

test("the setup wizard saves a standalone DeepSeek configuration", () => {
	const result = buildWizardEnv(
		{
			botToken: "123:example",
			googleApiKey: "",
			openaiApiKey: "",
			deepseekApiKey: " test-deepseek ",
			openaiModel: "",
			geminiModel: "",
			ownerUserId: "123",
			language: "es",
		},
		{},
	);
	expect(result).toContain("DEEPSEEK_API_KEY=test-deepseek");
	expect(result).not.toContain("AI_PLATFORM=");
	expect(result).not.toContain("CHAT_PROVIDER=");
});

test("Flash receives a user image inline unless a separate vision provider is selected", async () => {
	const provider = new DeepSeekChatProvider();
	expect(supportsInlineImages(provider)).toBe(true);
	replies.push(completion("A blue square."));
	const mediaAttachment = { mimeType: "image/png", data: "cGl4ZWxz" };
	await provider.generateResponse("System", [
		{ role: "assistant", content: "Earlier", mediaAttachment },
		{ role: "user", content: "What shape?", mediaAttachment },
	]);
	expect(await requests[0]?.json()).toMatchObject({
		model: "deepseek-flash",
		messages: [
			{ role: "system", content: "System" },
			{ role: "assistant", content: "Earlier" },
			{
				role: "user",
				content: [
					{ type: "text", text: "What shape?" },
					{
						type: "image_url",
						image_url: { url: "data:image/png;base64,cGl4ZWxz" },
					},
				],
			},
		],
	});
	process.env.VISION_PROVIDER = "openai";
	expect(supportsInlineImages(provider)).toBe(false);
});

test("no image generation or edit instructions even in full access mode", async () => {
	const ctx = buildPromptContext({
		relevantEpisodes: [],
		relevantFacts: [],
		userAttachedImage: true,
		allowPhotoRequest: true,
		shouldGenerateImage: true,
	});
	ctx.mode.fullAccess = true;
	const prompt = await rulesBehavior.render(ctx);
	expect(prompt).toContain("analyze attached photos");
	const suppressed = getSuppressedIds(ctx);
	expect(suppressed.has("image.fullAccess")).toBe(true);
	expect(suppressed.has("image.editUserAttached")).toBe(true);
});

test("Flash handles multi-turn group decisions and negative edit requests without a second provider", async () => {
	replies.push(
		completion(
			JSON.stringify({
				answers: {
					addressing: {
						type: "choice",
						choice: "continuation",
						confidence: 0.9,
					},
					action: { type: "choice", choice: "respond", confidence: 0.8 },
				},
			}),
		),
		completion(
			JSON.stringify({ answers: { edit: { type: "noul", noul: 0.05 } } }),
		),
	);
	const answer = await classifyGroupSocialIntent({
		mode: "message",
		botName: "Luz",
		currentSpeaker: "Ana",
		currentMessage: "¿Y el de ayer?",
		lastBotMessage: "El tren de hoy llegó a las cuatro.",
		recentMessages: [],
	});
	expect(answer).toEqual({
		addressing: "continuation",
		action: "respond",
		confidence: 0.8,
	});
	expect(
		await classifyEditIntent("Déjala como está. ¿Qué dice el cartel?"),
	).toBe(false);
	expect(requests).toHaveLength(2);
	for (const request of requests) {
		expect(request.url).toBe("https://api.deepseek.com/chat/completions");
		expect(request.headers.get("Authorization")).toBe("Bearer test-deepseek");
		expect(await request.clone().json()).toMatchObject({
			model: "deepseek-flash",
			response_format: { type: "json_object" },
			thinking: { type: "disabled" },
		});
	}
	expect(await requests[0]?.text()).toContain("El tren de hoy");
});

test("rejects invalid structured decisions and uses Flash for the text fallback", async () => {
	const questions = {
		topic: {
			type: "choice" as const,
			instructions: "Classify the topic.",
			criteria: { other: "Another topic." },
		},
	};
	for (const topic of [
		{ type: "choice", choice: "unknown", confidence: 1 },
		{ type: "choice", choice: "other", confidence: 2 },
		{ type: "noul", noul: 0.9 },
		undefined,
	]) {
		replies.push(completion(JSON.stringify({ answers: { topic } })));
		expect(await evaluateTypedQuestions({}, questions)).toBeNull();
	}
	replies.push(completion("{}", "length"), completion("yes"));
	expect(await classifyEditIntent("¿Me la dejarías en blanco y negro?")).toBe(
		true,
	);
	expect(await requests.at(-1)?.json()).toMatchObject({
		model: "deepseek-flash",
		max_tokens: 5,
		thinking: { type: "disabled" },
	});
});

test("memory work and text retrieval continue without rebuilding existing vectors", async () => {
	expect(await generateEmbedding("comet")).toEqual([]);
	expect(
		await getQueryEmbedding([{ role: "user", content: "comet", timestamp: 0 }]),
	).toEqual({ text: "comet", embedding: [] });
	const configPath = memoryPath("previous-embedding.json");
	await Bun.write(
		configPath,
		'{"provider":"openai","model":"example","dim":3}',
	);
	expect(
		await reembedStaleMemory({ force: true, paths: { configPath } }),
	).toMatchObject({ ran: false, reason: "disabled" });
	expect(await Bun.file(configPath).json()).toEqual({
		provider: "openai",
		model: "example",
		dim: 3,
	});
	expect(
		itemNeedsReembed(
			{ embedding: [] },
			{ provider: "openai", model: "example", dim: 3 },
		),
	).toBe(true);
	expect(requests).toHaveLength(0);
	replies.push(completion("Summary"));
	expect(
		await generateBackgroundResponseWithModel(
			"Summarize",
			[{ role: "user", content: "Context" }],
			"test-background",
			{ allowChatFallback: false },
		),
	).toEqual({ text: "Summary", model: "deepseek:deepseek-flash" });
	expect(await requests[0]?.json()).toMatchObject({
		model: "deepseek-flash",
		thinking: { type: "disabled" },
	});
});

test("PDF analysis uses temporary layout recognition and deletes the upload on failure", async () => {
	const path = memoryPath("deepseek-example.pdf");
	await Bun.write(path, "synthetic PDF");
	replies.push(
		{ id: "file-example" },
		{ object: "response", output: [] },
		{ deleted: true },
	);
	await expect(analyzePdf(path)).rejects.toThrow("empty PDF analysis");
	expect(requests.map((r) => [r.method, r.url])).toEqual([
		["POST", "https://api.deepseek.com/files"],
		["POST", "https://api.deepseek.com/responses"],
		["DELETE", "https://api.deepseek.com/files/file-example"],
	]);
	const body = await requests[0]?.formData();
	expect(body?.get("purpose")).toBe("rich_layout_recognition");
	expect(body?.get("expires_after[seconds]")).toBe("3600");
	expect(await requests[1]?.json()).toMatchObject({
		model: "deepseek-flash",
		store: false,
	});
});

test("an unreadable layout triggers one text-only PDF parse with separate cleanup", async () => {
	const path = memoryPath("short.pdf");
	await Bun.write(path, "synthetic PDF");
	const result = (text: string) => ({
		object: "response",
		output: [
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text, annotations: [] }],
			},
		],
	});
	replies.push(
		{ id: "layout" },
		result("[NO_READABLE_PDF_CONTENT]"),
		{ deleted: true },
		{ id: "text" },
		result("Order 42"),
		{ deleted: true },
	);
	expect(await analyzePdf(path)).toContain("Order 42");
	expect(requests.map((r) => r.method)).toEqual([
		"POST",
		"POST",
		"DELETE",
		"POST",
		"POST",
		"DELETE",
	]);
	expect((await requests[3]?.formData())?.get("purpose")).toBe(
		"text_recognition",
	);
	expect(requests[2]?.url).toEndWith("/files/layout");
	expect(requests[5]?.url).toEndWith("/files/text");
});

test("DeepSeek transcription accepts a voice note and reads the transcript", async () => {
	const path = memoryPath("example.ogg");
	await Bun.write(path, "synthetic audio");
	replies.push({ text: "  Mañana a las ocho. " });
	expect(await new DeepSeekSttProvider().transcribe(path)).toBe(
		"Mañana a las ocho.",
	);
	expect(requests[0]?.url).toBe("https://api.deepseek.com/v1/tools/asr");
	expect((await requests[0]?.formData())?.get("file")).toBeInstanceOf(File);
});

test("automatic STT skips incompatible media before upload and respects an explicit selection", async () => {
	const path = memoryPath("example.mp3");
	await Bun.write(path, "synthetic audio");
	Object.assign(process.env, {
		AI_PLATFORM: "deepseek",
		FAL_API_KEY: "example",
	});
	replies.push({ text: "Example" });
	expect(await transcribeAudio(path, "audio/mpeg")).toBe("Example");
	expect(requests[0]?.url).toContain("fal.run");
	process.env.STT_PROVIDER = "deepseek";
	expect(await transcribeAudio(path, "audio/mpeg")).toBe(
		"[transcription failed]",
	);
	expect(requests).toHaveLength(1);
	const provider = new DeepSeekSttProvider();
	expect(provider.accepts("audio/ogg; codecs=opus", 50)).toBe(true);
	expect(provider.accepts("audio/wav", 9 * 1024 * 1024)).toBe(false);
});

test("other chat adapters can handle background, decisions and documents independently of Flash", async () => {
	Object.assign(process.env, {
		AI_PLATFORM: "deepseek",
		OPENROUTER_API_KEY: "example",
		ANTHROPIC_API_KEY: "example",
		BACKGROUND_PROVIDER: "anthropic",
		BACKGROUND_MODEL: "summary-example",
		CLASSIFIER_PROVIDER: "openrouter",
		CLASSIFIER_MODEL: "decision-example",
		DOCUMENT_PROVIDER: "anthropic",
		DOCUMENT_MODEL: "pdf-example",
	});
	replies.push(
		{ content: [{ type: "text", text: "Summary" }] },
		completion("yes"),
		{ content: [{ type: "text", text: "Document" }] },
	);
	expect(
		await generateBackgroundResponseWithModel(
			"Summarize",
			[{ role: "user", content: "Context" }],
			"test-background",
			{ allowChatFallback: false },
		),
	).toEqual({ text: "Summary", model: "anthropic:summary-example" });
	expect(await classifyEditIntent("¿Me la dejarías en blanco y negro?")).toBe(
		true,
	);
	const path = memoryPath("adapter-example.pdf");
	await Bun.write(path, "synthetic PDF");
	expect(await analyzePdf(path)).toBe("Document");
	expect(requests.map((r) => new URL(r.url).hostname)).toEqual([
		"api.anthropic.com",
		"openrouter.ai",
		"api.anthropic.com",
	]);
	expect(
		await Promise.all(
			requests.map(async (r) => ((await r.json()) as { model: string }).model),
		),
	).toEqual(["summary-example", "decision-example", "pdf-example"]);
	expect(resolveChatProviderName()).toBe("deepseek");
});
