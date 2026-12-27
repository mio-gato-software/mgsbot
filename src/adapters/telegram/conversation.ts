import { Context } from "grammy";
import type { Update } from "grammy/types";
import type { TurnContext } from "../../contracts/messaging.ts";
import {
	type ConversationDependencies,
	type ConversationOptions,
	defaultConversationDependencies,
	observeConversationTurn as observe,
	processConversation as respond,
} from "../../core/conversation.ts";
import { processGroupBacklog } from "../../core/group-backlog.ts";
import { telegramDelivery } from "./delivery.ts";
import { restoreGroupFavorEvidence } from "./group-evidence.ts";
import { getMessageImage, getRepliedBotImage } from "./images.ts";
import {
	buildReplyAwareTextContent,
	detectMentionType,
	getTelegramReplyContext,
	getTelegramUserName,
} from "./routing.ts";
import { isGroupChat, normalizeTurn } from "./telegram-context.ts";

export {
	type ConversationDependencies,
	type ConversationOptions,
	defaultConversationDependencies,
} from "../../core/conversation.ts";
export { getUserDisplayName, isGroupChat } from "./telegram-context.ts";

export function telegramTurn(
	ctx: Context,
	content: string,
	name: string,
	transcript?: string,
): TurnContext {
	if (!ctx.chat) throw new Error("Missing conversation");
	return {
		chatId: ctx.chat.id,
		group: isGroupChat(ctx),
		human: !!ctx.from && !ctx.from.is_bot && !ctx.message?.sender_chat,
		turn: normalizeTurn(ctx, content, name, transcript),
		timestamp: ctx.message?.date ? ctx.message.date * 1000 : undefined,
		hasAttachment: !!(
			ctx.message?.animation ||
			ctx.message?.document ||
			ctx.message?.video ||
			ctx.message?.video_note ||
			ctx.message?.reply_to_message?.video ||
			ctx.message?.reply_to_message?.video_note ||
			ctx.message?.photo
		),
		incomingImage: getMessageImage(ctx),
		botReplyImage: getRepliedBotImage(ctx),
		delivery: telegramDelivery(ctx.api, ctx),
	};
}

export async function processConversation(
	ctx: Context,
	content: string,
	name: string,
	options: ConversationOptions = {},
	dependencies?: ConversationDependencies,
) {
	if (!ctx.chat) return false;
	return respond(
		telegramTurn(ctx, content, name, options.directUserText),
		options,
		{
			...(dependencies ?? defaultConversationDependencies),
			restoreGroupEvidence:
				dependencies?.restoreGroupEvidence ??
				((_turn, evidence, text) =>
					restoreGroupFavorEvidence(ctx, evidence, text)),
		},
	);
}

export async function observeConversationTurn(
	ctx: Context,
	content: string,
	name: string,
	transcript?: string,
) {
	if (ctx.chat) await observe(telegramTurn(ctx, content, name, transcript));
}

export function handleTelegramBacklog(
	ctx: Context,
	backlog: Update[],
	dependencies?: ConversationDependencies,
) {
	return processGroupBacklog(
		backlog.map((update) => {
			const part = new Context(update, ctx.api, ctx.me);
			const reply = getTelegramReplyContext(part, ctx.me.id);
			const content = buildReplyAwareTextContent(
				part.message?.text ?? "",
				reply,
			);
			return {
				context: telegramTurn(part, content, getTelegramUserName(part.from)),
				mention: detectMentionType(part, ctx.me.id),
				reply,
			};
		}),
		dependencies,
	);
}
