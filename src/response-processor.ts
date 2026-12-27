import { unlink } from "node:fs/promises";
import { getBaseImagePath } from "./appearance.ts";
import type { ImageReactionRule } from "./bot-rules.ts";
import type { ChatActionHandle } from "./chat-actions.ts";
import { getBotName, loadConfig } from "./config.ts";
import {
	deliver,
	type MessageId,
	sendText,
	type TurnContext,
} from "./contracts/messaging.ts";
import { cleanupFile, downloadImage } from "./core/media.ts";
import { editImage, generateImage } from "./image/index.ts";
import type { generateOpenAIImageReaction } from "./image/openai.ts";
import { sendImageReaction } from "./image-reactions.ts";
import { getWeekStart } from "./image-scheduler.ts";
import { log } from "./logger.ts";
import { loadSensory, saveSensory, withChatLock } from "./memory/index.ts";
import {
	currentOperationSignal,
	isTimeoutError,
	throwIfOperationCancelled,
} from "./operation-deadline.ts";
import {
	capabilities,
	isFullAccessActive,
	isSimpleAssistantMode,
} from "./prompt/modes.ts";
import { parseResponse } from "./response-plan.ts";

import { textToSpeech } from "./tts/index.ts";
import type { DeliveredSelfie, SensoryBuffer } from "./types.ts";

export {
	extractQuoteReplyMarker,
	IMAGE_EDIT_MARKER_REGEX,
	IMAGE_MARKER_REGEX,
	IMAGE_SELF_MARKER_REGEX,
	QUOTE_REPLY_MARKER,
	REACTION_MARKER_REGEX,
	SILENCE_MARKER,
} from "./response-plan.ts";

export interface SendResponseOptions {
	textOnly?: boolean;
	ctx: TurnContext;
	responseText: string;
	reactionRule?: ImageReactionRule;
	lastSelfie?: DeliveredSelfie;
	requestText?: string;
	uncertainOverlap?: boolean;
	shouldGenImage: boolean;
	allowPhotoRequest: boolean;
	buffer: SensoryBuffer;
	isGroup: boolean;
	userImagePath?: string;
	/** Already generated for an explicitly requested saved task. */
	preparedImage?: Buffer;
	preparedImageOnly?: boolean;
	/** Live indicator from the caller; switched per modality (photo/voice). */
	chatAction?: ChatActionHandle;
}

export interface SendResponseResult {
	messageId?: MessageId;
	preparedPhotoId?: MessageId;
	cleanedText: string;
	bufferDirty: boolean;
	sent: boolean;
}

export interface ResponseDependencies {
	generateImageReaction?: typeof generateOpenAIImageReaction;
	generateImage: typeof generateImage;
	editImage: typeof editImage;
	downloadImage: typeof downloadImage;
	textToSpeech: typeof textToSpeech;
	baseImage: typeof getBaseImagePath;
	fullAccess: typeof isFullAccessActive;
}
export const defaultResponseDependencies: ResponseDependencies = {
	generateImage,
	editImage,
	downloadImage,
	textToSpeech,
	baseImage: getBaseImagePath,
	fullAccess: isFullAccessActive,
};

async function sendTextReply(
	ctx: TurnContext,
	text: string,
	quote?: MessageId,
) {
	return (
		await sendText(ctx.delivery, ctx.chatId, text, "reply", {
			quote,
			formatted: true,
		})
	).messageId;
}

async function preparePhoto(
	options: SendResponseOptions,
	plan: ReturnType<typeof parseResponse>,
	dependencies: ResponseDependencies,
): Promise<
	{ photo: Buffer | string; self: boolean; description: string } | undefined
> {
	const { chatAction, ctx, lastSelfie, userImagePath } = options;
	const followUp = plan.selfieFollowUp;
	if (followUp && lastSelfie) {
		chatAction?.update("upload_photo");
		if (followUp.action === "resend") {
			return {
				photo: lastSelfie.fileId,
				self: true,
				description: "Resent the same selfie",
			};
		}
		const { filePath } = await dependencies.downloadImage(
			ctx.delivery,
			lastSelfie.fileId,
		);
		try {
			const image = await dependencies.editImage(
				`Take another photo of this same moment. Preserve the person's identity, exact outfit, location, lighting and visual medium. Requested change: ${followUp.prompt}`,
				filePath,
			);
			return {
				photo: image,
				self: true,
				description: `Sent another take of the same selfie: ${followUp.prompt}`,
			};
		} finally {
			await cleanupFile(filePath);
		}
	}
	if (!plan.image) return;
	const { prompt, edit, self } = plan.image;
	const needsReference = !edit && (self || !dependencies.fullAccess());
	const reference = needsReference ? dependencies.baseImage() : undefined;
	if ((needsReference && !reference) || (edit && !userImagePath)) return;
	chatAction?.update("upload_photo");
	try {
		const image =
			edit && userImagePath
				? await dependencies.editImage(prompt, userImagePath)
				: await dependencies.generateImage(prompt, reference ?? undefined);
		return {
			photo: image,
			self,
			description: `${self ? "Selfie" : "Image"} sent: ${prompt}`,
		};
	} catch (error) {
		log.error("[image] Generation failed:", error);
	}
}

export async function sendResponse(
	options: SendResponseOptions,
	dependencies = defaultResponseDependencies,
): Promise<SendResponseResult | null> {
	const {
		ctx,
		buffer,
		chatAction,
		userImagePath,
		shouldGenImage,
		allowPhotoRequest,
	} = options;
	const { delivery, chatId, turn } = ctx;
	const caps = delivery.capabilities;
	if (options.textOnly) {
		const text = options.responseText.trim();
		if (!text) return null;
		const { messageId } = await sendText(delivery, chatId, text, "reply");
		return { sent: true, messageId, cleanedText: text, bufferDirty: false };
	}
	const plan = parseResponse(options.responseText, {
		allowImages:
			caps.images &&
			capabilities.media &&
			(shouldGenImage || allowPhotoRequest),
		allowImageEdits: caps.images && capabilities.media && !!userImagePath,
		allowSpeech: caps.voiceMessages && !isSimpleAssistantMode,
		hasDeliveredSelfie:
			caps.images && !!options.lastSelfie && !isSimpleAssistantMode,
	});
	const quote =
		options.isGroup && plan.quoteReplyRequested && caps.quotedReplies
			? turn.messageId
			: undefined;
	const sendPhoto = (
		image: Buffer | string,
		filename: string,
		caption?: string,
	) =>
		deliver(
			delivery,
			chatId,
			{ kind: "image", image, filename, caption, quote },
			"reply",
		);
	let sent = false;
	let bufferDirty = false;
	if (options.preparedImageOnly && (!options.preparedImage || !caps.images))
		throw new Error("Image-only report has no prepared image");
	if (options.preparedImage && caps.images && capabilities.media) {
		chatAction?.update("upload_photo");
		const photo = await sendPhoto(
			options.preparedImage,
			"report.png",
			!options.preparedImageOnly && plan.text.length <= caps.maxCaptionLength
				? plan.text || undefined
				: undefined,
		);
		if (!options.preparedImageOnly && plan.text.length > caps.maxCaptionLength)
			await sendTextReply(ctx, plan.text, quote);
		return {
			sent: true,
			cleanedText: plan.text,
			bufferDirty: false,
			preparedPhotoId: photo.messageId,
			messageId: photo.messageId,
		};
	}
	if (plan.imageReaction && options.reactionRule) {
		const receipt = await sendImageReaction(
			ctx,
			options.reactionRule,
			plan.imageReaction,
			dependencies.generateImageReaction,
		);
		if (receipt)
			return {
				sent: true,
				cleanedText: `[Sent visual reaction (${options.reactionRule.format}): ${plan.imageReaction.scene}]`,
				bufferDirty: true,
				messageId: receipt.messageId,
			};
	}
	if (plan.reaction && caps.reactions && delivery.react && turn.messageId) {
		try {
			await delivery.react(chatId, turn.messageId, plan.reaction);
			sent = true;
		} catch (error) {
			log.error("[reaction] Failed:", error);
		}
	}
	const followUp = plan.selfieFollowUp;
	if (
		options.uncertainOverlap &&
		(plan.image?.self || followUp?.action === "resend")
	)
		return null;
	if (plan.image || followUp) {
		let prepared: Awaited<ReturnType<typeof preparePhoto>>;
		try {
			prepared = await preparePhoto(options, plan, dependencies);
		} catch (error) {
			currentOperationSignal()?.throwIfAborted();
			if (isTimeoutError(error) || followUp?.action !== "retake") throw error;
			log.warn(
				"[image] Could not prepare another take of the delivered selfie",
			);
			const text =
				loadConfig().language === "en"
					? "I couldn't make another shot from that photo. Can we try again?"
					: "No pude hacer otra toma a partir de esa foto. ¿Lo intentamos de nuevo?";
			const messageId = await sendTextReply(ctx, text, quote);
			return {
				sent: true,
				cleanedText: text,
				bufferDirty: false,
				messageId,
			};
		}
		if (prepared) {
			const { photo, self, description } = prepared;
			const delivered = await sendPhoto(
				photo,
				`${getBotName().toLowerCase()}.png`,
				plan.text.length <= caps.maxCaptionLength
					? plan.text || undefined
					: undefined,
			);
			const fileId = delivered.fileId;
			const requestMessageId = turn.messageId;
			const receipt =
				self && fileId && requestMessageId && delivered.messageId
					? {
							fileId,
							messageId: delivered.messageId,
							requestMessageId,
							requesterId: turn.userId,
							requestText: options.requestText?.slice(0, 1000) ?? "",
							sentAt: delivered.sentAt ?? Date.now(),
						}
					: undefined;
			const newPhoto = !plan.image?.edit && followUp?.action !== "resend";
			const consumeWeekly = newPhoto && shouldGenImage;
			const consumeRequest = newPhoto && allowPhotoRequest;
			if (receipt || consumeWeekly || consumeRequest) {
				await withChatLock(buffer.chatId, async () => {
					const fresh = await loadSensory(buffer.chatId);
					if (receipt) fresh.lastSelfie = receipt;
					if (consumeWeekly) fresh.lastImageDate = getWeekStart();
					if (consumeRequest) fresh.allowPhotoRequest = false;
					await saveSensory(fresh);
				});
				bufferDirty = true;
			}
			if (plan.text.length > caps.maxCaptionLength)
				await sendTextReply(ctx, plan.text, quote);
			return {
				sent: true,
				cleanedText: self
					? [plan.text, `[${description}]`].filter(Boolean).join("\n")
					: plan.text || `[${description}]`,
				bufferDirty,
				messageId: delivered.messageId,
			};
		}
	}
	if (plan.speech) {
		let audioPath: string | undefined;
		let voiceSent = false;
		let messageId: MessageId | undefined;
		chatAction?.update("record_voice");
		try {
			audioPath = await dependencies.textToSpeech(plan.speech);
			messageId = (
				await deliver(
					delivery,
					chatId,
					{ kind: "voice", path: audioPath, quote },
					"reply",
				)
			).messageId;
			voiceSent = true;
		} catch (error) {
			throwIfOperationCancelled(error);
			log.error("[TTS] Voice delivery failed:", error);
		} finally {
			if (audioPath)
				await unlink(audioPath).catch((error) =>
					log.warn("[TTS] Cleanup failed:", error),
				);
		}
		if (voiceSent) {
			if (plan.textOutsideSpeech)
				await sendTextReply(ctx, plan.textOutsideSpeech, quote);
			if (process.env.SHOW_TRANSCRIPTION === "true")
				await sendText(delivery, chatId, `📝 ${plan.speech}`, "reply", {
					quote,
				}).catch((error) =>
					log.warn("[TTS] Transcription display failed:", error),
				);
		} else {
			messageId = await sendTextReply(ctx, plan.text, quote);
		}
		return {
			sent: true,
			cleanedText: plan.text,
			bufferDirty,
			messageId,
		};
	}
	if (plan.text) {
		chatAction?.update("typing");
		const messageId = await sendTextReply(ctx, plan.text, quote);
		return {
			sent: true,
			cleanedText: plan.text,
			bufferDirty,
			messageId,
		};
	}
	return sent ? { sent, cleanedText: plan.text, bufferDirty } : null;
}
