import type {
	Content,
	GenerateContentResponse,
	GoogleGenAI,
	Part,
} from "@google/genai";
import { createGoogleClient } from "../ai/google-client.ts";
import { measuredRetry } from "../ai/provider-usage.ts";
import { log } from "../logger.ts";
import { CHAT_TIMEOUT_MS } from "../operation-deadline.ts";
import { resolveChatModel } from "../provider-options.ts";
import type { ChatMessage, ChatProvider } from "./types.ts";

function logTokenUsage(label: string, response: GenerateContentResponse): void {
	const usage = response.usageMetadata;
	if (!usage) return;
	log.info(
		`[tokens:${label}] in=${usage.promptTokenCount ?? 0} out=${usage.candidatesTokenCount ?? 0} total=${usage.totalTokenCount ?? 0}`,
	);
}

function messagesToContents(messages: ChatMessage[]): Content[] {
	return messages
		.filter((msg) => msg.content?.trim() || msg.mediaAttachment)
		.map((msg) => {
			const parts: Part[] = [];
			if (msg.content?.trim()) {
				parts.push({ text: msg.content });
			}
			if (msg.mediaAttachment) {
				parts.push({
					inlineData: {
						data: msg.mediaAttachment.data,
						mimeType: msg.mediaAttachment.mimeType,
					},
				});
			}
			return {
				role: msg.role === "user" ? "user" : "model",
				parts,
			};
		});
}

export class GeminiChatProvider implements ChatProvider {
	readonly name = "gemini";
	readonly inlineImages = true;
	model: string;
	private readonly ai: GoogleGenAI;

	constructor(model?: string) {
		const apiKey = process.env.GOOGLE_API_KEY;
		if (!apiKey) {
			throw new Error("GOOGLE_API_KEY is required when CHAT_PROVIDER=gemini");
		}
		this.ai = createGoogleClient(apiKey, CHAT_TIMEOUT_MS);
		this.model = model ?? resolveChatModel("gemini");
	}

	async generateResponse(
		systemPrompt: string,
		messages: ChatMessage[],
	): Promise<string> {
		const contents = messagesToContents(messages);

		if (contents.length === 0) {
			throw new Error(
				"No valid messages to send to Gemini API. The conversation history may be corrupted - please clear the chat memory.",
			);
		}

		log.debug(
			"[GeminiChatProvider] Calling model with",
			contents.length,
			"content entries",
		);

		const response = await measuredRetry(`${this.name}:${this.model}`, () =>
			this.ai.models.generateContent({
				model: this.model,
				config: {
					systemInstruction: systemPrompt,
				},
				contents,
			}),
		);
		logTokenUsage("generateResponse", response);

		const text = response.text ?? "";

		return text;
	}
}
