import { generateResponse } from "./ai/core.ts";
import { extractFollowUps, matchFollowUpTopics } from "./ai/evaluation.ts";
import { trackBackground } from "./background-tasks.ts";
import {
	BOT_TZ,
	botNow,
	clampToReasonableHours,
	isReasonableHour,
} from "./bot-time.ts";
import { pulseTypingBeforeSend } from "./chat-actions.ts";
import {
	DeliveryDenied,
	type MessagingPort,
	sendText,
} from "./contracts/messaging.ts";
import { access, isGroupId } from "./core/access.ts";
import { log } from "./logger.ts";
import {
	addMessageToSensory,
	loadSensory,
	withChatLock,
	withFollowUpsLock,
} from "./memory/index.ts";
import { drainPromotionSpool } from "./memory/promotion.ts";
import { followUpsSchema } from "./memory/schemas.ts";
import { readStore, writeStore } from "./memory/storage.ts";
import { lastCheckIn, reserveProactive } from "./proactive-delivery.ts";
import { capabilities } from "./prompt/modes.ts";
import { BOT_PRIVACY } from "./prompt/privacy.ts";
import type { ChatMessage } from "./providers/types.ts";
import { memoryPath } from "./runtime-paths.ts";

import type { ConversationMessage, FollowUp } from "./types.ts";

export const FOLLOW_UPS_PATH = memoryPath("follow-ups.json");

const MAX_PENDING = 5;
const MAX_SENDS_PER_DAY = 2;
const COOLDOWN_BETWEEN_SENDS_MS = 2 * 60 * 60 * 1000; // 2 hours
const EXPIRATION_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
const MAX_ATTEMPTS = 3;
export const ACTIVE_CONVERSATION_MS = 15 * 60 * 1000; // 15 minutes
// A detected event similar to any follow-up tracked within this window is a
// rehash, not news — without this the same topic gets re-detected from memory
// for weeks (e.g. the same dinner plan resurfacing in every conversation).
export const EVENT_DEDUP_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

// --- Storage ---

export async function loadFollowUps(): Promise<FollowUp[]> {
	return readStore(FOLLOW_UPS_PATH, followUpsSchema, () => []);
}

export async function saveFollowUps(followUps: FollowUp[]): Promise<void> {
	await writeStore(FOLLOW_UPS_PATH, followUps, followUpsSchema, true);
}

/**
 * True when the event matches any follow-up tracked in the recent window,
 * regardless of status — a sent, cancelled, or expired follow-up on the same
 * topic means bringing it up again would feel like nagging, not interest.
 */
export async function isDuplicateOfRecentFollowUp(
	all: FollowUp[],
	chatId: number,
	event: string,
	now = Date.now(),
	match = matchFollowUpTopics,
): Promise<boolean | null> {
	const cutoff = now - EVENT_DEDUP_WINDOW_MS;
	const candidates = all.filter(
		(fu) =>
			fu.chatId === chatId && Math.max(fu.detectedAt, fu.sentAt ?? 0) >= cutoff,
	);
	if (!candidates.length) return false;
	const matches = await match("duplicate", event, candidates);
	return matches === null ? null : matches.size > 0;
}

/**
 * Events of any follow-up tracked in the window — used by check-ins as
 * stale topics the proactive generator must not bring up again.
 */
export async function getRecentFollowUpEvents(
	chatId: number,
	windowMs = EVENT_DEDUP_WINDOW_MS,
): Promise<string[]> {
	const all = await loadFollowUps();
	const cutoff = Date.now() - windowMs;
	return all
		.filter(
			(fu) =>
				fu.chatId === chatId &&
				Math.max(fu.detectedAt, fu.sentAt ?? 0) >= cutoff,
		)
		.map((fu) => fu.event);
}

export async function addFollowUp(
	followUp: Omit<FollowUp, "id" | "status" | "attempts">,
): Promise<boolean> {
	return withFollowUpsLock(async () => {
		const all = await loadFollowUps();
		const pending = all.filter((fu) => fu.status === "pending");

		if (pending.length >= MAX_PENDING) {
			log.debug("[follow-ups] Max pending reached, skipping new follow-up");
			return false;
		}

		const duplicate = await isDuplicateOfRecentFollowUp(
			all,
			followUp.chatId,
			followUp.event,
		);
		if (duplicate !== false) return false;

		const newFollowUp: FollowUp = {
			...followUp,
			id: `fu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
			status: "pending",
			attempts: 0,
		};

		all.push(newFollowUp);
		await saveFollowUps(all);

		log.debug(
			`[follow-ups] Added: ${newFollowUp.id} scheduled for ${new Date(newFollowUp.scheduledFor).toISOString()}`,
		);
		return true;
	});
}

// --- Scheduling ---

export { clampToReasonableHours } from "./bot-time.ts";

// --- Expiration ---

// Mutates the given array; caller persists (inside the follow-ups lock).
function expireStaleFollowUps(all: FollowUp[], now = Date.now()): boolean {
	let changed = false;

	for (const fu of all) {
		if (fu.status === "pending" && now - fu.scheduledFor > EXPIRATION_MS) {
			fu.status = "expired";
			changed = true;
			log.debug(`[follow-ups] Expired: ${fu.id}`);
		}
	}

	return changed;
}

// --- Rate Limiting ---

// Legacy entries predate sentAt; scheduledFor is the closest proxy for them.
function sentAtOf(fu: FollowUp): number {
	return fu.status === "sent"
		? (fu.sentAt ?? fu.scheduledFor)
		: (fu.deliveryUnconfirmedAt ?? 0);
}

export function getSendsToday(all: FollowUp[], now = Date.now()): number {
	const todayMs = botNow(now).startOf("day").valueOf();

	return all.filter((fu) => sentAtOf(fu) > todayMs).length;
}

export function getLastSendTime(all: FollowUp[]): number {
	let lastSent = 0;
	for (const fu of all) {
		if (sentAtOf(fu) > lastSent) {
			lastSent = sentAtOf(fu);
		}
	}
	return lastSent;
}

export async function wasFollowUpSentToday(now = Date.now()): Promise<boolean> {
	return getSendsToday(await loadFollowUps(), now) > 0;
}

// --- Cancellation ---

export async function checkAndCancelResolvedFollowUps(
	chatId: number,
	userContent: string,
	messageAt = Date.now(),
	match = matchFollowUpTopics,
): Promise<void> {
	if (process.env.ENABLE_FOLLOW_UPS !== "true") return;
	await withFollowUpsLock(async () => {
		const all = await loadFollowUps();
		const pending = all.filter(
			(fu) =>
				fu.status === "pending" &&
				fu.chatId === chatId &&
				messageAt > (fu.sourceMessageAt ?? fu.detectedAt),
		);

		if (pending.length === 0) return;

		const matched = await match("resolved", userContent, pending);
		if (!matched?.size) return;
		for (const fu of pending) {
			if (matched.has(fu.id)) fu.status = "cancelled";
		}
		await saveFollowUps(all);
	});
}

// --- Follow-up message generation ---

async function generateFollowUpMessage(followUp: FollowUp): Promise<string> {
	const systemPrompt = `${BOT_PRIVACY}\n\nYou are a casual friend. Generate a natural, brief variation of the given question, in the same language as the question. Don't explain anything — respond only with the varied question.`;
	const messages: ChatMessage[] = [
		{ role: "user", content: followUp.followUpQuestion },
	];
	return generateResponse(systemPrompt, messages);
}

// --- Main checker (called from setInterval) ---

function isCurrentOwnerChat(chatId: number): boolean {
	return (
		Number.isSafeInteger(chatId) &&
		!isGroupId(chatId) &&
		chatId === access().directChatId
	);
}

function nextDue(all: FollowUp[], now: number) {
	if (
		getSendsToday(all, now) >= MAX_SENDS_PER_DAY ||
		now - getLastSendTime(all) < COOLDOWN_BETWEEN_SENDS_MS
	)
		return;
	return all.find(
		(fu) =>
			fu.status === "pending" &&
			fu.scheduledFor <= now &&
			now - fu.scheduledFor <= EXPIRATION_MS &&
			(fu.nextAttemptAt ?? 0) <= now &&
			isCurrentOwnerChat(fu.chatId),
	);
}

export async function deferCheckIn(chatId: number, now: number) {
	const all = await loadFollowUps();
	return (
		getSendsToday(all, now) > 0 ||
		(process.env.ENABLE_FOLLOW_UPS === "true" &&
			nextDue(all, now)?.chatId === chatId)
	);
}

let followUpTickRunning = false;

export async function checkAndSendFollowUps(
	api: MessagingPort,
	isBotOff: () => boolean,
	isSleepingHour: () => boolean,
	dependencies: {
		generate: typeof generateFollowUpMessage;
		pulse: typeof pulseTypingBeforeSend;
		match?: typeof matchFollowUpTopics;
		now?: () => number;
	} = {
		generate: generateFollowUpMessage,
		pulse: pulseTypingBeforeSend,
	},
): Promise<void> {
	const clock = dependencies.now ?? Date.now;
	const allowed = () =>
		process.env.ENABLE_FOLLOW_UPS === "true" &&
		!isBotOff() &&
		!isSleepingHour() &&
		isReasonableHour(clock());
	if (!capabilities.proactive || followUpTickRunning || !allowed()) return;
	followUpTickRunning = true;
	try {
		const followUp = await withFollowUpsLock(async () => {
			const all = await loadFollowUps();
			const now = clock();
			if (expireStaleFollowUps(all, now)) await saveFollowUps(all);
			return nextDue(all, now);
		});
		if (!followUp || !api.canSend(followUp.chatId, "proactive")) return;

		const update = (change: (current: FollowUp, all: FollowUp[]) => boolean) =>
			withFollowUpsLock(async () => {
				const all = await loadFollowUps();
				const current = all.find((entry) => entry.id === followUp.id);
				if (!current || !change(current, all)) return false;
				await saveFollowUps(all);
				return true;
			});
		const retry = (current: FollowUp) => {
			if (current.attempts >= MAX_ATTEMPTS) current.status = "expired";
			else {
				current.status = "pending";
				current.nextAttemptAt =
					clock() + 5 * 60_000 * 2 ** Math.max(0, current.attempts - 1);
			}
		};
		const buffer = await loadSensory(followUp.chatId);
		if (clock() - buffer.lastActivity < ACTIVE_CONVERSATION_MS) return;
		const recentText = buffer.messages
			.filter(
				(m) =>
					m.role === "user" &&
					m.userTextVerified === true &&
					m.timestamp > (followUp.sourceMessageAt ?? followUp.detectedAt),
			)
			.map((m) => m.userText)
			.join("\n");
		const matched = recentText.trim()
			? await (dependencies.match ?? matchFollowUpTopics)(
					"resolved",
					recentText,
					[followUp],
				)
			: new Set<string>();
		if (matched === null || matched.has(followUp.id)) {
			await update((current) => {
				if (current.status !== "pending") return false;
				if (matched) current.status = "cancelled";
				else retry(current);
				return true;
			});
			return;
		}

		let release: (() => boolean) | undefined;
		let reservation: number | undefined;
		let message: string;
		try {
			message = await dependencies.generate(followUp);
			if (!message.trim()) throw new Error("Empty follow-up");
			if (!allowed() || !isCurrentOwnerChat(followUp.chatId)) return;
			await dependencies.pulse(api, followUp.chatId);
			release = reserveProactive(followUp.chatId);
			if (
				!release ||
				clock() - (await lastCheckIn(followUp.chatId)) < ACTIVE_CONVERSATION_MS
			)
				return;
			if (
				!allowed() ||
				!isCurrentOwnerChat(followUp.chatId) ||
				clock() - (await loadSensory(followUp.chatId)).lastActivity <
					ACTIVE_CONVERSATION_MS
			)
				return;

			const attemptedAt = clock();
			const reserved = await update((current, all) => {
				if (!allowed() || nextDue(all, clock())?.id !== current.id)
					return false;
				if (
					current.status !== "pending" ||
					current.attempts !== followUp.attempts
				)
					return false;
				current.attempts++;
				current.status = "expired";
				current.deliveryUnconfirmedAt = attemptedAt;
				return true;
			});
			if (!reserved) return;
			reservation = attemptedAt;
			const delivered = await sendText(
				api,
				followUp.chatId,
				message,
				"proactive",
				{ formatted: true },
			);
			await update((current) => {
				if (current.deliveryUnconfirmedAt !== attemptedAt) return false;
				current.status = "sent";
				current.sentAt = clock();
				delete current.deliveryUnconfirmedAt;
				delete current.nextAttemptAt;
				return true;
			});
			const botMessage: ConversationMessage = {
				role: "model",
				content: message,
				timestamp: clock(),
				messageId: delivered.messageId,
			};
			await withChatLock(followUp.chatId, async () => {
				const fresh = await loadSensory(followUp.chatId);
				const overflow = await addMessageToSensory(fresh, botMessage);
				if (overflow)
					trackBackground(
						"proactive-promotion",
						drainPromotionSpool(fresh.chatId),
					);
			});
		} catch (error) {
			log.error("[follow-ups] Follow-up could not finish:", error);
			await update((current) => {
				if (reservation !== undefined) {
					if (
						!(error instanceof DeliveryDenied || api.rejected?.(error)) ||
						current.deliveryUnconfirmedAt !== reservation
					)
						return false;
					delete current.deliveryUnconfirmedAt;
				} else {
					if (current.status !== "pending") return false;
					current.attempts++;
				}
				retry(current);
				return true;
			});
		} finally {
			release?.();
		}
	} finally {
		followUpTickRunning = false;
	}
}

// --- Detection hook (called from handlers) ---

export async function detectAndStoreFollowUps(
	chatId: number,
	recentMessages: string,
	latestMessage: string,
	sourceMessageAt = Date.now(),
): Promise<void> {
	if (process.env.ENABLE_FOLLOW_UPS !== "true") return;

	const currentDate = `${botNow().format()} (${BOT_TZ})`;

	const extracted = await extractFollowUps(
		recentMessages,
		currentDate,
		latestMessage,
	);

	for (const fu of extracted) {
		const eventTime = new Date(fu.when).getTime();
		const scheduledFor = clampToReasonableHours(
			eventTime + fu.followUpDelayHours * 60 * 60 * 1000,
		);

		// Don't schedule in the past
		if (scheduledFor <= Date.now()) {
			log.debug("[follow-ups] Skipping past follow-up");
			continue;
		}

		await addFollowUp({
			chatId,
			event: fu.event,
			followUpQuestion: fu.question,
			detectedAt: Date.now(),
			sourceMessageAt,
			scheduledFor,
		});
	}
}

// --- Initialization ---

export async function initFollowUps(): Promise<void> {
	await saveFollowUps(await loadFollowUps());
}
