import { existsSync, mkdirSync } from "node:fs";
import { alertOwner, setAlertSink } from "./alerts.ts";
import type { ChannelRuntime } from "./contracts/channel.ts";
import { sendText } from "./contracts/messaging.ts";
import { access } from "./core/access.ts";
import { log, summarizeError } from "./logger.ts";
import { initializePlugins } from "./plugins/loader.ts";
import { formatAutomaticProviderAlert } from "./provider-options.ts";
import { isDev } from "./utils.ts";

// --- Bot imports (after env vars are confirmed present) ---

const { capabilities } = await import("./prompt/modes.ts");

const { cancelActiveOperations } = await import("./operation-deadline.ts");
const { removeRuntimeHeartbeat, RuntimeHealth, writeRuntimeHeartbeat } =
	await import("./runtime-health.ts");
const { flushEmbeddingCache, initEmbeddingCache } = await import(
	"./embeddings.ts"
);
const { backgroundTasks } = await import("./background-tasks.ts");
const { decayConfidence } = await import("./memory/semantic.ts");
const { runMemoryBackup } = await import("./memory-backup.ts");
const { checkAndSendFollowUps, initFollowUps } = await import(
	"./follow-ups.ts"
);
const { isBotOff, isSleepingHour } = await import("./bot-state.ts");
const { retrySpooledPromotions } = await import("./memory/promotion.ts");
const { runSemanticJanitor } = await import("./janitor.ts");
const { initIdentities } = await import("./identities.ts");
const { initMemoryDirs, reembedStaleMemory, runExtractionHealthCheck } =
	await import("./memory/index.ts");
const { initPersonality } = await import("./personality.ts");

export async function startApplication(
	channel: ChannelRuntime,
	{
		settingsOnly = false,
		restart,
	}: { settingsOnly?: boolean; restart?: () => never } = {},
) {
	const health = new RuntimeHealth();
	if (!settingsOnly) initializePlugins();
	const durable = capabilities.durableMemory && !settingsOnly;
	const { delivery } = channel;
	setAlertSink(async (text) => {
		const policy = access();
		const chatId = policy.directChatId;
		if (chatId && !policy.isGroup(chatId) && delivery.canSend(chatId, "alert"))
			await sendText(delivery, chatId, text, "alert");
	});
	// Initialize directories
	if (!existsSync("./audios")) mkdirSync("./audios", { recursive: true });
	await initMemoryDirs();
	// A failed backup must stop startup before migrations can change existing data.
	await runMemoryBackup();
	const { loadConfig } = await import("./config.ts");
	loadConfig();
	if (durable) {
		await initEmbeddingCache();
		await reembedStaleMemory().catch((err) => {
			log.error("[reembed] Startup embedding migration failed:", err);
		});
		await initIdentities();
		await initFollowUps();
		await initPersonality();
	}

	const SHUTDOWN_TIMEOUT_MS = 10000;
	let shuttingDown = false;
	const runner = await channel.start(
		health,
		() => {
			if (health.isStopping()) return;
			void backgroundTasks.run("provider-startup", async () => {
				const notice = settingsOnly
					? "Falta una clave de IA. Abre /config en este chat para agregarla."
					: formatAutomaticProviderAlert();
				if (notice) await alertOwner("provider-startup", notice);
			});
		},
		restart ? () => void shutdown("settings saved", 0, restart) : undefined,
	);
	runner.task()?.then(
		() => shutdown("channel closed"),
		(error) => {
			log.error("[channel] Input failed:", error);
			return shutdown("channel failure", 1);
		},
	);
	backgroundTasks.every(
		"heartbeat",
		30_000,
		async () => {
			await writeRuntimeHeartbeat(health.snapshot(runner.size()));
		},
		true,
	);
	if (durable)
		backgroundTasks.every("embedding-cache", 60_000, flushEmbeddingCache);
	backgroundTasks.every("backup", 3_600_000, async () => {
		try {
			await runMemoryBackup();
		} catch (error) {
			await alertOwner(
				"memory-backup",
				`Memory backup failed (${summarizeError(error)}); the last verified snapshot may be stale. Check the service log.`,
			);
			throw error;
		}
	});
	if (durable) {
		backgroundTasks.every(
			"promotion-retry",
			3_600_000,
			retrySpooledPromotions,
			true,
		);
		backgroundTasks.every("confidence-decay", 3_600_000, decayConfidence, true);
		backgroundTasks.every(
			"extraction-health",
			3_600_000,
			() => runExtractionHealthCheck(alertOwner),
			true,
		);
		if (process.env.ENABLE_MEMORY_JANITOR !== "false") {
			backgroundTasks.every("semantic-janitor", 3_600_000, runSemanticJanitor);
		}
	}
	if (
		!settingsOnly &&
		capabilities.proactive &&
		delivery.capabilities.proactive &&
		process.env.ENABLE_FOLLOW_UPS === "true"
	)
		backgroundTasks.every("follow-ups", 60_000, () =>
			checkAndSendFollowUps(delivery, isBotOff, isSleepingHour),
		);
	if (
		!settingsOnly &&
		capabilities.proactive &&
		delivery.capabilities.proactive &&
		process.env.ENABLE_CHECK_INS === "true"
	) {
		const { initCheckIns, checkAndSendCheckIns } = await import(
			"./check-ins.ts"
		);
		await initCheckIns();
		backgroundTasks.every("check-ins", 60_000, () =>
			checkAndSendCheckIns(delivery, isBotOff, isSleepingHour),
		);
	}

	if (
		!settingsOnly &&
		capabilities.agenda &&
		delivery.capabilities.scheduled &&
		process.env.ENABLE_COMMITMENTS !== "false"
	) {
		const { checkAndSendScheduledTasks, checkAndSendRenewals } = await import(
			"./commitments/runner.ts"
		);
		const paused = () => health.isStopping() || isBotOff();
		backgroundTasks.every(
			"renewals",
			30_000,
			() => checkAndSendRenewals(delivery, paused, isSleepingHour),
			true,
		);
		backgroundTasks.every(
			"scheduled-tasks",
			30_000,
			() => checkAndSendScheduledTasks(delivery, paused, isSleepingHour),
			true,
		);
	}

	const { groupNews } = await import("./group-news.ts");
	if (
		!settingsOnly &&
		capabilities.proactive &&
		delivery.capabilities.proactive
	)
		backgroundTasks.every("group-news", 60_000, () =>
			groupNews.tick(delivery, isBotOff, isSleepingHour),
		);

	// --- Graceful shutdown ---

	async function shutdown(
		signal: string,
		exitCode = 0,
		relaunch?: () => never,
	): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		log.info(`[shutdown] Received ${signal}, shutting down gracefully...`);

		// Watchdog: if any step below hangs, force-exit instead of waiting for
		// the supervisor's SIGKILL.
		const watchdog = setTimeout(() => {
			log.error("[shutdown] Timed out, forcing exit");
			process.exit(1);
		}, SHUTDOWN_TIMEOUT_MS);

		backgroundTasks.stopTimers();
		health.stopAccepting();
		cancelActiveOperations(true);

		try {
			await runner.stop();
			await backgroundTasks.close();
			if (durable) await flushEmbeddingCache();
			await removeRuntimeHeartbeat();
			log.info("[shutdown] Background work drained. Goodbye.");
			clearTimeout(watchdog);
			relaunch?.();
			process.exit(exitCode);
		} catch (err) {
			log.error("[shutdown] Error during shutdown:", err);
			process.exit(1);
		}
	}

	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));

	if (isDev()) {
		log.debug("[startup] Bot started (NODE_ENV=development)");
	}
}
