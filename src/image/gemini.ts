import { createUserContent, type GoogleGenAI } from "@google/genai";
import { createGoogleClient } from "../ai/google-client.ts";
import {
	resolveGeminiImageModel,
	resolveGeminiImageSize,
} from "../ai/platform.ts";
import { log } from "../logger.ts";
import {
	characterReferencePrompt,
	imageTextInstruction,
	noImageText,
	userImageEditPrompt,
} from "./prompts.ts";
import { readImageReference } from "./reference.ts";
import {
	type ImageGenerationOptions,
	type ImageProvider,
	reportAspectRatio,
} from "./types.ts";

let _ai: GoogleGenAI | null = null;
function getAI(): GoogleGenAI {
	if (!_ai) _ai = createGoogleClient(undefined, 300_000);
	return _ai;
}

async function inlineReference(path: string) {
	const image = await readImageReference(path);
	return {
		inlineData: {
			mimeType: image.type,
			data: Buffer.from(await image.arrayBuffer()).toString("base64"),
		},
	};
}

export class GeminiImageProvider implements ImageProvider {
	readonly name = "gemini";

	isAvailable(): boolean {
		return Boolean(process.env.GOOGLE_API_KEY);
	}

	async generateImage(
		prompt: string,
		referenceImagePath?: string,
		options?: ImageGenerationOptions,
	): Promise<Buffer> {
		if (!this.isAvailable()) {
			throw new Error("GOOGLE_API_KEY is required for Gemini image generation");
		}

		// Without a reference (full-access subject-only images), generate from
		// the prompt alone instead of crashing on the missing path.
		const parts: Parameters<typeof createUserContent>[0] = [];
		if (referenceImagePath) {
			parts.push(await inlineReference(referenceImagePath), {
				text: `${characterReferencePrompt(prompt)} ${imageTextInstruction(options?.allowText)}`,
			});
		} else {
			parts.push({
				text: `Generate an image of: ${prompt}. ${imageTextInstruction(options?.allowText)}`,
			});
		}

		const response = await getAI().models.generateContentStream({
			model: resolveGeminiImageModel(),
			contents: createUserContent(parts),
			config: {
				imageConfig: {
					imageSize: resolveGeminiImageSize(),
					...(options?.dimensions && {
						aspectRatio: reportAspectRatio(options.dimensions),
					}),
				},
				responseModalities: ["IMAGE", "TEXT"],
			},
		});

		for await (const chunk of response) {
			const parts = chunk.candidates?.[0]?.content?.parts;
			if (!parts) continue;
			for (const part of parts) {
				if (part.inlineData?.data) {
					log.debug("[image:gemini] Image generated successfully");
					return Buffer.from(part.inlineData.data, "base64");
				}
			}
		}

		throw new Error("No image data in Gemini response");
	}

	async editImage(prompt: string, imagePath: string): Promise<Buffer> {
		if (!this.isAvailable()) {
			throw new Error("GOOGLE_API_KEY is required for Gemini image editing");
		}

		const response = await getAI().models.generateContentStream({
			model: resolveGeminiImageModel(),
			contents: createUserContent([
				await inlineReference(imagePath),
				{
					text: `${userImageEditPrompt(prompt)} ${noImageText}`,
				},
			]),
			config: {
				imageConfig: {
					imageSize: resolveGeminiImageSize(),
				},
				responseModalities: ["IMAGE", "TEXT"],
			},
		});

		for await (const chunk of response) {
			const parts = chunk.candidates?.[0]?.content?.parts;
			if (!parts) continue;
			for (const part of parts) {
				if (part.inlineData?.data) {
					log.debug("[image:gemini:edit] Image edited successfully");
					return Buffer.from(part.inlineData.data, "base64");
				}
			}
		}

		throw new Error("No image data in Gemini edit response");
	}
}
