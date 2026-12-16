import type { GoogleGenAI } from "@google/genai";
import { alertOwner, errorSummary } from "../alerts.ts";
import { log } from "../logger.ts";
import { recordMemoryUsage, type TokenUsage } from "../memory/usage-metrics.ts";
import {
	BACKGROUND_TIMEOUT_MS,
	CHAT_TIMEOUT_MS,
	throwIfOperationCancelled,
	withDeadline,
} from "../operation-deadline.ts";
import { FalChatProvider } from "../providers/fal.ts";
import {
	buildChatProvider,
	type ChatMessage,
	createChatProvider,
} from "../providers/index.ts";
import { withRetry } from "../utils.ts";
import { createDeepSeekClient, deepSeekCompletion } from "./deepseek-client.ts";
import { createGoogleClient } from "./google-client.ts";
import {
	cacheableText,
	getOpenAIClient,
	openaiReasoningConfig,
} from "./openai-client.ts";
import {
	requiredProviderSettings,
	resolveBackgroundModel,
	resolveBackgroundProvider,
	resolveOpenAIBackgroundReasoningEffort,
	supportProviderHasKey,
} from "./platform.ts";
import {
	providerUsage,
	usageForError,
	withUsageContext,
} from "./provider-usage.ts";

interface BackgroundOptions {
	allowChatFallback?: boolean;
	reasoning?: boolean;
	systemCachePrefixLength?: number;
}

interface BackgroundResult {
	text: string;
	usage: TokenUsage;
}

let backgroundAI: GoogleGenAI | null = null;
let warnedBackgroundFallback = false;

export async function generateResponse(
	systemPrompt: string,
	messages: ChatMessage[],
	dependencies = { provider: createChatProvider, timeoutMs: CHAT_TIMEOUT_MS },
): Promise<string> {
	const provider = dependencies.provider();
	try {
		return await withDeadline("chat response", dependencies.timeoutMs, () =>
			provider.generateResponse(systemPrompt, messages),
		);
	} catch (error) {
		await alertOwner(
			"chat-provider",
			`${provider.name} request failed: ${errorSummary(error)}`,
		);
		throw error;
	}
}

export function backgroundModelId(): string {
	return resolveBackgroundModel();
}

async function generateGeminiBackgroundResponse(
	systemPrompt: string,
	messages: ChatMessage[],
	model: string,
): Promise<BackgroundResult> {
	if (!backgroundAI)
		backgroundAI = createGoogleClient(undefined, BACKGROUND_TIMEOUT_MS);
	const response = await backgroundAI.models.generateContent({
		model,
		config: systemPrompt ? { systemInstruction: systemPrompt } : {},
		contents: messages.map((msg) => ({
			role: msg.role === "user" ? "user" : "model",
			parts: [{ text: msg.content }],
		})),
	});
	return {
		text: response.text ?? "",
		usage: providerUsage(response),
	};
}

async function generateOpenAIBackgroundResponse(
	systemPrompt: string,
	messages: ChatMessage[],
	model: string,
	options: BackgroundOptions,
): Promise<BackgroundResult> {
	const input = [
		...(systemPrompt
			? [
					{
						role: "system" as const,
						content: cacheableText(
							model,
							systemPrompt,
							options.systemCachePrefixLength,
						),
					},
				]
			: []),
		...messages.map((msg) => ({
			role: msg.role as "user" | "assistant",
			content:
				msg.role === "user"
					? cacheableText(model, msg.content, msg.cachePrefixLength)
					: msg.content,
		})),
	];
	const response = await getOpenAIClient().responses.create(
		{
			model,
			input,
			...(input.some((item) => Array.isArray(item.content))
				? { prompt_cache_options: { mode: "explicit" as const } }
				: {}),
			...openaiReasoningConfig(
				model,
				options.reasoning ? "low" : resolveOpenAIBackgroundReasoningEffort(),
			),
		},
		{ timeout: BACKGROUND_TIMEOUT_MS },
	);
	return {
		text: response.output_text ?? "",
		usage: providerUsage(response),
	};
}

async function generateDeepSeekBackgroundResponse(
	system: string,
	messages: ChatMessage[],
	options: BackgroundOptions,
): Promise<BackgroundResult> {
	const response = await deepSeekCompletion(
		createDeepSeekClient(),
		system,
		messages,
		{ thinking: options.reasoning, timeout: BACKGROUND_TIMEOUT_MS },
	);
	return {
		text: response.choices[0]?.message.content ?? "",
		usage: providerUsage(response),
	};
}

export async function generateBackgroundResponse(
	systemPrompt: string,
	messages: ChatMessage[],
	operation = "background",
	options: BackgroundOptions = {},
): Promise<string> {
	return (
		await generateBackgroundResponseWithModel(
			systemPrompt,
			messages,
			operation,
			options,
		)
	).text;
}

export async function generateBackgroundResponseWithModel(
	systemPrompt: string,
	messages: ChatMessage[],
	operation = "background",
	options: BackgroundOptions = {},
): Promise<{ text: string; model: string }> {
	return withDeadline("background generation", BACKGROUND_TIMEOUT_MS, () =>
		generateBackgroundWithinDeadline(
			systemPrompt,
			messages,
			operation,
			options,
		),
	);
}

async function generateBackgroundWithinDeadline(
	systemPrompt: string,
	messages: ChatMessage[],
	operation: string,
	options: BackgroundOptions,
): Promise<{ text: string; model: string }> {
	const provider = resolveBackgroundProvider();
	const model = backgroundModelId();
	const allowChatFallback =
		options.allowChatFallback ??
		process.env.BACKGROUND_FALLBACK_TO_CHAT !== "false";
	const inputChars =
		systemPrompt.length +
		messages.reduce((sum, message) => sum + message.content.length, 0);

	// Dedicated transports expose raw usage. Other adapters own retries and
	// report usage through the same context as their chat calls.
	function backgroundRequest(): (() => Promise<BackgroundResult>) | undefined {
		switch (provider) {
			case "deepseek":
				return () =>
					generateDeepSeekBackgroundResponse(systemPrompt, messages, options);
			case "fal":
				return () =>
					new FalChatProvider(
						model,
						"BACKGROUND_PROVIDER=fal",
						options.reasoning ?? false,
						BACKGROUND_TIMEOUT_MS,
					).generateResponseWithUsage(systemPrompt, messages);
			case "openai":
				return () =>
					generateOpenAIBackgroundResponse(
						systemPrompt,
						messages,
						model,
						options,
					);
			case "gemini":
				return () =>
					generateGeminiBackgroundResponse(systemPrompt, messages, model);
		}
	}
	if (supportProviderHasKey(provider)) {
		try {
			const dedicated = backgroundRequest();
			if (!dedicated) {
				const adapter = buildChatProvider(provider, model);
				const text = await withUsageContext({ operation, inputChars }, () =>
					adapter.generateResponse(systemPrompt, messages),
				);
				return { text, model: `${adapter.name}:${model}` };
			}

			let attempt = 0;
			const result = await withRetry(
				async () => {
					attempt++;
					const start = Date.now();
					try {
						const result = await dedicated();
						await recordMemoryUsage({
							operation,
							model: `${provider}:${model}`,
							status: "ok",
							attempt,
							inputChars,
							outputChars: result.text.length,
							durationMs: Date.now() - start,
							...result.usage,
						});
						return result;
					} catch (error) {
						await recordMemoryUsage({
							operation,
							model: `${provider}:${model}`,
							status: "error",
							...usageForError(error),
							attempt,
							inputChars,
							durationMs: Date.now() - start,
						});
						throw error;
					}
				},
				provider === "fal" ? 3 : 2,
				500,
			);
			return { text: result.text, model: `${provider}:${model}` };
		} catch (error) {
			throwIfOperationCancelled(error);
			if (!allowChatFallback) throw error;
			log.warn(
				"[background-model] Background model failed, falling back to chat provider:",
				error,
			);
		}
	} else if (!allowChatFallback) {
		throw new Error(
			`Missing API key for background provider ${provider}; chat fallback is disabled.`,
		);
	} else if (!warnedBackgroundFallback) {
		warnedBackgroundFallback = true;
		const missing = requiredProviderSettings(provider).join(" and ");
		log.warn(
			`[background-model] ${missing} not set — background memory work will use the configured chat provider.`,
		);
	}

	const chat = createChatProvider();
	const text = await withUsageContext(
		{ operation, fallback: true, inputChars },
		() => generateResponse(systemPrompt, messages),
	);
	return { text, model: `${chat.name}:${chat.model}` };
}
