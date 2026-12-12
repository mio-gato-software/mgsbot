import type { Activity, MessagingPort } from "./contracts/messaging.ts";
import { log } from "./logger.ts";

export type ChatAction = Activity;
interface Indicator {
	replyWithChatAction(action: Activity): Promise<unknown>;
}
const REFRESH_MS = 4_000;

export interface ChatActionHandle {
	/** Switch the indicator (e.g. typing → record_voice) and resend now. */
	update(action: ChatAction): void;
	/** Stop refreshing. Safe to call more than once. */
	stop(): void;
}

/**
 * Show a chat action immediately and keep it alive until stop() is called.
 * Send failures are swallowed — an indicator must never break the reply flow.
 */
export function startChatAction(
	ctx: Indicator,
	action: ChatAction,
	refreshMs = REFRESH_MS,
): ChatActionHandle {
	let current = action;
	let stopped = false;

	const send = () => {
		if (stopped) return;
		ctx.replyWithChatAction(current).catch((err) => {
			log.debug("[chat-action] Failed to send action:", err);
		});
	};

	send();
	const interval = setInterval(send, refreshMs);

	return {
		update(next: ChatAction) {
			if (stopped || current === next) return;
			current = next;
			send();
		},
		stop() {
			if (stopped) return;
			stopped = true;
			clearInterval(interval);
		},
	};
}

/** Run fn while keeping the given chat action alive; always stops after. */
export async function withChatAction<T>(
	ctx: Indicator,
	action: ChatAction,
	fn: () => Promise<T>,
	refreshMs = REFRESH_MS,
): Promise<T> {
	const handle = startChatAction(ctx, action, refreshMs);
	try {
		return await fn();
	} finally {
		handle.stop();
	}
}

/**
 * Brief "typing…" pulse before a proactive message sent via the raw API
 * (check-ins, follow-ups) — a person types for a moment before hitting send.
 */
export async function pulseTypingBeforeSend(
	api: MessagingPort,
	chatId: number,
	durationMs = 1_500 + Math.floor(Math.random() * 1_000),
): Promise<void> {
	try {
		if (!api.activity || !api.capabilities.typingIndicator) return;
		await api.activity(chatId, "typing");
		await new Promise((resolve) => setTimeout(resolve, durationMs));
	} catch (err) {
		log.debug("[chat-action] Failed to pulse typing:", err);
	}
}
