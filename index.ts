import { existsSync, mkdirSync } from "node:fs";
import { alertOwner, errorSummary, setAlertSink } from "./src/alerts.ts";
import { browserProvider } from "./src/browser-config.ts";
import { log } from "./src/logger.ts";
import {
	findEnvCaseMismatches,
	formatProviderConfigurationFailure,
	formatProviderStartupSummary,
	validateProviderConfiguration,
} from "./src/provider-options.ts";
import { requireImageRuntime } from "./src/runtime-check.ts";
import { loadEnvIntoProcess, parseEnvFile } from "./src/utils.ts";

// --- Load .env manually (compiled binaries may not auto-load it) ---

loadEnvIntoProcess();

// --- Normalize env var aliases ---

if (!process.env.CHAT_PROVIDER && process.env.PROVIDER) {
	process.env.CHAT_PROVIDER = process.env.PROVIDER;
}

// --- Headless profile helpers (safe to run without bot env vars) ---

const showHelp = process.argv.includes("--help") || process.argv.includes("-h");
const initProfile = process.argv.includes("--init-profile");
const initRules = process.argv.includes("--init-rules");
const forceProfile = process.argv.includes("--force");
const showProfile = process.argv.includes("--show-profile");
const showRules = process.argv.includes("--show-rules");
const syncProfile = process.argv.includes("--sync-profile");
const behaviorConfigIndex = process.argv.indexOf("--configure-task-behaviors");

if (showHelp) {
	console.log(`MGS Bot

Usage:
  ./mgsbot                       Start the bot
  ./mgsbot --setup               Run the web setup wizard for .env
  ./mgsbot --init-profile        Create memory/bot_profile.json for manual personality setup
  ./mgsbot --init-profile --force  Overwrite memory/bot_profile.json with a fresh template
  ./mgsbot --show-profile        Print the active bot personality profile
  ./mgsbot --sync-profile        Copy memory/bot_profile.json into memory/bot_config.json
  ./mgsbot --init-rules          Create memory/bot_rules.json for editable behavior rules
  ./mgsbot --init-rules --force  Overwrite memory/bot_rules.json with a fresh template
  ./mgsbot --show-rules          Print custom behavior rules
  ./mgsbot --configure-task-behaviors config.json  Apply task behaviors while the bot is stopped

Headless personality setup:
  1. Run ./mgsbot --init-profile
  2. Edit memory/bot_profile.json
  3. Run ./mgsbot

If memory/bot_profile.json exists and is valid, it is used as the active personality profile.`);
	process.exit(0);
}

if (behaviorConfigIndex !== -1) {
	const file = process.argv[behaviorConfigIndex + 1];
	if (!file) throw new Error("A behavior configuration file is required.");
	const { configureTaskBehaviorsFile } = await import(
		"./src/commitments/behavior-config.ts"
	);
	await configureTaskBehaviorsFile(file);
	console.log(
		"Conditional behaviors saved. Parent schedule, report and expiry preserved.",
	);
	process.exit(0);
}

if (initProfile || showProfile || syncProfile || initRules || showRules) {
	const {
		BOT_PROFILE_PATH,
		formatProfileStatus,
		syncManualProfileToConfig,
		writeProfileTemplate,
	} = await import("./src/config.ts");
	const { BOT_RULES_PATH, formatRulesStatus, writeRulesTemplate } =
		await import("./src/bot-rules.ts");

	if (initProfile) {
		const written = writeProfileTemplate(forceProfile);
		console.log(
			written
				? `Created ${BOT_PROFILE_PATH}. Edit it, then run ./mgsbot.`
				: `${BOT_PROFILE_PATH} already exists. Use --force to overwrite it.`,
		);
	}

	if (syncProfile) {
		const profile = syncManualProfileToConfig();
		console.log(
			profile
				? `Synced ${BOT_PROFILE_PATH} into memory/bot_config.json.`
				: `Could not sync ${BOT_PROFILE_PATH}; check that it exists and has required fields.`,
		);
	}

	if (showProfile) {
		console.log(formatProfileStatus());
	}

	if (initRules) {
		const written = writeRulesTemplate(forceProfile);
		console.log(
			written
				? `Created ${BOT_RULES_PATH}. Edit it, then run ./mgsbot.`
				: `${BOT_RULES_PATH} already exists. Use --force to overwrite it.`,
		);
	}

	if (showRules) {
		console.log(formatRulesStatus());
	}

	process.exit(0);
}

requireImageRuntime();

// --- Setup wizard check (before any bot imports that need env vars) ---

const forceSetup = process.argv.includes("--setup");
const needsSetup =
	forceSetup ||
	!process.env.BOT_TOKEN ||
	(!process.env.GOOGLE_API_KEY && !process.env.OPENAI_API_KEY);

if (needsSetup) {
	if (!forceSetup && !process.stdin.isTTY) {
		console.error(
			"Set BOT_TOKEN and OPENAI_API_KEY or GOOGLE_API_KEY before starting a headless instance.",
		);
		process.exit(1);
	}
	const { runSetupWizard } = await import("./src/wizard.ts");
	await runSetupWizard({ startAfterSave: !forceSetup });
	if (forceSetup) process.exit(0);
	loadEnvIntoProcess();
}

// --- Bot imports (after env vars are confirmed present) ---

const { capabilities } = await import("./src/prompt/modes.ts");
const { isBrowserbaseEnabled } = await import("./src/web-content.ts");
const { Bot } = await import("grammy");
const { cancelActiveOperations } = await import("./src/operation-deadline.ts");
const { registerUpdateProcessing, startBotRunner } = await import(
	"./src/update-processing.ts"
);
const { removeRuntimeHeartbeat, RuntimeHealth, writeRuntimeHeartbeat } =
	await import("./src/runtime-health.ts");
const { flushEmbeddingCache, initEmbeddingCache } = await import(
	"./src/embeddings.ts"
);
const { backgroundTasks } = await import("./src/background-tasks.ts");
const { decayConfidence } = await import("./src/memory/semantic.ts");
const { runMemoryBackup } = await import("./src/memory-backup.ts");
const { checkAndSendFollowUps, initFollowUps } = await import(
	"./src/follow-ups.ts"
);
const { isBotOff, isSleepingHour, registerHandlers } = await import(
	"./src/handlers.ts"
);
const { retrySpooledPromotions } = await import("./src/conversation.ts");
const { runSemanticJanitor } = await import("./src/janitor.ts");
const { initIdentities } = await import("./src/identities.ts");
const { initMemoryDirs, reembedStaleMemory, runExtractionHealthCheck } =
	await import("./src/memory/index.ts");
const { initPersonality } = await import("./src/personality.ts");

// --- Startup env validation ---

const token = process.env.BOT_TOKEN;
if (!token) throw new Error("BOT_TOKEN environment variable is required");

if (!process.env.GOOGLE_API_KEY && !process.env.OPENAI_API_KEY) {
	throw new Error(
		"Set OPENAI_API_KEY or GOOGLE_API_KEY. OpenAI alone is enough for most features.",
	);
}

if (!process.env.ALLOWED_GROUP_ID) {
	log.warn(
		"[startup] ALLOWED_GROUP_ID not set — bot will ignore all group chats",
	);
}
if (!process.env.OWNER_USER_ID) {
	log.warn("[startup] OWNER_USER_ID not set — bot will ignore all DMs");
}

const providerValidation = validateProviderConfiguration();
if (providerValidation.errors.length > 0) {
	log.error(formatProviderConfigurationFailure(providerValidation));
	process.exit(1);
}
for (const warning of providerValidation.warnings) {
	log.warn(`[startup] ${warning}`);
}
for (const warning of findEnvCaseMismatches(Object.keys(parseEnvFile()))) {
	log.warn(`[startup] ${warning}`);
}
for (const line of formatProviderStartupSummary()) {
	log.info(line);
}
log.info(
	`[startup] Web pages: ${isBrowserbaseEnabled() ? "Browserbase Fetch (direct reader fallback)" : "direct reader"}; renderer: ${browserProvider()}`,
);

const bot = new Bot(token, { client: { timeoutSeconds: 45 } });
const health = new RuntimeHealth();
registerUpdateProcessing(bot, health);

// Owner alert delivery: plain-text DM to OWNER_USER_ID (no-op if unset)
const ownerUserId = process.env.OWNER_USER_ID;
if (ownerUserId) {
	setAlertSink(async (text) => {
		try {
			await bot.api.sendMessage(ownerUserId, text);
		} catch (err) {
			log.error("[alerts] Failed to send owner alert:", err);
		}
	});
}

// Initialize directories
if (!existsSync("./audios")) mkdirSync("./audios", { recursive: true });
await initMemoryDirs();
// A failed backup must stop startup before migrations can change existing data.
await runMemoryBackup();
const { loadConfig } = await import("./src/config.ts");
loadConfig();
if (capabilities.durableMemory) {
	await initEmbeddingCache();
	await reembedStaleMemory().catch((err) => {
		log.error("[reembed] Startup embedding migration failed:", err);
	});
	await initIdentities();
	await initFollowUps();
	await initPersonality();
}

// Register all message handlers
registerHandlers(bot);

bot.catch((err) => {
	if (health.isStopping()) return;
	log.error("[bot.catch] Error in middleware:", err.error);
	alertOwner("bot-middleware", `Middleware error: ${errorSummary(err.error)}`);
});

const SHUTDOWN_TIMEOUT_MS = 10_000;
let shuttingDown = false;
const runner = startBotRunner(bot, health);
runner.task()?.catch((error) => {
	log.error("[polling] Bot stopped unexpectedly:", error);
	return shutdown("polling failure", 1);
});

backgroundTasks.every(
	"heartbeat",
	30_000,
	async () => {
		await writeRuntimeHeartbeat(health.snapshot(runner.size()));
	},
	true,
);
if (capabilities.durableMemory)
	backgroundTasks.every("embedding-cache", 60_000, flushEmbeddingCache);
backgroundTasks.every("backup", 3_600_000, () => runMemoryBackup());
if (capabilities.durableMemory) {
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
if (capabilities.proactive && process.env.ENABLE_FOLLOW_UPS === "true") {
	backgroundTasks.every("follow-ups", 60_000, () =>
		checkAndSendFollowUps(bot.api, isBotOff, isSleepingHour),
	);
}
if (capabilities.proactive && process.env.ENABLE_CHECK_INS === "true") {
	const { initCheckIns, checkAndSendCheckIns } = await import(
		"./src/check-ins.ts"
	);
	await initCheckIns();
	backgroundTasks.every("check-ins", 60_000, () =>
		checkAndSendCheckIns(bot.api, isBotOff, isSleepingHour),
	);
}

if (capabilities.agenda && process.env.ENABLE_COMMITMENTS !== "false") {
	const { checkAndSendScheduledTasks, checkAndSendRenewals } = await import(
		"./src/commitments/runner.ts"
	);
	const paused = () => health.isStopping() || isBotOff();
	backgroundTasks.every(
		"renewals",
		30_000,
		() => checkAndSendRenewals(bot.api, paused, isSleepingHour),
		true,
	);
	backgroundTasks.every(
		"scheduled-tasks",
		30_000,
		() => checkAndSendScheduledTasks(bot.api, paused, isSleepingHour),
		true,
	);
}

const { groupNews } = await import("./src/group-news.ts");
if (capabilities.proactive)
	backgroundTasks.every("group-news", 60_000, () =>
		groupNews.tick(bot.api, isBotOff, isSleepingHour),
	);

// --- Graceful shutdown ---

async function shutdown(signal: string, exitCode = 0): Promise<void> {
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
		if (capabilities.durableMemory) await flushEmbeddingCache();
		await removeRuntimeHeartbeat();
		log.info("[shutdown] Background work drained. Goodbye.");
		clearTimeout(watchdog);
		process.exit(exitCode);
	} catch (err) {
		log.error("[shutdown] Error during shutdown:", err);
		process.exit(1);
	}
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

if (process.env.NODE_ENV === "development") {
	log.debug("[startup] Bot started (NODE_ENV=development)");
}
