export {
	buildPassiveVoiceContent,
	buildUntranscribedVoiceContent,
	buildVoiceContent,
	isUsableTranscription,
	shouldTranscribePassiveGroupVoice,
	truncatePassiveVoiceTranscript,
} from "../../core/media.ts";

import {
	classifyGroupTurn as classify,
	type MediaRoute,
	mediaRouteFromDecision as resolveRoute,
	type ReplyContext as TelegramReplyContext,
} from "../../core/routing.ts";

// Shared routing helpers for the message handlers: mention detection,
// reply-context builders, passive group voice gating, and the group
// turn classifier. Used by the core text handler plus the voice and
// photo handler modules.

import type { Context } from "grammy";
import { classifyEditIntent } from "../../ai/classifiers.ts";
import type { MentionType } from "../../types.ts";
import { getTelegramUserName, isGroupChat } from "./telegram-context.ts";

export {
	formatForwardedOrigin,
	getTelegramUserName,
	sanitizeBracketText,
	wrapForwardedContent,
} from "./telegram-context.ts";

function getReplyMessageContent(ctx: Context): string | undefined {
	const replyMsg = ctx.message?.reply_to_message;
	if (!replyMsg) return undefined;
	if (replyMsg.text?.trim()) return replyMsg.text.trim();
	if (replyMsg.video || replyMsg.video_note) {
		const label = replyMsg.video ? "[video]" : "[video note]";
		return [label, replyMsg.caption?.trim()].filter(Boolean).join(" ");
	}
	if (replyMsg.caption?.trim()) return replyMsg.caption.trim();
	if (replyMsg.photo?.length) return "[photo]";
	if (replyMsg.voice) return "[voice message]";
	if (replyMsg.audio) return "[audio file]";
	if (replyMsg.document) {
		return replyMsg.document.file_name
			? `[document: ${replyMsg.document.file_name}]`
			: "[document]";
	}
	return "[message]";
}

export function getTelegramReplyContext(
	ctx: Context,
	botId: number,
): TelegramReplyContext | undefined {
	const replyMsg = ctx.message?.reply_to_message;
	if (!replyMsg) return undefined;
	const content = getReplyMessageContent(ctx);
	if (!content) return undefined;
	return {
		senderName: getTelegramUserName(replyMsg.from),
		content,
		isBot: replyMsg.from?.id === botId,
		...((replyMsg.video || replyMsg.video_note) && { video: true }),
	};
}

/** When edit intent is uncertain, retain the ordinary image-analysis path. */
export async function hasEditIntent(caption?: string): Promise<boolean> {
	return caption ? (await classifyEditIntent(caption)) === true : false;
}

export function detectMentionType(
	ctx: Context,
	botId: number,
): "reply" | "tag" | "none" {
	// Route direct contact to the model even when it may choose silence.
	if (ctx.message?.reply_to_message?.from?.id === botId) return "reply";

	const text = ctx.message?.text ?? ctx.message?.caption ?? "";
	const entities =
		ctx.message?.text !== undefined
			? (ctx.message.entities ?? [])
			: (ctx.message?.caption_entities ?? []);

	for (const entity of entities) {
		if (entity.type === "mention") {
			const mention = text.slice(entity.offset, entity.offset + entity.length);
			const username = ctx.me?.username;
			if (username && mention.toLowerCase() === `@${username.toLowerCase()}`)
				return "tag";
		}
	}

	return "none";
}

export async function resolveMediaRoute(
	ctx: Context,
	requestText: string | undefined,
	userName: string,
	imageAttached?: boolean,
): Promise<MediaRoute> {
	const telegram = detectMentionType(ctx, ctx.me.id);
	if (telegram !== "none" || !isGroupChat(ctx) || !requestText)
		return { mentionType: telegram };
	return mediaRouteFromDecision(
		ctx,
		telegram,
		await classifyGroupTurn(ctx, requestText, userName, imageAttached),
	);
}

export {
	buildGroupResponseOptions,
	buildReplyAwareTextContent,
	type MediaRoute,
	type ReplyContext as TelegramReplyContext,
	toClassifierReplyContext,
} from "../../core/routing.ts";
export function routingInput(ctx: Context) {
	const target = ctx.message?.reply_to_message?.from?.id;
	return {
		chatId: ctx.chat?.id ?? 0,
		messageId: ctx.message?.message_id,
		timestamp: ctx.message?.date ? ctx.message.date * 1000 : undefined,
		replyContext: getTelegramReplyContext(ctx, ctx.me.id),
		replyTargetIsSameSpeaker:
			target === undefined || !ctx.from ? undefined : target === ctx.from.id,
		forwarded: !!ctx.message?.forward_origin,
	};
}
export function classifyGroupTurn(
	ctx: Context,
	text: string,
	name: string,
	imageAttached?: boolean,
) {
	return classify(routingInput(ctx), text, name, imageAttached);
}
export function mediaRouteFromDecision(
	ctx: Context,
	mention: MentionType,
	decision: Awaited<ReturnType<typeof classify>>,
) {
	return resolveRoute(routingInput(ctx), mention, decision);
}
