import { extname } from "node:path";
import { toFile } from "openai";
import { getOpenAIClient } from "../ai/openai-client.ts";
import { resolveOpenAISttModel } from "../ai/platform.ts";
import { log } from "../logger.ts";
import { isTutorActive } from "../prompt/modes.ts";
import type { SttProvider } from "./types.ts";

export class OpenAISttProvider implements SttProvider {
	readonly name = "openai";

	async transcribe(filePath: string, mimeType?: string): Promise<string> {
		const model = resolveOpenAISttModel();
		log.debug("[STT:openai] Transcribing with", model);

		const extension = extname(filePath) || ".ogg";
		const file = await toFile(
			Bun.file(filePath).stream(),
			`audio${extension}`,
			{
				type: mimeType || "audio/ogg",
			},
		);
		const languageHint =
			model === "gpt-transcribe" ? { languages: ["en"] } : { language: "en" };
		const response = await getOpenAIClient().audio.transcriptions.create({
			file,
			model,
			...(isTutorActive() ? languageHint : {}),
		});

		const text = response.text?.trim() ?? "";

		return text;
	}
}
