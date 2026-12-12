import { access } from "../core/access.ts";

import {
	displayTime,
	nextOccurrence,
	renewalDeadline,
	renewalReminderAt,
} from "./calendar.ts";
import { allowedCommitmentChat } from "./requests.ts";
import type { ScheduledTask } from "./schema.ts";
import { type CommitmentStore, sharedTaskManagement } from "./store.ts";

export function renewalChoices(task: ScheduledTask) {
	const data = (choice: string) =>
		`rn:${task.id}:${task.expiresAt.toString(36)}:${choice}`;
	return [
		[
			{ label: "7 días", value: data("7") },
			{ label: "14 días", value: data("14") },
			{ label: "Un mes", value: data("month") },
		],
		[{ label: "Dejar vencer", value: data("no") }],
	];
}

export interface RenewalServices {
	store: CommitmentStore;
	now: () => number;
	isOff: () => boolean;
	isSleeping: () => boolean;
	isAllowed: (chatId: number) => boolean;
	deliver: (task: ScheduledTask, text: string) => Promise<unknown>;
	record: (task: ScheduledTask, text: string) => Promise<void>;
	alert: (text: string) => Promise<void>;
}

/** Save send intent under the mutation lock; ambiguous sends are never replayed. */
export async function runRenewalNotices(
	services: RenewalServices,
): Promise<void> {
	const tasks = (await services.store.read()).tasks;
	for (const candidate of tasks) {
		if (
			candidate.status !== "active" ||
			!candidate.renewalReminderDays ||
			candidate.renewalNotice?.forExpiresAt === candidate.expiresAt
		)
			continue;
		const attemptId = crypto.randomUUID();
		const notice = await services.store.transaction((state) => {
			const task = state.tasks.find((t) => t.id === candidate.id);
			const now = services.now();
			if (
				task?.status !== "active" ||
				task.schedule.frequency === "once" ||
				!task.renewalReminderDays ||
				task.expiresAt <= now ||
				task.renewalNotice?.forExpiresAt === task.expiresAt ||
				services.isOff() ||
				services.isSleeping() ||
				!services.isAllowed(task.chatId)
			)
				return;
			const due = renewalReminderAt(
				task.expiresAt,
				task.renewalReminderDays,
				task.schedule.time,
				task.timezone,
			);
			if (now < due || due <= (task.renewalTermStartedAt ?? task.createdAt))
				return;
			const text = `La tarea «${task.instruction.slice(0, 180)}» vence el ${displayTime(task.expiresAt, task.timezone)}. ¿Quieren renovarla? Pueden pedirme renovar esta tarea por otro número de días, hasta un mes calendario desde la confirmación. Sin confirmación, vencerá en la fecha indicada.`;
			task.renewalNotice = {
				attemptId,
				forExpiresAt: task.expiresAt,
				at: now,
				status: "sending",
			};
			return { task: structuredClone(task), text };
		});
		if (!notice) continue;
		let failed = false;
		try {
			await services.deliver(notice.task, notice.text);
		} catch {
			failed = true;
		}
		await services.store.transaction((state) => {
			const current = state.tasks.find(
				(t) => t.id === candidate.id,
			)?.renewalNotice;
			if (current?.status === "sending" && current.attemptId === attemptId)
				current.status = failed ? "unknown" : "sent";
		});
		if (failed)
			await services
				.alert(
					`Renewal notice for task ${candidate.id}: delivery uncertain; not retried.`,
				)
				.catch(() => {});
		if (!failed)
			await services.record(notice.task, notice.text).catch(() => {});
	}
}

export async function answerRenewal(
	store: CommitmentStore,
	chatId: number,
	userId: number,
	data: string,
	now = Date.now(),
): Promise<string> {
	const match = /^rn:([^:]+):([a-z0-9]+):(7|14|month|no)$/.exec(data);
	if (!match) throw new Error("Opción inválida.");
	const [, id, term, choice] = match;
	return store.transaction((state) => {
		const task = state.tasks.find((t) => t.id === id && t.chatId === chatId);
		if (
			!task ||
			!allowedCommitmentChat(chatId) ||
			(task.creatorId !== userId &&
				userId !== access().ownerId &&
				!sharedTaskManagement(chatId))
		)
			throw new Error("No tienes permiso para gestionar esta tarea.");
		const notice = task.renewalNotice;
		if (
			task.status !== "active" ||
			task.expiresAt <= now ||
			task.expiresAt.toString(36) !== term ||
			!task.renewalReminderDays ||
			!notice ||
			notice.forExpiresAt !== task.expiresAt ||
			!["sent", "sending", "unknown"].includes(notice.status)
		)
			throw new Error(
				"Este aviso ya no está pendiente. Si deseas renovar, pide una nueva renovación.",
			);
		if (choice === "no") {
			notice.status = "declined";
			task.updatedAt = now;
			return `De acuerdo. La tarea vencerá el ${displayTime(task.expiresAt, task.timezone)}; no la renovaré automáticamente.`;
		}
		const expiresAt = renewalDeadline(
			now,
			task.timezone,
			choice === "month" ? undefined : Number(choice),
		);
		const schedule = { ...task.schedule, endDate: undefined };
		const nextRunAt = nextOccurrence(schedule, now, expiresAt, task.timezone);
		if (!nextRunAt)
			throw new Error(
				"No hay ejecuciones dentro de ese plazo; elige más días.",
			);
		task.schedule = schedule;
		task.expiresAt = expiresAt;
		task.renewalTermStartedAt = now;
		task.nextRunAt = nextRunAt;
		task.renewalNotice = undefined;
		task.updatedAt = now;
		return `Renovada hasta el ${displayTime(expiresAt, task.timezone)}. Mantengo el horario y volveré a preguntar ${task.renewalReminderDays} días antes de vencer.`;
	});
}
