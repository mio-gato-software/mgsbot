import type { TurnContext } from "./contracts/messaging.ts";

export function groupPersonalityEnabled(): boolean {
	return (
		process.env.ENABLE_GROUP_PERSONALITY === "true" &&
		process.env.SIMPLE_ASSISTANT_MODE !== "true"
	);
}

export function groupMemberTurn(ctx: TurnContext) {
	const {
		chatId,
		turn: { userId, messageId, source },
	} = ctx;
	if (
		!groupPersonalityEnabled() ||
		!ctx.group ||
		!ctx.human ||
		chatId >= 0 ||
		(source !== "authored" && source !== "transcript") ||
		!userId ||
		!Number.isSafeInteger(userId) ||
		userId <= 0 ||
		typeof messageId !== "number" ||
		!Number.isSafeInteger(messageId) ||
		messageId <= 0
	)
		return;
	return { chatId, userId, messageId };
}
