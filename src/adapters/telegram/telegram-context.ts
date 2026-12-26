import { sanitizeBracketText } from "../../core/media.ts";

export { sanitizeBracketText };

import type { Context } from "grammy";
import type { TurnInput } from "../../turn-stages.ts";
export function isGroupChat(ctx: Context): boolean {
	const type = ctx.chat?.type;
	return type === "group" || type === "supergroup";
}

export function getUserDisplayName(ctx: Context): string {
	const user = ctx.from;
	if (!user) return "Unknown";
	return user.first_name && user.last_name
		? `${user.first_name} ${user.last_name}`
		: (user.first_name ?? user.username ?? "Unknown");
}

function getUserInfo(ctx: Context): {
	userId: number | undefined;
	username: string | undefined;
} {
	const user = ctx.from;
	if (!user) return { userId: undefined, username: undefined };
	return { userId: user.id, username: user.username };
}

function ownTurnText(ctx: Context, transcription?: string): string | undefined {
	if (!ctx.message || ctx.message.forward_origin) return undefined;
	return transcription ?? ctx.message.text ?? ctx.message.caption;
}

export function getTelegramUserName(user?: {
	first_name?: string;
	last_name?: string;
	username?: string;
}): string {
	if (!user) return "Unknown";
	if (user.first_name && user.last_name) {
		return `${user.first_name} ${user.last_name}`;
	}
	return user.first_name ?? user.username ?? "Unknown";
}

export function formatForwardedOrigin(ctx: Context): string | undefined {
	const origin = ctx.message?.forward_origin;
	if (!origin) return undefined;
	switch (origin.type) {
		case "user":
			return getTelegramUserName(origin.sender_user);
		case "hidden_user":
			return origin.sender_user_name || undefined;
		case "chat":
			return (
				("title" in origin.sender_chat
					? origin.sender_chat.title
					: undefined) ??
				origin.author_signature ??
				undefined
			);
		case "channel":
			return (
				("title" in origin.chat ? origin.chat.title : undefined) ??
				origin.author_signature ??
				undefined
			);
		default:
			return undefined;
	}
}

/**
 * Label forwarded Telegram messages explicitly so neither the chat model nor
 * memory extraction mistakes the original author's text for the forwarder's own.
 */
export function wrapForwardedContent(
	ctx: Context,
	forwarderName: string,
	content: string,
): string {
	if (!ctx.message?.forward_origin) return content;
	if (content.startsWith("[Forwarded message")) return content;
	const safeForwarder = sanitizeBracketText(forwarderName);
	const origin = formatForwardedOrigin(ctx);
	const originLabel = origin
		? ` originally from ${sanitizeBracketText(origin)}`
		: "";
	return `[Forwarded message${originLabel} — forwarded by ${safeForwarder}, NOT written by ${safeForwarder}]\n${content}`;
}

export function normalizeTurn(
	ctx: Context,
	content: string,
	name: string,
	transcription?: string,
): TurnInput {
	const { userId, username } = getUserInfo(ctx);
	const message = ctx.message;
	const reply = message?.reply_to_message;
	const directUserText = ownTurnText(ctx, transcription);
	// Speech in a recording has no verified author and cannot resume a pending task.
	const videoOnly =
		(message?.video || message?.video_note) && !directUserText?.trim();
	return {
		userId,
		username,
		name,
		messageId: message?.message_id,
		source: message?.forward_origin
			? "forwarded"
			: transcription !== undefined
				? "transcript"
				: videoOnly
					? "reference"
					: "authored",
		directUserText,
		storedUserContent: wrapForwardedContent(ctx, name, content),
		replyContext: reply && {
			messageId: reply.message_id,
			text: (reply.text ?? reply.caption ?? "").slice(0, 4000),
			isBot: reply.from?.id === ctx.me.id,
		},
	};
}
