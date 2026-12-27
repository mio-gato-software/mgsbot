import { classifyGroupSocialIntent } from "../ai/classifiers.ts";
import { getBotName } from "../config.ts";
import type { MessageId } from "../contracts/messaging.ts";
import type { GroupRequestDecision } from "../group-autonomy.ts";
import { loadSensory } from "../memory/index.ts";
import type { MentionType } from "../types.ts";
export interface ReplyContext {
	senderName: string;
	content: string;
	isBot: boolean;
	video?: boolean;
}

interface ClassifierReplyContext {
	speaker: string;
	message: string;
	isBot: boolean;
}

export function buildGroupResponseOptions(input: {
	groupAutoReply: boolean;
	groupContinuation: boolean;
}) {
	return {
		skipHistoricalContext: input.groupAutoReply && !input.groupContinuation,
		userTurnAlreadyRecorded: true,
		groupAutoReply: input.groupAutoReply,
		groupContinuation: input.groupContinuation,
	};
}

const REPLY_CONTEXT_MAX_CHARS = 500;

function truncateReplyContext(text: string): string {
	if (text.length <= REPLY_CONTEXT_MAX_CHARS) return text;
	return `${text.slice(0, REPLY_CONTEXT_MAX_CHARS - 12).trimEnd()} [truncated]`;
}

export function toClassifierReplyContext(
	replyContext?: ReplyContext,
): ClassifierReplyContext | undefined {
	if (!replyContext) return undefined;
	return {
		speaker: replyContext.senderName,
		message: replyContext.content,
		isBot: replyContext.isBot,
	};
}

export function buildReplyAwareTextContent(
	text: string,
	replyContext?: ReplyContext,
): string {
	if (!replyContext) return text;
	const botMarker = replyContext.isBot ? " (bot)" : "";
	return `[Replying to ${replyContext.senderName}${botMarker}: "${truncateReplyContext(replyContext.content)}"]\n\n${text}`;
}

export interface RoutingInput {
	chatId: number;
	messageId?: MessageId;
	timestamp?: number;
	replyContext?: ReplyContext;
	replyTargetIsSameSpeaker?: boolean;
	forwarded: boolean;
}
export async function classifyGroupTurn(
	ctx: RoutingInput,
	text: string,
	userName: string,
	imageAttached?: boolean,
) {
	const chatId = ctx.chatId;
	if (!chatId || !text.trim()) return null;
	const buffer = await loadSensory(chatId);
	const messageDate = ctx.timestamp && Math.floor(ctx.timestamp / 1000);
	const messageId = ctx.messageId;
	// Use ordered numeric receipts for new messages and timestamps for older buffers.
	const recentMessages = buffer.messages.filter((turn) => {
		if (turn.role !== "model") return true;
		const receipt = turn.messageId ?? turn.telegramMessageId;
		if (typeof messageId === "number" && typeof receipt === "number")
			return receipt < messageId;
		return !messageDate || Math.floor(turn.timestamp / 1000) <= messageDate;
	});
	const lastBotMessage = recentMessages.findLast(
		(message) => message.role === "model",
	);
	const messageAt = messageDate ? messageDate * 1000 : Date.now();

	const decision = await classifyGroupSocialIntent({
		mode: "message",
		botName: getBotName(),
		currentSpeaker: userName,
		currentMessage: text,
		imageAttached,
		recentMessages,
		lastBotMessage: lastBotMessage?.content,
		minutesSinceLastBotMessage: lastBotMessage
			? Math.max(0, Math.round((messageAt - lastBotMessage.timestamp) / 60_000))
			: undefined,
		replyContext: toClassifierReplyContext(ctx.replyContext),
		replyTargetIsSameSpeaker: ctx.replyTargetIsSameSpeaker,
	});
	if (decision?.addressing === "continuation" && !lastBotMessage) return null;
	return decision;
}

export interface MediaRoute {
	groupRequestDecision?: GroupRequestDecision;
	mentionType: MentionType;
	groupContinuation?: boolean;
	groupQuestion?: boolean;
}

export function mediaRouteFromDecision(
	ctx: RoutingInput,
	mentionType: MentionType,
	decision: Awaited<ReturnType<typeof classifyGroupTurn>>,
): MediaRoute {
	if (mentionType !== "none" || decision?.action !== "respond")
		return { mentionType };
	if (decision.addressing === "direct") return { mentionType: "name" };
	if (ctx.forwarded) return { mentionType };
	// A speaker can point back to their own clip to answer the bot's request.
	// Only a model-confirmed continuation can use that reference implicitly.
	if (
		decision.addressing === "continuation" &&
		(!ctx.replyContext ||
			(ctx.replyContext.video && ctx.replyTargetIsSameSpeaker))
	)
		return { mentionType, groupContinuation: true };
	if (!ctx.replyContext && decision.addressing === "group_question")
		return { mentionType, groupQuestion: true };
	return { mentionType };
}
