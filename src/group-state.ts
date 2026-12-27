/** In-memory rate limits for spontaneous group replies. */
import { groupPersonalityEnabled } from "./group-personality.ts";

const MINUTE_MS = 60_000;
const GROUP_SPONTANEOUS_DEFAULT_COOLDOWN_MINUTES = 60;
const GROUP_SPONTANEOUS_LEGACY_COOLDOWN_MINUTES = 240;
const GROUP_SPONTANEOUS_ATTEMPT_COOLDOWN_MS = 10 * MINUTE_MS;

const groupAutoReplyTimestamps = new Map<number, number>();
const groupSpontaneousAttemptTimestamps = new Map<number, number>();
function groupSpontaneousCooldownMs(): number {
	if (!groupPersonalityEnabled())
		return GROUP_SPONTANEOUS_LEGACY_COOLDOWN_MINUTES * MINUTE_MS;
	const configured = Number(process.env.GROUP_SPONTANEOUS_COOLDOWN_MINUTES);
	const milliseconds = configured * MINUTE_MS;
	if (
		Number.isInteger(configured) &&
		Number.isSafeInteger(milliseconds) &&
		milliseconds > 0
	)
		return milliseconds;
	return GROUP_SPONTANEOUS_DEFAULT_COOLDOWN_MINUTES * MINUTE_MS;
}

export function canAutoReplyInGroup(chatId: number, now = Date.now()): boolean {
	const last = groupAutoReplyTimestamps.get(chatId);
	return last === undefined || now - last >= groupSpontaneousCooldownMs();
}

export function canEvaluateSpontaneousReplyInGroup(
	chatId: number,
	now = Date.now(),
) {
	const last = groupSpontaneousAttemptTimestamps.get(chatId);
	return (
		last === undefined || now - last >= GROUP_SPONTANEOUS_ATTEMPT_COOLDOWN_MS
	);
}
export function registerSpontaneousReplyEvaluation(
	chatId: number,
	now = Date.now(),
) {
	groupSpontaneousAttemptTimestamps.set(chatId, now);
}
export function registerGroupAutoReply(chatId: number, now = Date.now()): void {
	groupAutoReplyTimestamps.set(chatId, now);
}

/** Clear all in-memory group state (used by tests). */
export function resetGroupState(): void {
	groupAutoReplyTimestamps.clear();
	groupSpontaneousAttemptTimestamps.clear();
}
