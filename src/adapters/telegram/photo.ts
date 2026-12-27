// Photo message handler.
import type { Bot, Context } from "grammy";
import { describeImage } from "../../ai/vision.ts";
import { loadBotRules } from "../../bot-rules.ts";
import { isBotOff, isSleepingHour } from "../../bot-state.ts";
import { startChatAction } from "../../chat-actions.ts";
import { loadConfig } from "../../config.ts";
import { imageReactionsAvailable } from "../../image-reactions.ts";
import { log } from "../../logger.ts";
import { isTimeoutError } from "../../operation-deadline.ts";
import { isSimpleAssistantMode } from "../../prompt/modes.ts";
import { createChatProvider } from "../../providers/index.ts";
import {
	type MediaAttachment,
	supportsInlineImages,
} from "../../providers/types.ts";
import type { MentionType } from "../../types.ts";
import { downloadAnimationPreview } from "./animation-preview.ts";
import {
	getUserDisplayName,
	isGroupChat,
	observeConversationTurn,
	processConversation,
} from "./conversation.ts";
import { preflightGroupWork } from "./group-preflight.ts";
import { getMessageAnimation, getMessageImage } from "./images.ts";
import { cleanupFile, downloadImageByFileId } from "./media-handlers.ts";
import {
	buildReplyAwareTextContent,
	getTelegramReplyContext,
	getTelegramUserName,
	hasEditIntent,
	type MediaRoute,
	resolveMediaRoute,
	sanitizeBracketText,
} from "./routing.ts";

export async function handlePhoto(
	ctx: Context,
	botToken: string,
	requestText = ctx.message?.caption,
	knownRoute?: MentionType | MediaRoute,
): Promise<void> {
	if (isSimpleAssistantMode) return;
	const animation = getMessageAnimation(ctx);
	const image = getMessageImage(ctx);
	if (!image && !animation) return;
	const userName = getUserDisplayName(ctx);
	const group = isGroupChat(ctx);
	const route =
		typeof knownRoute === "string"
			? { mentionType: knownRoute }
			: (knownRoute ??
				(await resolveMediaRoute(ctx, requestText, userName, true)));
	const replyContext = getTelegramReplyContext(ctx, ctx.me.id);
	const source =
		animation || image?.messageId === ctx.message?.message_id
			? ctx.message
			: ctx.message?.reply_to_message;
	const imageName = sanitizeBracketText(
		source?.from ? getTelegramUserName(source.from) : userName,
	);
	if (
		group &&
		route.mentionType === "none" &&
		!route.groupContinuation &&
		!route.groupQuestion
	) {
		const caption = requestText;
		const media = animation ? "GIF" : "Image";
		const observedContent = caption
			? `[${media} from ${imageName}, caption: "${sanitizeBracketText(caption)}"]`
			: `[${media} from ${imageName}]`;
		await observeConversationTurn(
			ctx,
			buildReplyAwareTextContent(observedContent, replyContext),
			userName,
		);
		return;
	}
	if (await preflightGroupWork(ctx, route)) return;
	// Receipt feedback while the image downloads and gets pre-analyzed.
	// Stopped right before processConversation, which runs its own
	// indicator (and may switch it to upload_photo for edit requests).
	const receiving = startChatAction(ctx, "typing");
	let responding = false;
	try {
		const preview = animation
			? await downloadAnimationPreview(ctx, botToken, animation)
			: undefined;
		const input =
			preview ??
			(image &&
				(await downloadImageByFileId(
					ctx.api,
					botToken,
					image.fileId,
					image.mimeType,
				)));
		if (!input) {
			receiving.stop();
			if (requestText)
				await processConversation(
					ctx,
					buildReplyAwareTextContent(
						`[GIF unavailable, caption: "${sanitizeBracketText(requestText)}"]`,
						replyContext,
					),
					userName,
					route,
				);
			return;
		}
		const { filePath, mimeType } = input;
		const caption = requestText;
		const safeCaption = caption ? sanitizeBracketText(caption) : caption;
		try {
			const provider = createChatProvider();
			let content = preview?.sequence
				? `[GIF from ${imageName}, sampled frames in chronological order left to right, top to bottom]`
				: animation
					? `[GIF from ${imageName}, only the still preview is visible]`
					: `[Image from ${imageName}]`;
			let description: string | undefined;
			let mediaAttachment: MediaAttachment | undefined;
			if (supportsInlineImages(provider)) {
				const data = Buffer.from(
					await Bun.file(filePath).arrayBuffer(),
				).toString("base64");
				mediaAttachment = { data, mimeType };
			} else if (animation || !(await hasEditIntent(caption))) {
				// Edit providers use the raw file; other requests need question-focused evidence.
				const question = preview?.sequence
					? `Describe the sequence of GIF frames in row order, including gestures and text. ${caption ?? ""}`
					: source !== ctx.message
						? [source?.caption, caption].filter(Boolean).join("\n")
						: caption;
				description = await describeImage(filePath, mimeType, question);
				if (
					!description.trim() ||
					description.trim() === "[image description failed]"
				) {
					throw new Error("Image analysis unavailable");
				}
				content += `: ${description}`;
			}
			if (source !== ctx.message && source?.caption) {
				content += `\nOriginal caption: "${sanitizeBracketText(source.caption)}"`;
			}
			if (safeCaption)
				content += `\n\n${sanitizeBracketText(userName)}'s message: "${safeCaption}"`;
			receiving.stop();
			responding = true;
			await processConversation(
				ctx,
				buildReplyAwareTextContent(content, replyContext),
				userName,
				{
					...route,
					botOff: isBotOff(),
					isSleepingHour: isSleepingHour(),
					mediaAttachment,
					imageDescription: description,
					userImagePath: animation ? undefined : filePath,
				},
			);
		} finally {
			await cleanupFile(filePath);
		}
	} catch (error) {
		if (isTimeoutError(error)) throw error;
		log.error("[photo handler] Error:", error);
		await ctx
			.reply(
				responding
					? loadConfig().language === "en"
						? "I couldn't complete the response to that image. Reply to the original image to try again."
						: "No pude completar la respuesta a esa imagen. Responde a la imagen original para intentarlo de nuevo."
					: loadConfig().language === "en"
						? "I couldn't read that image. Reply to the original image to try again."
						: "No pude leer esa imagen. Responde a la imagen original para intentarlo de nuevo.",
			)
			.catch(() => {});
	} finally {
		// Idempotent: guards against the indicator leaking on early errors.
		receiving.stop();
	}
}

export function registerPhotoHandler(bot: Bot, botToken: string): void {
	// Telegram also represents animations as documents. Handle them first,
	// using visual evidence without making it an editable photo.
	bot.on(["message:animation", "message:document"], async (ctx, next) => {
		if (!getMessageAnimation(ctx)) return next();
		if (!imageReactionsAvailable(loadBotRules().imageReactions)) return;
		await handlePhoto(ctx, botToken);
	});
	bot.on("message:photo", (ctx) => handlePhoto(ctx, botToken));
}
