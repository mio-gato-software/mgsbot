import type { Context } from "grammy";
import type { TurnContext } from "../../contracts/messaging.ts";
import {
	type ConversationDependencies,
	type ConversationOptions,
	observeConversationTurn as observe,
	processConversation as respond,
} from "../../core/conversation.ts";
import { telegramDelivery } from "./delivery.ts";
import { getMessageImage, getRepliedBotImage } from "./images.ts";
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
		dependencies,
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
