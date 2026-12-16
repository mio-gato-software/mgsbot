import { measuredRetry } from "../ai/provider-usage.ts";
import { log } from "../logger.ts";
import { CHAT_TIMEOUT_MS, requestSignal } from "../operation-deadline.ts";
import { ProviderHttpError } from "../provider-http-error.ts";
import { resolveChatModel } from "../provider-options.ts";
import type { ChatMessage, ChatProvider } from "./types.ts";

interface AnthropicMessage {
	role: "user" | "assistant";
	content:
		| string
		| Array<
				| { type: "text"; text: string }
				| {
						type: "image" | "document";
						source: { type: "base64"; data: string; media_type: string };
				  }
		  >;
}

interface AnthropicResponse {
	content: Array<{
		type: string;
		text?: string;
	}>;
	usage?: {
		input_tokens: number;
		output_tokens: number;
	};
}

export class AnthropicChatProvider implements ChatProvider {
	readonly name = "anthropic";
	readonly inlineImages = true;
	model: string;

	private readonly apiKey: string;

	constructor(model?: string) {
		const apiKey = process.env.ANTHROPIC_API_KEY;
		if (!apiKey) {
			throw new Error(
				"ANTHROPIC_API_KEY is required when CHAT_PROVIDER=anthropic",
			);
		}
		this.apiKey = apiKey;
		this.model = model ?? resolveChatModel("anthropic");
	}

	async generateResponse(
		systemPrompt: string,
		messages: ChatMessage[],
	): Promise<string> {
		const anthropicMessages: AnthropicMessage[] = [];
		for (const message of messages) {
			if (message.role === "user" && message.mediaAttachment) {
				const { data, mimeType } = message.mediaAttachment;
				anthropicMessages.push({
					role: "user",
					content: [
						{
							type: mimeType === "application/pdf" ? "document" : "image",
							source: { type: "base64", data, media_type: mimeType },
						},
						{ type: "text", text: message.content },
					],
				});
				continue;
			}
			if (!message.content.trim()) continue;
			const previous = anthropicMessages.at(-1);
			if (
				previous?.role === message.role &&
				typeof previous.content === "string"
			) {
				previous.content += `\n\n${message.content}`;
			} else {
				anthropicMessages.push({
					role: message.role,
					content: message.content,
				});
			}
		}
		if (anthropicMessages[0]?.role === "assistant")
			anthropicMessages.unshift({
				role: "user",
				content:
					"The following assistant message is prior conversation context.",
			});

		log.debug(
			"[AnthropicChatProvider] Calling model",
			this.model,
			"with",
			anthropicMessages.length,
			"messages",
		);

		const data = await measuredRetry(`${this.name}:${this.model}`, async () => {
			const response = await fetch("https://api.anthropic.com/v1/messages", {
				method: "POST",
				headers: {
					"x-api-key": this.apiKey,
					"anthropic-version": "2023-06-01",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					model: this.model,
					max_tokens: 4096,
					system: systemPrompt,
					messages: anthropicMessages,
				}),
				signal: requestSignal(CHAT_TIMEOUT_MS),
			});
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new ProviderHttpError("Anthropic API error", response.status);
			}
			return (await response.json()) as AnthropicResponse;
		});

		if (data.usage) {
			log.debug(
				`[tokens:anthropic] in=${data.usage.input_tokens} out=${data.usage.output_tokens}`,
			);
		}

		return (
			data.content
				?.filter((block) => block.type === "text")
				.map((block) => block.text ?? "")
				.filter(Boolean)
				.join("\n") ?? ""
		);
	}
}
