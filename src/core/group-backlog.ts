import { classifyGroupBacklog } from "../ai/classifiers.ts";
import { isBotOff, isSleepingHour } from "../bot-state.ts";
import { getBotName } from "../config.ts";
import { type TurnContext, textOnly } from "../contracts/messaging.ts";
import { loadSensory } from "../memory/index.ts";
import { buildMessages } from "../prompt/history.ts";
import { prepareTurn } from "../turn-memory.ts";
import type { MentionType } from "../types.ts";
import { truncateText } from "../utils.ts";
import {
	defaultConversationDependencies,
	processConversation,
} from "./conversation.ts";
import type { ReplyContext } from "./routing.ts";

interface PendingTurn {
	reply?: ReplyContext;
	context: TurnContext;
	mention: MentionType;
}

export async function processGroupBacklog(
	parts: PendingTurn[],
	dependencies = defaultConversationDependencies,
	classify = classifyGroupBacklog,
) {
	const last = parts.at(-1)?.context;
	if (!last || isBotOff() || isSleepingHour()) return;
	const previous = await loadSensory(last.chatId);
	// Sensory overflow can evict the first question before generation. Keep
	// a small excerpt from every speaker independently of the rolling buffer.
	const budget = Math.floor(12_000 / parts.length);
	const pending = [];
	for (const { context, mention, reply } of parts) {
		const { chatId, timestamp, turn } = context;
		await prepareTurn(chatId, turn, { kind: "observe", timestamp });
		pending.push({
			speaker: truncateText(turn.name, 80),
			minutesAgo:
				timestamp && Math.max(0, Math.floor((Date.now() - timestamp) / 60_000)),
			mention,
			text: truncateText(turn.directUserText ?? "", budget),
			replyContext: reply && {
				speaker: truncateText(reply.senderName, 80),
				isBot: reply.isBot,
				text: truncateText(reply.content, Math.min(300, budget)),
			},
		});
	}
	const transcript = JSON.stringify(pending);
	if (
		!parts.some((part) => part.mention !== "none") &&
		!(await classify(getBotName(), previous.messages, transcript))
	)
		return;

	// The last message supplies the delivery address only. No combined
	// conversation can authorize actions on behalf of its final speaker.
	const delivery = last.delivery;
	await processConversation(
		{
			...last,
			delivery: {
				...delivery,
				capabilities: {
					...textOnly,
					scheduled: false,
					proactive: false,
					typingIndicator: delivery.capabilities.typingIndicator,
					maxTextLength: delivery.capabilities.maxTextLength,
				},
			},
		},
		{
			userTurnAlreadyRecorded: true,
			skipHistoricalContext: true,
			groupBacklog: [
				...buildMessages(previous),
				{ role: "user", content: transcript },
			],
			botOff: isBotOff(),
			isSleepingHour: isSleepingHour(),
		},
		dependencies,
	);
}
