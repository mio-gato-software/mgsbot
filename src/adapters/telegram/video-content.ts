import type { Context } from "grammy";
import { analyzeVideo } from "../../ai/video.ts";
import { currentOperationSignal } from "../../operation-deadline.ts";
import { downloadTelegramMedia } from "./media-handlers.ts";

export async function analyzeTelegramClip(
	ctx: Context,
	botToken: string,
	fileId: string,
	request?: string,
) {
	const { buffer } = await downloadTelegramMedia(
		() =>
			ctx.api.getFile(
				fileId,
				currentOperationSignal() as Parameters<Context["api"]["getFile"]>[1],
			),
		botToken,
		"video",
	);
	return analyzeVideo(buffer, request);
}
