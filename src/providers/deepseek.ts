import {
	createDeepSeekClient,
	deepSeekCompletion,
} from "../ai/deepseek-client.ts";
import { measuredRetry } from "../ai/provider-usage.ts";
import { describeImagePrompt } from "../ai/vision-prompt.ts";
import { isDeepSeekFlash, resolveChatModel } from "../provider-options.ts";
import type { ChatMessage, ChatProvider } from "./types.ts";

export class DeepSeekChatProvider implements ChatProvider {
	readonly name = "deepseek";
	readonly inlineImages = true;
	private readonly client = createDeepSeekClient();
	constructor(public model = resolveChatModel("deepseek")) {
		if (!isDeepSeekFlash(model))
			throw new Error("Select deepseek-flash for DeepSeek chat.");
	}
	async describeImage(data: string, mimeType: string, caption?: string) {
		const response = await measuredRetry(
			`${this.name}:${this.model}`,
			() =>
				deepSeekCompletion(
					this.client,
					"",
					[
						{
							role: "user",
							content: describeImagePrompt(caption),
							mediaAttachment: { data, mimeType },
						},
					],
					{ model: this.model },
				),
			"vision",
		);
		return response.choices[0]?.message.content || "[image description failed]";
	}
	async generateResponse(
		systemPrompt: string,
		messages: ChatMessage[],
	): Promise<string> {
		const response = await measuredRetry(`${this.name}:${this.model}`, () =>
			deepSeekCompletion(this.client, systemPrompt, messages, {
				model: this.model,
				thinking: true,
			}),
		);
		return response.choices[0]?.message.content ?? "";
	}
}
