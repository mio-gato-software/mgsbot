/**
 * In-memory rate limits for spontaneous group replies.
 */

const GROUP_SPONTANEOUS_COOLDOWN_MS = 4 * 60 * 60 * 1000;
const GROUP_SPONTANEOUS_EVALUATION_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_SPONTANEOUS_REPLIES_PER_WINDOW = 1;

const groupAutoReplyTimestamps = new Map<number, number[]>();
const groupSpontaneousEvaluationTimestamps = new Map<number, number>();

export function canAutoReplyInGroup(chatId: number, now = Date.now()): boolean {
	const recent = (groupAutoReplyTimestamps.get(chatId) ?? []).filter(
		(ts) => now - ts <= GROUP_SPONTANEOUS_COOLDOWN_MS,
	);
	const last = recent[recent.length - 1];
	if (last && now - last < GROUP_SPONTANEOUS_COOLDOWN_MS) {
		groupAutoReplyTimestamps.set(chatId, recent);
		return false;
	}
	if (recent.length >= MAX_SPONTANEOUS_REPLIES_PER_WINDOW) {
		groupAutoReplyTimestamps.set(chatId, recent);
		return false;
	}
	return true;
}

export function canEvaluateSpontaneousReplyInGroup(
	chatId: number,
	now = Date.now(),
): boolean {
	const last = groupSpontaneousEvaluationTimestamps.get(chatId);
	return !last || now - last >= GROUP_SPONTANEOUS_EVALUATION_COOLDOWN_MS;
}

export function registerSpontaneousReplyEvaluation(
	chatId: number,
	now = Date.now(),
): void {
	groupSpontaneousEvaluationTimestamps.set(chatId, now);
}

export function registerGroupAutoReply(chatId: number, now = Date.now()): void {
	const recent = (groupAutoReplyTimestamps.get(chatId) ?? []).filter(
		(ts) => now - ts <= GROUP_SPONTANEOUS_COOLDOWN_MS,
	);
	recent.push(now);
	groupAutoReplyTimestamps.set(chatId, recent);
}

/** Clear all in-memory group state (used by tests). */
export function resetGroupState(): void {
	groupAutoReplyTimestamps.clear();
	groupSpontaneousEvaluationTimestamps.clear();
}
