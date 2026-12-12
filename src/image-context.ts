import { describeImage } from "./ai/vision.ts";
import type { TurnContext } from "./contracts/messaging.ts";
import { cleanupFile, downloadImage } from "./core/media.ts";
import { createChatProvider } from "./providers/index.ts";
import {
	type MediaAttachment,
	supportsInlineImages,
} from "./providers/types.ts";
import type { ConversationMessage, ImageReference } from "./types.ts";

export const RECENT_IMAGE_MAX_AGE_MS = 30 * 60 * 1000;

export async function readImageDimensions(filePath: string) {
	try {
		const { width, height } = await new Bun.Image(filePath).metadata();
		return { width, height };
	} catch {
		return undefined;
	}
}

export function formatImageDimensions({
	width,
	height,
}: NonNullable<ImageReference["dimensions"]>): string {
	let a = width;
	let b = height;
	while (b > 0) [a, b] = [b, a % b];
	return `${width}×${height} px (${width / a}:${height / a})`;
}

/** One recent image, scoped to this chat's sensory buffer and the current speaker. */
export function selectRecentImage(
	messages: ConversationMessage[],
	userId: number | undefined,
	now = Date.now(),
): ConversationMessage | undefined {
	if (userId === undefined) return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!message?.image || message.role !== "user" || message.userId !== userId)
			continue;
		// Do not fall back to an older photo after the latest one expires.
		return now - message.timestamp <= RECENT_IMAGE_MAX_AGE_MS
			? message
			: undefined;
	}
	return undefined;
}

export interface PreparedImageContext {
	filePath: string;
	mediaAttachment?: MediaAttachment;
	description?: string;
}

export async function prepareImageContext(
	ctx: TurnContext,
	image: ImageReference,
	question: string,
): Promise<PreparedImageContext> {
	const { filePath, mimeType } = await downloadImage(
		ctx.delivery,
		image.fileId,
		image.mimeType,
	);
	try {
		if (supportsInlineImages(createChatProvider())) {
			const data = Buffer.from(await Bun.file(filePath).arrayBuffer()).toString(
				"base64",
			);
			return { filePath, mediaAttachment: { data, mimeType } };
		}
		const description = await describeImage(filePath, mimeType, question);
		if (
			!description.trim() ||
			description.trim() === "[image description failed]"
		) {
			throw new Error("Image analysis unavailable");
		}
		return {
			filePath,
			description,
		};
	} catch (error) {
		await cleanupFile(filePath);
		throw error;
	}
}
