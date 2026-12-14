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

/** Native animated output is available only on the direct OpenAI image path. */
export async function generateOpenAIImageReaction(
	format: "image" | "gif",
	scene: string,
	style: string,
	referencePath?: string,
): Promise<Buffer> {
	if (format === "image") {
		return new OpenAIImageProvider().generateImage(
			`Create one expressive reaction image. Style: ${style}\nScene: ${scene}`,
			referencePath,
			{ allowText: true },
		);
	}
	const params = {
		model: resolveOpenAIImageModel(),
		prompt: `Create a short, seamless animated reaction loop. Return to the starting pose. Keep the camera and identity stable. ${referencePath ? "Use the character in the reference as the subject." : ""}
Visual and comedic style: ${style}
Action: ${scene}`,
		size: "512x512",
		quality: resolveOpenAIImageQuality() as "high",
		output_format: "gif",
		frame_count: 9,
		frame_duration_ms: 200,
	} as const;
	const client = getOpenAIClient();
	const options = { timeout: 300_000 };
	const response = referencePath
		? await client.images.edit(
				{ ...params, image: await readImageReference(referencePath) },
				options,
			)
		: await client.images.generate(params, options);
	const bytes = await bufferFromImageResponse(response);
	const signature = bytes.toString("ascii", 0, 6);
	if (signature !== "GIF89a" && signature !== "GIF87a")
		throw new Error("Expected GIF output from OpenAI");
	return bytes;
}
