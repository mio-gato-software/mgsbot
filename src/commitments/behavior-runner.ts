import { createHash } from "node:crypto";
import dayjs from "dayjs";
import { alertOwner, errorSummary } from "../alerts.ts";
import { isBotOff, isSleepingHour } from "../bot-state.ts";
import { logBotMessage } from "../chat-logger.ts";
import type { MessagingPort } from "../contracts/messaging.ts";
import { log } from "../logger.ts";
import { withChatLock } from "../memory/locks.ts";
import { addMessageToSensory, loadSensory } from "../memory/sensory.ts";
import {
	evaluateBehavior,
	renderBehavior,
	UnverifiableBehaviorEvidence,
} from "./behavior-evaluation.ts";
import { deliverScheduledMessage, type ScheduledMessage } from "./delivery.ts";
import { allowedCommitmentChat, commitmentsEnabled } from "./requests.ts";
import type { ConditionalBehavior, ScheduledTask } from "./schema.ts";
import { type CommitmentStore, commitments } from "./store.ts";

export interface BehaviorObservation {
	evidence: string[];
	persona: string;
	checkedAt: number;
}
export interface BehaviorServices {
	store: CommitmentStore;
	now: () => number;
	evaluate: typeof evaluateBehavior;
	render: typeof renderBehavior;
	deliver: (chatId: number, message: ScheduledMessage) => Promise<unknown>;
	record: (task: ScheduledTask, text: string) => Promise<void>;
	alert: (text: string) => Promise<void>;
	isOff: () => boolean;
	isSleeping: () => boolean;
	isAllowed: (chatId: number) => boolean;
}
const PREPARATION_LEASE_MS = 10 * 60000;
const day = (timestamp: number, task: ScheduledTask) =>
	dayjs.utc(timestamp).tz(task.timezone).format("YYYY-MM-DD");

function eligible(
	current: ScheduledTask | undefined,
	original: ScheduledTask,
	behavior: ConditionalBehavior,
	services: BehaviorServices,
): current is ScheduledTask {
	return (
		!!current &&
		(current.status === "active" ||
			// The scheduler completes a one-time task before running its effects.
			(current.status === "completed" &&
				current.schedule.frequency === "once" &&
				current.lastOccurrence?.status === "sent" &&
				original.lastOccurrence?.status === "preparing" &&
				current.lastOccurrence.dueAt === original.lastOccurrence.dueAt &&
				current.lastOccurrence.claimedAt ===
					original.lastOccurrence.claimedAt)) &&
		current.expiresAt > services.now() &&
		current.chatId === original.chatId &&
		(current.kind !== "event_watch" ||
			(current.lastOccurrence?.status === "preparing" &&
				current.lastOccurrence.claimedAt ===
					original.lastOccurrence?.claimedAt &&
				current.lastOccurrence.dueAt === original.lastOccurrence?.dueAt)) &&
		current.instruction === original.instruction &&
		JSON.stringify(current.behaviors?.find((b) => b.id === behavior.id)) ===
			JSON.stringify(behavior) &&
		!services.isOff() &&
		!services.isSleeping() &&
		services.isAllowed(current.chatId)
	);
}

const sending = new Set<string>();

/** Each behavior effect has a durable claim and send intent, independently of
 * the parent report. Generation failures can retry within limits. An
 * uncertain delivery outcome prevents automatic retries. */
export async function runTaskBehaviors(
	task: ScheduledTask,
	observation: BehaviorObservation,
	services: BehaviorServices,
): Promise<void> {
	if (task.kind === "reminder" || !task.behaviors?.length) return;
	const now = services.now();
	if (
		observation.checkedAt > now + 1000 ||
		now - observation.checkedAt > 60 * 60000
	)
		return;
	for (const behavior of task.behaviors) {
		let stage = "persistence";
		try {
			const current = (await services.store.read()).tasks.find(
				(t) => t.id === task.id,
			);
			if (!eligible(current, task, behavior, services)) continue;
			const previous = (current.behaviorEvents ?? []).filter(
				(e) => e.behaviorId === behavior.id,
			);
			stage = "evaluation";
			const result = await services.evaluate(
				behavior,
				observation.evidence,
				previous,
				day(services.now(), task),
			);
			stage = "persistence";
			if (result.outcome !== "matched") {
				if (task.kind === "event_watch" && result.outcome === "not_matched") {
					await services.store.transaction((state) => {
						const watch = state.tasks.find((t) => t.id === task.id);
						if (eligible(watch, task, behavior, services)) {
							watch.status = "completed";
							watch.nextRunAt = undefined;
						}
					});
				}
				log.info(`[behaviors] ${behavior.id}: ${result.outcome}`);
				continue;
			}
			for (const event of result.events) {
				const attemptId = crypto.randomUUID();
				const claimedAt = await services.store.transaction((state) => {
					const current = state.tasks.find((t) => t.id === task.id);
					if (!eligible(current, task, behavior, services)) return;
					const now = services.now();
					const today = day(now, task);
					const oldest = dayjs
						.utc(now)
						.tz(task.timezone)
						.subtract(behavior.maxEventAgeDays, "day")
						.format("YYYY-MM-DD");
					if (
						event.date > today ||
						event.date < oldest ||
						event.date < day(behavior.createdAt, task)
					)
						return;
					current.behaviorEvents = (current.behaviorEvents ?? []).filter(
						(e) => e.updatedAt > now - 35 * 86400000,
					);
					const existing = current.behaviorEvents.find(
						(e) => e.behaviorId === behavior.id && e.eventKey === event.key,
					);
					// A behavior prepares one creative output at a time, allowing the
					// next event to see the first event's saved creative history.
					if (
						current.behaviorEvents.some(
							(e) =>
								e.behaviorId === behavior.id &&
								e.eventKey !== event.key &&
								(e.status === "preparing" || e.status === "sending") &&
								now - e.updatedAt < PREPARATION_LEASE_MS,
						)
					)
						return;
					if (existing?.status === "sending") {
						if (!existing.attemptId || !sending.has(existing.attemptId))
							existing.status = "unknown";
						return;
					}
					if (
						existing &&
						(["sent", "unknown"].includes(existing.status) ||
							(existing.status === "preparing" &&
								now - existing.updatedAt < PREPARATION_LEASE_MS))
					)
						return;
					const attemptsToday = current.behaviorEvents
						.filter((e) => e.behaviorId === behavior.id)
						.flatMap((e) => e.attempts)
						.filter((at) => day(at, task) === today).length;
					if (
						attemptsToday >= behavior.maxPerDay ||
						(existing?.attempts.length ?? 0) >= 3
					)
						return;
					if (!existing && current.behaviorEvents.length >= 500) return;
					if (existing) {
						existing.status = "preparing";
						existing.attemptId = attemptId;
						existing.updatedAt = now;
						existing.attempts.push(now);
					} else
						current.behaviorEvents.push({
							attemptId,
							behaviorId: behavior.id,
							eventKey: event.key,
							summary: event.summary,
							date: event.date,
							status: "preparing",
							attempts: [now],
							updatedAt: now,
						});
					return now;
				});
				if (claimedAt === undefined) continue;
				let attempted = false;
				try {
					const creativeHistory =
						(await services.store.read()).tasks.find((t) => t.id === task.id)
							?.behaviorEvents ?? [];
					const message = await services.render(
						behavior,
						event,
						observation.persona,
						creativeHistory
							.filter(
								(e) =>
									e.behaviorId === behavior.id &&
									["sent", "sending", "unknown"].includes(e.status),
							)
							.map((e) => ({
								text: e.lastCaption ?? "",
								concept: e.creativeConcept,
								scene: e.creativeScene,
								imageDigest: e.imageDigest,
							})),
					);
					if (
						!message.text.trim() ||
						message.text.length > 1000 ||
						(behavior.output === "image" && !message.image?.length)
					)
						throw new Error("Invalid conditional output");
					sending.add(attemptId);
					const reserved = await services.store.transaction((state) => {
						const current = state.tasks.find((t) => t.id === task.id);
						const receipt = current?.behaviorEvents?.find(
							(e) => e.behaviorId === behavior.id && e.eventKey === event.key,
						);
						if (
							receipt?.status !== "preparing" ||
							receipt.attemptId !== attemptId
						)
							return false;
						if (
							!eligible(current, task, behavior, services) ||
							services.now() - observation.checkedAt > 60 * 60000
						) {
							receipt.status = "failed";
							return false;
						}
						receipt.status = "sending";
						receipt.lastCaption = message.text;
						receipt.creativeConcept = message.creativeConcept;
						receipt.creativeScene = message.creativeScene;
						receipt.imageDigest = message.image
							? createHash("sha256").update(message.image).digest("hex")
							: undefined;
						return true;
					});
					if (!reserved) continue;
					attempted = true;
					await services.deliver(task.chatId, message);
					const sent = await services.store.transaction((state) => {
						const current = state.tasks.find((t) => t.id === task.id);
						const receipt = current?.behaviorEvents?.find(
							(e) => e.attemptId === attemptId,
						);
						if (!current || receipt?.status !== "sending") return false;
						receipt.status = "sent";
						if (current.kind === "event_watch" && current.status === "active") {
							current.status = "completed";
							current.nextRunAt = undefined;
						}
						receipt.lastCaption = message.text;
						receipt.updatedAt = services.now();
						return true;
					});
					if (sent)
						await services
							.record(task, message.text)
							.catch(() =>
								log.warn("[behaviors] History recording failed after delivery"),
							);
				} catch (error) {
					log.warn(
						`[behaviors] ${behavior.id}: ${attempted ? "delivery" : "generation"} failed: ${errorSummary(error)}`,
					);
					await services.store.transaction((state) => {
						const affectedTask = state.tasks.find((t) => t.id === task.id);
						const receipt = affectedTask?.behaviorEvents?.find(
							(e) => e.behaviorId === behavior.id && e.eventKey === event.key,
						);
						if (
							receipt?.attemptId === attemptId &&
							receipt.status === (attempted ? "sending" : "preparing")
						) {
							receipt.status = attempted ? "unknown" : "failed";
							if (
								attempted &&
								affectedTask?.kind === "event_watch" &&
								affectedTask.status === "active"
							) {
								affectedTask.status = "completed";
								affectedTask.nextRunAt = undefined;
							}
							receipt.updatedAt = services.now();
						}
					});
					await services
						.alert(
							`Conditional behavior ${behavior.id}: ${attempted ? "delivery uncertain; not retried" : "generation failed; report delivery unaffected"}.`,
						)
						.catch(() => {});
				} finally {
					sending.delete(attemptId);
				}
			}
		} catch (error) {
			const reason =
				error instanceof UnverifiableBehaviorEvidence
					? error.message
					: errorSummary(error);
			log.warn(`[behaviors] ${behavior.id}: ${stage} failed: ${reason}`);
			await services
				.alert(
					`Conditional behavior ${behavior.id}: ${stage} failed; no new action confirmed. ${reason}`,
				)
				.catch(() => {});
		}
	}
}

export async function checkAndSendTaskBehaviors(
	api: MessagingPort,
	task: ScheduledTask,
	observation: BehaviorObservation,
	guards = { isOff: isBotOff, isSleeping: isSleepingHour },
): Promise<void> {
	if (!commitmentsEnabled()) return;
	await runTaskBehaviors(task, observation, {
		store: commitments,
		now: Date.now,
		evaluate: evaluateBehavior,
		render: renderBehavior,
		...guards,
		isAllowed: (chatId) =>
			allowedCommitmentChat(chatId) && api.canSend(chatId, "scheduled"),
		deliver: (chatId, message) => deliverScheduledMessage(api, chatId, message),
		alert: (text) => alertOwner("conditional-behaviors", text),
		record: async (task, text) => {
			await withChatLock(task.chatId, async () => {
				const buffer = await loadSensory(task.chatId);
				await addMessageToSensory(buffer, {
					role: "model",
					content: text,
					timestamp: Date.now(),
				});
			});
			await logBotMessage(task.chatId, text);
		},
	});
}
