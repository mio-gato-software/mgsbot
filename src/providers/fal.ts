import {
	measuredRetry,
	providerUsage,
	withFailedUsage,
} from "../ai/provider-usage.ts";
import { log } from "../logger.ts";
import { CHAT_TIMEOUT_MS, requestSignal } from "../operation-deadline.ts";
import { ProviderHttpError } from "../provider-http-error.ts";
import { resolveChatModel } from "../provider-options.ts";
import { ResearchFailure } from "../research-failure.ts";
import type { ChatMessage, ChatProvider } from "./types.ts";

interface FalResponse {
	output?: string;
	reasoning?: string;
	usage?: {
		cost?: number;
		prompt_tokens?: number;
		completion_tokens?: number;
		prompt_tokens_details?: {
			cached_tokens?: number;
			cache_write_tokens?: number;
		};
	};
	error?: string;
	partial?: boolean;
}

export class FalChatProvider implements ChatProvider {
	readonly name: string = "fal";
	readonly inlineImages = true;
	model: string;

	private readonly apiKey: string;

	constructor(
		model?: string,
		requiredFor = "CHAT_PROVIDER=fal",
		private readonly reasoning = true,
		private readonly timeoutMs = CHAT_TIMEOUT_MS,
	) {
		const apiKey = process.env.FAL_API_KEY;
		if (!apiKey) {
			throw new Error(`FAL_API_KEY is required when ${requiredFor}`);
		}
		this.apiKey = apiKey;
		this.model = model ?? resolveChatModel("fal");
	}

	async generateResponse(
		systemPrompt: string,
		messages: ChatMessage[],
	): Promise<string> {
		const data = await measuredRetry(`${this.name}:${this.model}`, () =>
			this.request(systemPrompt, messages),
		);
		return data.output ?? "";
	}

	// The background worker owns retries and telemetry for this path.
	async generateResponseWithUsage(
		systemPrompt: string,
		messages: ChatMessage[],
	) {
		const data = await this.request(systemPrompt, messages);
		return { text: data.output ?? "", usage: providerUsage(data) };
	}
	private async request(systemPrompt: string, messages: ChatMessage[]) {
		const prompt = messages
			.map((msg) =>
				msg.role === "user"
					? `User: ${msg.content}`
					: `Assistant: ${msg.content}`,
			)
			.join("\n");

		log.debug(
			"[FalChatProvider] Calling model",
			this.model,
			"with",
			messages.length,
			"messages",
		);

		const images: string[] = [];
		const pdfs: string[] = [];
		for (const { role, mediaAttachment } of messages) {
			if (role !== "user" || !mediaAttachment) continue;
			const { mimeType, data } = mediaAttachment;
			(mimeType === "application/pdf" ? pdfs : images).push(
				`data:${mimeType};base64,${data}`,
			);
		}
		const endpoint =
			images.length || pdfs.length
				? "https://fal.run/openrouter/router/vision"
				: "https://fal.run/openrouter/router";
		const response = await fetch(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Key ${this.apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: this.model,
				...(images.length ? { image_urls: images } : {}),
				...(pdfs.length ? { pdf_urls: pdfs } : {}),
				// A malformed surrogate from any upstream preview must not poison the request.
				system_prompt: systemPrompt.toWellFormed(),
				prompt: prompt.toWellFormed(),
				temperature: 0.7,
				reasoning: this.reasoning,
			}),
			signal: requestSignal(this.timeoutMs),
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new ProviderHttpError("fal.ai API error", response.status);
		}
		const result = (await response.json()) as FalResponse;
		if (result.error)
			throw withFailedUsage(
				new ResearchFailure("generation", "fal.ai reported a model error"),
				result,
			);
		if (!result.output?.trim() || result.partial)
			throw withFailedUsage(
				Object.assign(
					new ResearchFailure(
						"empty_response",
						`fal.ai returned empty or partial output for ${this.model}`,
					),
					{ status: 503 },
				),
				result,
			);

		if (result.usage) {
			log.debug(
				`[tokens:fal] in=${result.usage.prompt_tokens ?? 0} out=${result.usage.completion_tokens ?? 0} cost=${result.usage.cost ?? "?"}`,
			);
		}

		return result;
	}
}

export class FalOpenRouterChatProvider extends FalChatProvider {
	override readonly name = "openrouter/fal";

	constructor(model?: string) {
		super(
			model ?? resolveChatModel("openrouter"),
			"CHAT_PROVIDER=openrouter and OPENROUTER_TRANSPORT=fal",
		);
	}
}
