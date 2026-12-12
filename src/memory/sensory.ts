import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isGroupId } from "../core/access.ts";
import { capabilities } from "../prompt/modes.ts";
import { memoryPath } from "../runtime-paths.ts";
import type { ConversationMessage, SensoryBuffer } from "../types.ts";
import { isFileNotFound } from "../utils.ts";
import type { PromotionSource } from "./promotion-metrics.ts";
import { defaultPromotionBar } from "./promotion-policy.ts";
import { messageIdentity, spoolChunk } from "./promotion-spool.ts";
import { sensorySchema } from "./schemas.ts";
import { readStore, writeStore } from "./storage.ts";
import { CURRENT_SCHEMA_VERSION, unwrapVersioned } from "./versioning.ts";

export const SENSORY_DIR = memoryPath("sensory");

const SENSORY_MAX_MESSAGES = 10;
const SENSORY_OVERFLOW_COUNT = 5; // Default messages returned on overflow
const OVERFLOW_MIN_SPLIT = 3; // Boundary-aware overflow: smallest chunk
const OVERFLOW_MAX_SPLIT = 7; // Boundary-aware overflow: largest chunk
const OVERFLOW_BOUNDARY_GAP_MS = 30 * 60 * 1000; // Gap that marks a topic boundary
const OVERFLOW_CONTEXT_TAIL_COUNT = 3; // Read-only overlap messages for group splits
const INACTIVITY_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
function sensoryPath(chatId: number): string {
	return `${SENSORY_DIR}/${chatId}.json`;
}

function rememberLastUserMessage(buffer: SensoryBuffer): void {
	for (const message of buffer.messages) {
		if (message.role === "user")
			buffer.lastUserMessageAt = Math.max(
				buffer.lastUserMessageAt ?? 0,
				message.timestamp,
			);
	}
}

const transient = new Map<number, SensoryBuffer>();
export async function loadSensory(chatId: number): Promise<SensoryBuffer> {
	if (!capabilities.durableMemory) {
		const previous = transient.get(chatId);
		if (
			previous &&
			Date.now() - previous.lastActivity <= INACTIVITY_THRESHOLD_MS
		)
			return structuredClone(previous);
		return {
			chatId,
			messages: [],
			lastActivity: Date.now(),
			messageCountSincePromotion: 0,
		};
	}
	try {
		const data = await readFile(sensoryPath(chatId), "utf-8");
		const buffer = sensorySchema.parse(unwrapVersioned(JSON.parse(data)));
		rememberLastUserMessage(buffer);

		// Clear messages if inactive for > 3 days. The remainder is spooled for
		// episode promotion instead of being discarded — the last messages before
		// a silence are often the memorable ones. The deterministic id (derived
		// from state that only changes on save) makes repeated loads idempotent.
		if (Date.now() - buffer.lastActivity > INACTIVITY_THRESHOLD_MS) {
			if (buffer.messages.length > 0) {
				await spoolChunk({
					chatId,
					messages: buffer.messages,
					reason: "inactivity-wipe",
					id: `wipe_${chatId}_${buffer.lastActivity}_${buffer.messages.length}`,
				});
			}
			buffer.messages = [];
			buffer.lastPromotedTail = undefined;
		}

		return buffer;
	} catch (err) {
		if (!isFileNotFound(err)) {
			throw err;
		}
		return {
			chatId,
			messages: [],
			lastActivity: Date.now(),
			messageCountSincePromotion: 0,
		};
	}
}

/**
 * Persist the inactivity wipe for a chat: if the on-disk buffer is still stale
 * and holds messages, save it with messages cleared. Must run before a spooled
 * inactivity-wipe chunk is promoted — otherwise a later load of the still-stale
 * buffer would re-spool the chunk after its removal, promoting it twice.
 * Preserves lastActivity (unlike saveSensory) so the follow-up/check-in
 * "active conversation" guards don't mistake a dead chat for a live one.
 * Call under withChatLock.
 */
export async function persistInactivityWipe(chatId: number): Promise<void> {
	try {
		const data = await readFile(sensoryPath(chatId), "utf-8");
		const buffer = sensorySchema.parse(unwrapVersioned(JSON.parse(data)));
		rememberLastUserMessage(buffer);
		if (
			buffer.messages.length === 0 ||
			Date.now() - buffer.lastActivity <= INACTIVITY_THRESHOLD_MS
		) {
			return;
		}
		buffer.messages = [];
		buffer.lastPromotedTail = undefined;
		buffer.schemaVersion = CURRENT_SCHEMA_VERSION;
		await writeStore(sensoryPath(chatId), buffer, sensorySchema);
	} catch (err) {
		if (!isFileNotFound(err)) throw err;
	}
}

export async function saveSensory(buffer: SensoryBuffer): Promise<void> {
	rememberLastUserMessage(buffer);
	buffer.lastActivity = Date.now();
	if (!capabilities.durableMemory) {
		transient.set(buffer.chatId, structuredClone(buffer));
		return;
	}
	buffer.schemaVersion = CURRENT_SCHEMA_VERSION;
	await writeStore(sensoryPath(buffer.chatId), buffer, sensorySchema);
}

/**
 * Pick how many of the oldest messages to promote on overflow. Defaults to 5,
 * but shifts to the largest time gap (>= 30 min) between consecutive messages
 * within [3, 7] so chunks end on conversation boundaries instead of mid-topic.
 */
function findOverflowSplitCount(messages: ConversationMessage[]): number {
	let bestCount = SENSORY_OVERFLOW_COUNT;
	let bestGap = 0;
	for (let count = OVERFLOW_MIN_SPLIT; count <= OVERFLOW_MAX_SPLIT; count++) {
		const before = messages[count - 1];
		const after = messages[count];
		if (!before || !after) break;
		const gap = after.timestamp - before.timestamp;
		if (gap >= OVERFLOW_BOUNDARY_GAP_MS && gap > bestGap) {
			bestGap = gap;
			bestCount = count;
		}
	}
	return bestCount;
}

/**
 * Add a message to the sensory buffer.
 * Returns overflow messages (oldest 3-7, split at a conversation boundary
 * when one exists) if the buffer exceeds 10, otherwise null.
 */
export async function addMessageToSensory(
	buffer: SensoryBuffer,
	message: ConversationMessage,
	options: { minImportance?: number; source?: PromotionSource } = {},
): Promise<ConversationMessage[] | null> {
	buffer.messages.push({ ...message, id: message.id ?? randomUUID() });
	rememberLastUserMessage(buffer);
	buffer.messageCountSincePromotion++;

	let overflow: ConversationMessage[] | null = null;

	if (!capabilities.durableMemory) {
		buffer.messages = buffer.messages.slice(-SENSORY_MAX_MESSAGES);
		await saveSensory(buffer);
		return null;
	}
	if (buffer.messages.length > SENSORY_MAX_MESSAGES) {
		const splitCount = findOverflowSplitCount(buffer.messages);
		overflow = buffer.messages.slice(0, splitCount);
		const lastTail = buffer.lastPromotedTail?.at(-1);
		const firstOverflow = overflow[0];
		const contextMessages =
			isGroupId(buffer.chatId) &&
			buffer.lastPromotedTail?.length &&
			lastTail &&
			firstOverflow &&
			firstOverflow.timestamp - lastTail.timestamp <= OVERFLOW_BOUNDARY_GAP_MS
				? buffer.lastPromotedTail
				: undefined;
		// Journal first. A crash before the sensory save is recovered by commitSpooledRemoval.
		await spoolChunk({
			chatId: buffer.chatId,
			messages: overflow,
			contextMessages,
			reason: "overflow",
			minImportance: options.minImportance ?? defaultPromotionBar(),
			source: options.source ?? "active",
		});
		buffer.messages = buffer.messages.slice(splitCount);
		buffer.lastPromotedTail = isGroupId(buffer.chatId)
			? overflow.slice(-OVERFLOW_CONTEXT_TAIL_COUNT)
			: undefined;
	}

	await saveSensory(buffer);
	return overflow;
}

/** Complete an interrupted sensory-to-spool transfer without changing activity time. Call under the chat lock. */
export async function commitSpooledRemoval(
	chatId: number,
	messages: ConversationMessage[],
): Promise<void> {
	const buffer = await readStore(
		sensoryPath(chatId),
		sensorySchema.nullable(),
		() => null,
	);
	if (!buffer) return;
	rememberLastUserMessage(buffer);
	const ids = new Set(messages.map(messageIdentity));
	const remaining = buffer.messages.filter(
		(message) => !ids.has(messageIdentity(message)),
	);
	if (remaining.length === buffer.messages.length) return;
	buffer.messages = remaining;
	await writeStore(sensoryPath(chatId), buffer, sensorySchema);
}
