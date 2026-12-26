import { run, sequentialize } from "@grammyjs/runner";
import { type Bot, Context, HttpError } from "grammy";
import type { Update } from "grammy/types";
import { isBotOff, isSleepingHour } from "../../bot-state.ts";
import { ChatUpdateQueue } from "../../chat-update-queue.ts";
import { loadConfig } from "../../config.ts";
import { log } from "../../logger.ts";
import {
	currentOperationSignal,
	isTimeoutError,
	UPDATE_TIMEOUT_MS,
	withDeadline,
} from "../../operation-deadline.ts";
import {
	type RuntimeHealth,
	UPDATE_CONCURRENCY,
} from "../../runtime-health.ts";
import {
	combineTelegramUpdates,
	type telegramBurstKey,
	telegramTurns,
} from "./bursts.ts";
import { UpdateInbox } from "./inbox.ts";
import { telegramNetworkError } from "./network-error.ts";
import { detectMentionType } from "./routing.ts";
import { sendTimeoutNotice } from "./telegram-delivery.ts";

function canSendTimeoutNotice(ctx: Context): boolean {
	if (!ctx.message || isBotOff()) return false;
	if (ctx.chat?.type === "private")
		return ctx.from?.id === Number(process.env.OWNER_USER_ID);
	return (
		(ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") &&
		ctx.chat.id === Number(process.env.ALLOWED_GROUP_ID) &&
		!isSleepingHour() &&
		detectMentionType(ctx, ctx.me.id) !== "none"
	);
}

export function registerUpdateProcessing(
	bot: Bot<Context>,
	health: RuntimeHealth,
	timeoutMs = UPDATE_TIMEOUT_MS,
): void {
	bot.api.config.use(async (previous, method, payload, signal) => {
		const operation = currentOperationSignal();
		operation?.throwIfAborted();
		const controller = new AbortController();
		const cancel = () => controller.abort(operation?.reason);
		// grammY's Node types include a legacy AbortSignal; adapt it without passing
		// that shim to AbortSignal.any, which requires native signals.
		if (operation?.aborted || signal?.aborted) cancel();
		operation?.addEventListener("abort", cancel, { once: true });
		signal?.addEventListener("abort", cancel, { once: true });
		let response: Awaited<ReturnType<typeof previous>>;
		try {
			response = await previous(
				method,
				payload,
				operation ? (controller.signal as unknown as typeof signal) : signal,
			);
		} catch (error) {
			throw error instanceof HttpError
				? telegramNetworkError(error.message, error.error)
				: error;
		} finally {
			operation?.removeEventListener("abort", cancel);
			signal?.removeEventListener("abort", cancel);
		}
		if (method === "getUpdates" && response.ok) health.polled();
		return response;
	});
	bot.use(async (_ctx, next) =>
		health.track(async () => {
			await next();
		}),
	);
	bot.use(sequentialize((ctx) => (ctx.chat ? String(ctx.chat.id) : undefined)));
	bot.use(async (ctx, next) => {
		if (health.isStopping()) return;
		const id = ctx.update.update_id;
		health.started(id);
		try {
			await withDeadline("update", timeoutMs, async () => {
				await next();
			});
		} catch (error) {
			if (health.isStopping()) return;
			if (!isTimeoutError(error)) throw error;
			log.warn("[turn] Provider or update deadline exceeded");
			if (canSendTimeoutNotice(ctx))
				await sendTimeoutNotice(ctx, loadConfig().language);
		} finally {
			health.completed(id);
		}
	});
}

export function startBotRunner(
	bot: Bot<Context>,
	health: RuntimeHealth,
	burstKey?: typeof telegramBurstKey,
	onReady?: () => void,
	privateUpdate?: (ctx: Context) => boolean,
) {
	const intake = new Set<Promise<void>>();
	const queue = new ChatUpdateQueue<Update>(
		UPDATE_CONCURRENCY,
		100,
		async (error) =>
			bot.errorHandler(error as Parameters<typeof bot.errorHandler>[0]),
	);
	let inbox: UpdateInbox | undefined;
	// Freeze this boundary across poll pages. Time spent queued for a busy
	// handler must never turn a live message into a recovered one.
	let pendingBefore = 0;
	let retrying = false;
	const allowed = (update: Update) => {
		const ctx = new Context(update, bot.api, bot.botInfo);
		if (privateUpdate?.(ctx)) return false;
		return ctx.chat?.type === "private"
			? ctx.from?.id === Number(process.env.OWNER_USER_ID)
			: (ctx.chat?.type === "group" || ctx.chat?.type === "supergroup") &&
					ctx.chat.id === Number(process.env.ALLOWED_GROUP_ID);
	};
	async function handleUpdate(update: Update) {
		const ctx = new Context(update, bot.api, bot.botInfo);
		const chat = ctx.chat;
		const persisted = allowed(update);
		const burst = persisted ? burstKey?.(ctx, pendingBefore) : undefined;
		const accepted = queue.enqueue(
			chat ? String(chat.id) : `update:${update.update_id}`,
			async (updates) => {
				if (health.isStopping()) return;
				if (!persisted) return bot.handleUpdate(update);
				const store = inbox;
				if (!store) return;
				const turns =
					updates.length > 1 ? await telegramTurns(updates, store) : [updates];
				let failure: unknown;
				for (const turn of turns) {
					if (health.isStopping()) return;
					const batch = store.startBatch(turn);
					if (!batch.length) continue;
					try {
						await bot.handleUpdate(
							combineTelegramUpdates(batch, burst?.backlog),
						);
						store.finishBatch(
							batch,
							health.isStopping() ? "uncertain" : "done",
						);
					} catch (error) {
						store.finishBatch(batch, "uncertain");
						// A separate follow-up still owns its delivery and receipt.
						failure = error;
					}
				}
				if (failure) throw failure;
			},
			{ message: update, burst },
		);
		intake.add(accepted);
		try {
			await accepted;
		} finally {
			intake.delete(accepted);
		}
	}
	const runner = run(
		{
			init: async () => {
				await bot.init();
				pendingBefore = Math.floor(Date.now() / 1000);
				inbox = new UpdateInbox(bot.botInfo.id);
				const { pending, interrupted } = inbox.recover(allowed);
				if (interrupted)
					log.warn(
						`[updates] ${interrupted} interrupted turns with uncertain effects, replay suppressed`,
					);
				for (const update of pending) await handleUpdate(update);
				onReady?.();
			},
			api: {
				getUpdates: async (...args: Parameters<typeof bot.api.getUpdates>) => {
					if (retrying) pendingBefore = Math.floor(Date.now() / 1000);
					retrying = true;
					const updates = await bot.api
						.getUpdates(...args)
						.catch((error: unknown) => {
							if (!args[1]?.aborted)
								log.warn("[polling] Could not fetch updates:", error);
							throw error;
						});
					retrying = false;
					if (!inbox) throw new Error("Telegram inbox unavailable");
					inbox.admit(updates, allowed);
					return updates;
				},
			},
			errorHandler: (error: unknown) => log.error("[polling]", error),
			handleUpdate,
		},
		{
			sink: { concurrency: UPDATE_CONCURRENCY },
			// The library prints raw errors itself. Failed polls are logged above.
			runner: { maxRetryTime: 120_000, silent: true },
		},
	);
	// runner 2.0.3 stops fetching before every middleware promise has settled.
	return {
		...runner,
		stop: async () => {
			await runner.stop();
			while (queue.size() || intake.size) {
				await queue.drain();
				await Promise.allSettled([...intake]);
			}
			await health.drain();
			inbox?.close();
			inbox = undefined;
		},
	};
}
