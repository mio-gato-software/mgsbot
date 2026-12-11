import { getOpenAIClient } from "../ai/openai-client.ts";
import {
	resolveOpenAIImageModel,
	resolveOpenAIImageQuality,
	resolveOpenAIImageSize,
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
	gptReportCanvas,
	type ImageGenerationOptions,
	type ImageProvider,
} from "./types.ts";

async function bufferFromImageResponse(response: {
	data?: Array<{ b64_json?: string | null }>;
}): Promise<Buffer> {
	const b64 = response.data?.[0]?.b64_json;
	if (!b64) throw new Error("No image data in OpenAI response");
	return Buffer.from(b64, "base64");
}

export class OpenAIImageProvider implements ImageProvider {
	readonly name = "openai";

	isAvailable(): boolean {
		return !!process.env.OPENAI_API_KEY;
	}

	async generateImage(
		prompt: string,
		referenceImagePath?: string,
		options?: ImageGenerationOptions,
	): Promise<Buffer> {
		if (!process.env.OPENAI_API_KEY) {
			throw new Error("OPENAI_API_KEY is required for OpenAI image generation");
		}

		const model = resolveOpenAIImageModel();
		const dimensions =
			options?.dimensions && gptReportCanvas(options.dimensions);
		const size = dimensions
			? `${dimensions.width}x${dimensions.height}`
			: resolveOpenAIImageSize();
		const quality = resolveOpenAIImageQuality();

		log.debug(
			"[image:openai] Model:",
			model,
			"size:",
			size,
			"quality:",
			quality,
		);

		if (referenceImagePath) {
			return this.requestImageEdit(
				`${characterReferencePrompt(prompt)} ${imageTextInstruction(options?.allowText)}`,
				referenceImagePath,
				size,
			);
		}

		const response = await getOpenAIClient().images.generate(
			{
				model,
				prompt: `Generate an image of: ${prompt}. ${imageTextInstruction(options?.allowText)}`,
				size,
				quality: quality as "high",
			},
			{ timeout: 300_000 },
		);
		log.debug("[image:openai] Image generated successfully");
		return bufferFromImageResponse(response);
	}

	async editImage(prompt: string, imagePath: string): Promise<Buffer> {
		return this.requestImageEdit(
			`${userImageEditPrompt(prompt)} ${noImageText}`,
			imagePath,
		);
	}

	private async requestImageEdit(
		prompt: string,
		imagePath: string,
		size = resolveOpenAIImageSize(),
	): Promise<Buffer> {
		if (!process.env.OPENAI_API_KEY) {
			throw new Error("OPENAI_API_KEY is required for OpenAI image editing");
		}

		const model = resolveOpenAIImageModel();
		const quality = resolveOpenAIImageQuality();

		const image = await readImageReference(imagePath);
		const response = await getOpenAIClient().images.edit(
			{
				model,
				image,
				prompt,
				size,
				quality: quality as "high",
			},
			{ timeout: 300_000 },
		);
		log.debug("[image:openai:edit] Image edited successfully");
		return bufferFromImageResponse(response);
	}
}
