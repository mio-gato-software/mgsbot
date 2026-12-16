import type OpenAI from "openai";
import {
	cacheableText,
	getOpenAIClient,
	openaiReasoningConfig,
} from "../ai/openai-client.ts";
import { measuredRetry, systemPrefixLength } from "../ai/provider-usage.ts";
import { describeImagePrompt } from "../ai/vision-prompt.ts";
import { log } from "../logger.ts";
import { CHAT_TIMEOUT_MS } from "../operation-deadline.ts";
import { resolveChatModel } from "../provider-options.ts";
import type { ChatMessage, ChatProvider } from "./types.ts";

// Deliberately not extending OpenAiCompatibleChatProvider: this uses the
// OpenAI SDK's Responses API, not the chat-completions HTTP shape.
export class OpenAIChatProvider implements ChatProvider {
	readonly name = "openai";
	readonly inlineImages = true;
	model: string;

	private readonly client: OpenAI;

	constructor(model?: string) {
		const apiKey = process.env.OPENAI_API_KEY;
		if (!apiKey) {
			throw new Error("OPENAI_API_KEY is required when CHAT_PROVIDER=openai");
		}
		this.client = getOpenAIClient();
		this.model = model ?? resolveChatModel("openai");
	}

	async generateResponse(
		systemPrompt: string,
		messages: ChatMessage[],
	): Promise<string> {
		const system = cacheableText(
			this.model,
			systemPrompt,
			systemPrefixLength(),
		);
		const input = [
			{ role: "system" as const, content: system },
			...messages.map((msg) => ({
				role: msg.role as "user" | "assistant",
				content:
					msg.mediaAttachment && msg.role === "user"
						? [
								{ type: "input_text" as const, text: msg.content },
								{
									type: "input_image" as const,
									image_url: `data:${msg.mediaAttachment.mimeType};base64,${msg.mediaAttachment.data}`,
									detail: "auto" as const,
								},
							]
						: msg.content,
			})),
		];

		log.debug(
			"[OpenAIChatProvider] Calling model",
			this.model,
			"with",
			messages.length,
			"messages",
		);

		const response = await measuredRetry(`${this.name}:${this.model}`, () =>
			this.client.responses.create(
				{
					model: this.model,
					input,
					...(Array.isArray(system)
						? { prompt_cache_options: { mode: "explicit" as const } }
						: {}),
					...openaiReasoningConfig(this.model),
				},
				{ timeout: CHAT_TIMEOUT_MS },
			),
		);

		const text = response.output_text ?? "";

		if (response.usage) {
			log.debug(
				`[tokens:openai] in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
			);
		}

		return text;
	}

	async describeImage(
		imageBase64: string,
		mimeType: string,
		caption?: string,
	): Promise<string> {
		const prompt = describeImagePrompt(caption);

		log.debug("[OpenAIChatProvider] describeImage using model", this.model);

		const response = await measuredRetry(
			`${this.name}:${this.model}`,
			() =>
				this.client.responses.create(
					{
						model: this.model,
						input: [
							{
								role: "user",
								content: [
									{ type: "input_text", text: prompt },
									{
										type: "input_image",
										image_url: `data:${mimeType};base64,${imageBase64}`,
										detail: "auto",
									},
								],
							},
						],
						...openaiReasoningConfig(this.model),
					},
					{ timeout: CHAT_TIMEOUT_MS },
				),
			"vision",
		);

		const text = response.output_text ?? "";

		return text;
	}
}
