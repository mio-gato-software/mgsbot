import { readdir } from "node:fs/promises";
import type { Api } from "grammy";
import { generateResponse } from "./ai/core.ts";
import { trackBackground } from "./background-tasks.ts";
import {
	botNow,
	clampToReasonableHours,
	getWeekStart,
	isReasonableHour,
} from "./bot-time.ts";
import { pulseTypingBeforeSend } from "./chat-actions.ts";
import {
	ACTIVE_CONVERSATION_MS,
	deferCheckIn,
	getRecentFollowUpEvents,
} from "./follow-ups.ts";
import { log } from "./logger.ts";
import {
	addMessageToSensory,
	loadSensory,
	withChatLock,
	withCheckInsLock,
} from "./memory/index.ts";
import { drainPromotionSpool } from "./memory/promotion.ts";
import { checkInsSchema } from "./memory/schemas.ts";
import { readStore, writeStore } from "./memory/storage.ts";
import { CHECK_INS_PATH, reserveProactive } from "./proactive-delivery.ts";
import { assembleSystemPrompt } from "./prompt/assemble.ts";
import { buildPromptContext } from "./prompt/context.ts";
import { buildMessages } from "./prompt/history.ts";
import { capabilities } from "./prompt/modes.ts";
import { retrieveMemoryContext } from "./prompt/retrieval.ts";
import { memoryPath } from "./runtime-paths.ts";
import {
	isTelegramRejection,
	withMarkdownFallback,
} from "./telegram-delivery.ts";
import type {
	CheckInSlot,
	CheckInState,
	ConversationMessage,
} from "./types.ts";
import { isFileNotFound } from "./utils.ts";

const SENSORY_DIR = memoryPath("sensory");

const POSTPONE_MS = 60 * 60 * 1000; // 1 hour

// Silence-aware backoff: once this many consecutive proactive messages get no
// reply, drop to at most one check-in per week until the user writes again —
// a real friend backs off instead of insisting.
const UNANSWERED_BACKOFF_THRESHOLD = 2;
const RECENT_MESSAGES_KEPT = 5;

const CHECK_IN_STRATEGIES = [
	"random_thought",
	"memory_callback",
	"sharing_moment",
	"reaction",
	"weather_vibe",
	"curiosity",
] as const;

type CheckInStrategy = (typeof CHECK_IN_STRATEGIES)[number];

// --- Storage ---

async function loadCheckIns(): Promise<CheckInState[]> {
	return readStore(CHECK_INS_PATH, checkInsSchema, () => []);
}

async function saveCheckIns(states: CheckInState[]): Promise<void> {
	await withCheckInsLock(() =>
		writeStore(CHECK_INS_PATH, states, checkInsSchema, true),
	);
}

// --- Scheduling ---

export { clampToReasonableHours, getWeekStart } from "./bot-time.ts";

/**
 * Generate random time slots for the week with weighted hour distribution.
 * Weighted toward morning (10-12) and evening (17-20) windows.
 */
export function generateWeeklySlots(
	checkInsPerWeek: number,
	now = Date.now(),
): CheckInSlot[] {
	const today = botNow(now);
	const monday = today.startOf("day").subtract((today.day() + 6) % 7, "day");

	// Available days: 0=Mon through 6=Sun
	const availableDays: number[] = [];
	for (let d = 0; d < 7; d++) {
		const dayTs = monday.add(d, "day").valueOf();
		// Only include future days (or today if early enough)
		if (dayTs + (21 * 60 + 30) * 60_000 > now) {
			availableDays.push(d);
		}
	}

	if (availableDays.length === 0) return [];

	// Pick N random days with minimum 2-day gap
	const selectedDays = pickDaysWithGap(
		availableDays,
		Math.min(checkInsPerWeek, availableDays.length),
		2,
	);

	// Weighted hours: prefer 10-12 and 17-20
	const weightedHours = [
		8, 9, 10, 10, 10, 11, 11, 11, 12, 12, 13, 14, 15, 16, 17, 17, 17, 18, 18,
		18, 19, 19, 19, 20, 20,
	];

	const slots: CheckInSlot[] = [];
	for (const dayOffset of selectedDays) {
		const day = monday.add(dayOffset, "day");
		const candidates = [...weightedHours, 21].flatMap((hour) => {
			const start = day.hour(hour).minute(0).second(0).millisecond(0).valueOf();
			const first = Math.max(0, Math.floor((now - start) / 60_000) + 1);
			const last = hour === 21 ? 30 : 59;
			return first <= last ? [{ start, first, last }] : [];
		});
		const picked = candidates[Math.floor(Math.random() * candidates.length)];
		if (!picked) continue;
		const minute =
			picked.first +
			Math.floor(Math.random() * (picked.last - picked.first + 1));
		slots.push({
			scheduledFor: picked.start + minute * 60_000,
			status: "pending",
		});
	}
	return slots;
}

/**
 * Pick N days from available days with a minimum gap between them.
 */
export function pickDaysWithGap(
	available: number[],
	count: number,
	minGap: number,
): number[] {
	if (count <= 0 || available.length === 0) return [];

	// Shuffle available days
	const shuffled = [...available].sort(() => Math.random() - 0.5);
	const selected: number[] = [];

	for (const day of shuffled) {
		if (selected.length >= count) break;
		const tooClose = selected.some((s) => Math.abs(s - day) < minGap);
		if (!tooClose) {
			selected.push(day);
		}
	}

	// If we couldn't fill all slots with the gap constraint, relax and pick remaining
	if (selected.length < count) {
		for (const day of shuffled) {
			if (selected.length >= count) break;
			if (!selected.includes(day)) {
				selected.push(day);
			}
		}
	}

	return selected.sort((a, b) => a - b);
}

// --- Chat Discovery ---

async function getEligibleChatIds(): Promise<number[]> {
	const ownerUserId = process.env.OWNER_USER_ID;
	if (!ownerUserId) return [];

	try {
		const files = await readdir(SENSORY_DIR);
		const chatIds: number[] = [];
		for (const file of files) {
			if (!file.endsWith(".json")) continue;
			const id = Number.parseInt(file.replace(".json", ""), 10);
			// Only DM chats (chatId == userId for DMs in Telegram)
			if (!Number.isNaN(id) && String(id) === ownerUserId) {
				chatIds.push(id);
			}
		}
		return chatIds;
	} catch (err) {
		if (!isFileNotFound(err)) {
			log.error("[check-ins] Error reading sensory dir:", err);
		}
		return [];
	}
}

// --- Strategy Selection ---

export function pickStrategy(
	recentStrategies: string[],
	exclude: readonly string[] = [],
): CheckInStrategy {
	// Filter out recently used strategies to avoid repetition
	const available = CHECK_IN_STRATEGIES.filter(
		(s) => !recentStrategies.slice(-3).includes(s) && !exclude.includes(s),
	);
	const pool =
		available.length > 0
			? available
			: CHECK_IN_STRATEGIES.filter((s) => !exclude.includes(s));
	const finalPool = pool.length > 0 ? pool : [...CHECK_IN_STRATEGIES];
	return (
		finalPool[Math.floor(Math.random() * finalPool.length)] ?? "random_thought"
	);
}

/** True if the user has written anything after the given timestamp. */
export function hasUserMessageSince(
	messages: ConversationMessage[],
	since: number,
): boolean {
	return messages.some((m) => m.role === "user" && m.timestamp > since);
}

function getStrategyInstruction(strategy: CheckInStrategy): string {
	switch (strategy) {
		case "random_thought":
			return "A random thought just hit you — an idea, an opinion, something you saw or remembered. Share it as if you were sending an impulsive message to your best friend. Do NOT ask questions. Just drop the thought.";
		case "memory_callback":
			return "Something from your memories came to mind — something they told you, something you did together, a topic you shared. Mention it casually, as if you just remembered it. It can be nostalgic, funny, or just a 'that reminded me of...'. Do NOT turn it into a project-manager-style follow-up question.";
		case "sharing_moment":
			return "Share something you're 'doing' or 'living' right now based on the time of day and your personality. Tell it as if you were sharing a moment with someone close — what you're seeing, hearing, eating, feeling. Do NOT ask anything. Just share the moment.";
		case "reaction":
			return "React to something — an idea, something you 'saw', something that happened to you, a thought about something in the world. Express it with genuine emotion (surprise, excitement, amused outrage, etc.). The tone should be like when you message someone just because you need to react with somebody.";
		case "weather_vibe":
			return "Use the weather or the time of day as a base to share a VIBE, not a weather report. Talk about how it makes you feel, what it makes you want to do, or what it reminds you of. Make it personal and emotional, not informative.";
		case "curiosity":
			return "Bring up a topic that genuinely makes you curious based on something you know about the person. Do NOT phrase it as an interview question ('How's your project going?'). Instead, share your own perspective or reaction first and let the conversation flow naturally.";
	}
}

// --- Message Generation ---

async function generateCheckInMessage(
	chatId: number,
	strategy: CheckInStrategy,
	options?: { avoidTopics?: string[]; unanswered?: boolean },
): Promise<string> {
	const buffer = await loadSensory(chatId);

	const context = await retrieveMemoryContext({
		chatId,
		messages: buffer.messages,
		episodeLimit: 5,
		factLimit: 15,
		participantFactLimit: 10,
		nameWindow: buffer.messages.length || 1,
	});
	const systemPrompt = await assembleSystemPrompt(buildPromptContext(context));

	const strategyInstruction = getStrategyInstruction(strategy);

	const avoidTopics = (options?.avoidTopics ?? []).filter((t) => t.trim());
	const freshnessBlock = avoidTopics.length
		? `\n\nTopics you ALREADY brought up in recent proactive messages or follow-ups. Do NOT mention any of them again — not even as a joke, callback, or reproach. Pick something completely different:\n${avoidTopics
				.map((t) => `- "${t.slice(0, 150)}"`)
				.join("\n")}`
		: "";

	const unansweredBlock = options?.unanswered
		? `\n\nIMPORTANT: your recent proactive messages got NO reply. Act like a considerate friend:
- Do NOT mention the silence, do NOT reproach, do NOT ask why they haven't answered
- Do NOT revisit the topics of those unanswered messages
- Send something fresh, light, and self-contained that reads fine even if they never reply`
		: "";

	const checkInBlock = `\n\n## Special instruction: Proactive message
You are STARTING the conversation. The user didn't write to you — it just occurred to you to message them because that's how you are with people you care about.

${strategyInstruction}${freshnessBlock}${unansweredBlock}

How your message should sound:
- Like an impulsive WhatsApp message, 1-3 sentences max
- Prioritize SHARING and COMMENTING over ASKING — friends don't always ask questions, sometimes they just drop what they're thinking
- If you ask a question, it should NOT be a follow-up type ("how's X going?") — that sounds like a project manager
- Use your REAL personality: humor, exaggeration, drama, warmth, whatever comes natural
- Vary the style: don't always start the same way, don't always use the same tone
- Do NOT use special markers like [IMAGE:], [TTS], [SILENCE], or [REACT:]
- Write in the user's language (match the language they used in past messages)
- If you don't have enough context, share a random thought of yours`;

	const messages = buildMessages(buffer);

	// Add a synthetic internal instruction as the last "user" message
	messages.push({
		role: "user",
		content:
			"[System: Generate a proactive message to start a conversation. Respond ONLY with the message you would send, no explanations.]",
	});

	return generateResponse(systemPrompt + checkInBlock, messages);
}

// --- Main Loop ---

let checkInTickRunning = false;
export async function checkAndSendCheckIns(
	api: Api,
	isBotOff: () => boolean,
	isSleepingHour: () => boolean,
	dependencies: {
		generate: typeof generateCheckInMessage;
		pulse: typeof pulseTypingBeforeSend;
		now?: () => number;
	} = {
		generate: generateCheckInMessage,
		pulse: pulseTypingBeforeSend,
	},
): Promise<void> {
	if (process.env.ENABLE_CHECK_INS !== "true") return;
	if (isBotOff()) return;
	const clock = dependencies.now ?? Date.now;
	if (isSleepingHour() || !isReasonableHour(clock())) return;

	const chatIds = await getEligibleChatIds();
	if (chatIds.length === 0) return;

	const checkInsPerWeek = Math.max(
		1,
		Number.parseInt(process.env.CHECK_INS_PER_WEEK ?? "2", 10) || 2,
	);

	if (!capabilities.proactive || checkInTickRunning) return;
	checkInTickRunning = true;
	try {
		const states = await loadCheckIns();
		const currentWeekStart = getWeekStart(clock());
		let changed = false;

		for (const chatId of chatIds) {
			let state = states.find((s) => s.chatId === chatId);

			// Create state if missing
			if (!state) {
				state = {
					chatId,
					weekStart: currentWeekStart,
					slots: generateWeeklySlots(checkInsPerWeek, clock()),
					lastSentTimestamp: 0,
					recentStrategies: [],
				};
				states.push(state);
				changed = true;
				log.debug(
					`[check-ins] Created state for chat ${chatId} with ${state.slots.length} slots`,
				);
			}

			// New week? Regenerate slots
			if (state.weekStart !== currentWeekStart) {
				state.weekStart = currentWeekStart;
				state.slots = generateWeeklySlots(checkInsPerWeek, clock());
				changed = true;
				log.debug(
					`[check-ins] New week for chat ${chatId}, generated ${state.slots.length} slots`,
				);
			}

			// Find the next pending slot that's due
			const now = clock();
			const pendingSlot = state.slots.find(
				(s) => s.status === "pending" && s.scheduledFor <= now,
			);
			if (!pendingSlot) continue;

			// Guard: follow-up already sent today
			if (await deferCheckIn(chatId, now)) {
				log.debug("[check-ins] Follow-up due or sent today, skipping check-in");
				continue;
			}

			// Guard: active conversation
			const buffer = await loadSensory(chatId);
			if (now - buffer.lastActivity < ACTIVE_CONVERSATION_MS) {
				// Postpone by 1 hour
				pendingSlot.scheduledFor = clampToReasonableHours(now + POSTPONE_MS);
				changed = true;
				log.debug("[check-ins] Active conversation, postponed check-in");
				continue;
			}

			// Silence detection: has the user written since our last proactive send?
			const unansweredStreak =
				state.lastSentTimestamp > 0 &&
				(buffer.lastUserMessageAt ?? 0) <= state.lastSentTimestamp &&
				!hasUserMessageSince(buffer.messages, state.lastSentTimestamp)
					? (state.unansweredStreak ?? 0) + 1
					: 0;

			// Backoff: while the user stays silent, cap at one check-in per week.
			const sentThisWeek = state.slots.some(
				(s) => s.status === "sent" || s.status === "sending",
			);
			if (unansweredStreak >= UNANSWERED_BACKOFF_THRESHOLD && sentThisWeek) {
				pendingSlot.status = "skipped";
				changed = true;
				log.debug(
					`[check-ins] User silent (streak=${unansweredStreak}), skipping extra weekly slot for chat ${chatId}`,
				);
				continue;
			}

			// Freshness: never re-raise topics from recent proactive messages or
			// tracked follow-ups. Once the user goes quiet, also drop
			// memory_callback — it's the strategy that recycles old shared topics.
			const avoidTopics = [
				...(state.recentMessages ?? []).map((m) => m.text),
				...(await getRecentFollowUpEvents(chatId)),
			];
			const strategy = pickStrategy(
				state.recentStrategies,
				unansweredStreak >= 1 ? ["memory_callback"] : [],
			);

			let release: (() => boolean) | undefined;
			const previousSentAt = state.lastSentTimestamp;
			const previousStreak = state.unansweredStreak;
			try {
				const message = await dependencies.generate(chatId, strategy, {
					avoidTopics,
					unanswered: unansweredStreak >= 1,
				});

				if (!message.trim()) {
					log.debug("[check-ins] Empty message generated, skipping");
					pendingSlot.status = "skipped";
					changed = true;
					continue;
				}

				// Send the message (brief typing pulse first — a person types for a
				// moment before hitting send)
				await dependencies.pulse(api, chatId);
				release = reserveProactive(chatId);
				if (!release || (await deferCheckIn(chatId, clock()))) continue;
				if (
					isBotOff() ||
					isSleepingHour() ||
					!isReasonableHour(clock()) ||
					Number(process.env.OWNER_USER_ID) !== chatId ||
					clock() - (await loadSensory(chatId)).lastActivity <
						ACTIVE_CONVERSATION_MS
				)
					continue;
				// Persist the reservation before Telegram can accept the message.
				pendingSlot.status = "sending";
				state.lastSentTimestamp = clock();
				state.unansweredStreak = unansweredStreak;
				await saveCheckIns(states);
				await withMarkdownFallback((parseMode) =>
					api.sendMessage(
						chatId,
						message,
						parseMode ? { parse_mode: parseMode } : {},
					),
				);

				pendingSlot.status = "sent";
				state.lastSentTimestamp = clock();
				state.unansweredStreak = unansweredStreak;
				state.recentStrategies.push(strategy);
				if (state.recentStrategies.length > 5) {
					state.recentStrategies = state.recentStrategies.slice(-5);
				}
				state.recentMessages = [
					...(state.recentMessages ?? []),
					{ text: message.slice(0, 200), sentAt: state.lastSentTimestamp },
				].slice(-RECENT_MESSAGES_KEPT);
				await saveCheckIns(states);

				log.debug(
					`[check-ins] Sent check-in (strategy=${strategy}) to chat ${chatId}`,
				);

				// Save bot message to sensory buffer for continuity
				const botMessage: ConversationMessage = {
					role: "model",
					content: message,
					timestamp: Date.now(),
				};
				await withChatLock(chatId, async () => {
					const fresh = await loadSensory(chatId);
					const overflow = await addMessageToSensory(fresh, botMessage);
					if (overflow)
						trackBackground(
							"proactive-promotion",
							drainPromotionSpool(fresh.chatId),
						);
				});
			} catch (error) {
				log.error("[check-ins] Error sending check-in:", error);
				if (
					pendingSlot.status === "pending" ||
					(pendingSlot.status === "sending" && isTelegramRejection(error))
				) {
					pendingSlot.status = "skipped";
					state.lastSentTimestamp = previousSentAt;
					state.unansweredStreak = previousStreak;
					changed = true;
				}
			} finally {
				release?.();
			}
		}

		if (changed) await saveCheckIns(states);
	} finally {
		checkInTickRunning = false;
	}
}

// --- Initialization ---

export async function initCheckIns(): Promise<void> {
	await saveCheckIns(await loadCheckIns());
}
