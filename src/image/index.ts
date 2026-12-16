import { log } from "../logger.ts";
import { resolveImageProviderName } from "../provider-options.ts";
import { withRateLimitRetry } from "../utils.ts";
import { FalImageProvider } from "./fal.ts";
import { GeminiImageProvider } from "./gemini.ts";
import { OpenAIImageProvider } from "./openai.ts";
import type { ImageGenerationOptions, ImageProvider } from "./types.ts";

export type { ImageProvider } from "./types.ts";

let cachedProvider: ImageProvider | null = null;

function createImageProvider(): ImageProvider {
	if (cachedProvider) return cachedProvider;

	const providerName = resolveImageProviderName();

	switch (providerName) {
		case null:
			throw new Error("No image generation provider configured");
		case "fal":
			cachedProvider = new FalImageProvider();
			break;
		case "openai":
			cachedProvider = new OpenAIImageProvider();
			break;
		case "gemini":
			cachedProvider = new GeminiImageProvider();
			break;
	}

	log.info(`[image] Using provider: ${cachedProvider.name}`);
	return cachedProvider;
}

export function isImageGenAvailable(): boolean {
	return (
		resolveImageProviderName() !== null && createImageProvider().isAvailable()
	);
}

export async function generateImage(
	prompt: string,
	referenceImagePath?: string,
	options?: ImageGenerationOptions,
): Promise<Buffer> {
	const provider = createImageProvider();
	const generate = () =>
		provider.generateImage(prompt, referenceImagePath, options);
	return provider.name === "fal" ? generate() : withRateLimitRetry(generate);
}

export async function editImage(
	prompt: string,
	imagePath: string,
): Promise<Buffer> {
	const provider = createImageProvider();
	const edit = () => provider.editImage(prompt, imagePath);
	return provider.name === "fal" ? edit() : withRateLimitRetry(edit);
}
