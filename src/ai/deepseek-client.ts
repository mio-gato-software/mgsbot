import OpenAI from "openai";
import { CHAT_TIMEOUT_MS, operationFetch } from "../operation-deadline.ts";
import type { ChatMessage } from "../providers/types.ts";
import { DEEPSEEK_FLASH } from "./platform.ts";

export function deepSeekKey() {
	const key = process.env.DEEPSEEK_API_KEY?.trim();
	if (!key) throw new Error("DEEPSEEK_API_KEY is required for DeepSeek");
	return key;
}

export function createDeepSeekClient() {
	return new OpenAI({
		baseURL: "https://api.deepseek.com",
		apiKey: deepSeekKey(),
		organization: null,
		project: null,
		timeout: CHAT_TIMEOUT_MS,
		maxRetries: 0,
		fetch: operationFetch,
	});
}

interface CompletionOptions {
	model?: string;
	thinking?: boolean;
	maxTokens?: number;
	json?: boolean;
	signal?: AbortSignal;
	timeout?: number;
}

// Callers own the retry budget and usage accounting for their operation.
export function deepSeekCompletion(
	client: OpenAI,
	system: string,
	history: ChatMessage[],
	options: CompletionOptions = {},
) {
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
	if (system) messages.push({ role: "system", content: system });
	for (const { role, content, mediaAttachment } of history) {
		if (role === "user" && mediaAttachment) {
			messages.push({
				role,
				content: [
					{ type: "text", text: content },
					{
						type: "image_url",
						image_url: {
							url: `data:${mediaAttachment.mimeType};base64,${mediaAttachment.data}`,
						},
					},
				],
			});
		} else messages.push({ role, content });
	}
	const request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming & {
		thinking: { type: "enabled" | "disabled" };
	} = {
		model: options.model ?? DEEPSEEK_FLASH,
		messages,
		stream: false,
		thinking: { type: options.thinking ? "enabled" : "disabled" },
		...(options.thinking
			? { reasoning_effort: "high" as const }
			: { temperature: 0 }),
		...(options.json
			? { response_format: { type: "json_object" as const } }
			: {}),
		max_tokens: options.maxTokens,
	};
	return client.chat.completions.create(request, {
		signal: options.signal,
		timeout: options.timeout ?? CHAT_TIMEOUT_MS,
	});
}
