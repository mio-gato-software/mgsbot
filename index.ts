import { hasAnyAiKey } from "./src/ai/platform.ts";
import { browserProvider } from "./src/browser-config.ts";
import { log } from "./src/logger.ts";
import {
	findEnvCaseMismatches,
	formatProviderConfigurationFailure,
	formatProviderStartupSummary,
	validateProviderConfiguration,
} from "./src/provider-options.ts";
import { requireImageRuntime } from "./src/runtime-check.ts";
import { openSettings } from "./src/settings/store.ts";
import { loadEnvIntoProcess, parseEnvFile } from "./src/utils.ts";

// --- Load .env manually (compiled binaries may not auto-load it) ---

const launchEnv = { ...process.env };
loadEnvIntoProcess();

const channelIndex = process.argv.indexOf("--channel");
const channel =
	channelIndex === -1
		? process.env.MESSAGING_CHANNEL || "telegram"
		: process.argv[channelIndex + 1];
if (channel !== "telegram" && channel !== "console" && channel !== "whatsapp")
	throw new Error("Choose --channel telegram, console or whatsapp");
process.env.MESSAGING_CHANNEL = channel;
if (process.argv.includes("--healthcheck")) {
	const { isRuntimeHealthy, HEARTBEAT_FILE } = await import(
		"./src/runtime-health.ts"
	);
	try {
		process.exit(
			isRuntimeHealthy(await Bun.file(HEARTBEAT_FILE).json()) ? 0 : 1,
		);
	} catch {
		process.exit(1);
	}
}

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
  ./mgsbot --channel console     Start a local text client with isolated memory
  ./mgsbot --channel whatsapp    Start the private text webhook on loopback
  ./mgsbot --healthcheck         Exit successfully only for a healthy runtime heartbeat
  ./mgsbot --show-providers      Check AI settings offline and show selected providers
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
		BOT_CONFIG_PATH,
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
				? `Synced ${BOT_PROFILE_PATH} into ${BOT_CONFIG_PATH}.`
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

let settings =
	channel === "telegram" ? openSettings({ ...process.env }) : undefined;
settings?.apply();
if (process.argv.includes("--show-providers")) {
	const { errors, warnings } = validateProviderConfiguration();
	for (const warning of findEnvCaseMismatches(Object.keys(parseEnvFile())))
		console.warn(warning);
	if (errors.length) {
		for (const error of errors) console.error(error);
		process.exit(1);
	}
	for (const line of formatProviderStartupSummary()) console.log(line);
	for (const warning of warnings) console.warn(warning);
	process.exit(0);
}

requireImageRuntime();

// --- Setup wizard check (before any bot imports that need env vars) ---

const forceSetup = process.argv.includes("--setup");
const settingsOnly = Boolean(
	!forceSetup &&
		settings &&
		Number(process.env.OWNER_USER_ID) > 0 &&
		!hasAnyAiKey(),
);
const needsSetup =
	forceSetup ||
	(channel === "telegram" &&
		(!process.env.BOT_TOKEN || (!settingsOnly && !hasAnyAiKey())));

if (needsSetup) {
	if (!forceSetup && !process.stdin.isTTY) {
		console.error(
			"Set BOT_TOKEN and a chat provider key before starting a headless instance.",
		);
		process.exit(1);
	}
	const { runSetupWizard } = await import("./src/wizard.ts");
	await runSetupWizard({ startAfterSave: !forceSetup });
	if (forceSetup) process.exit(0);
	loadEnvIntoProcess();
	settings =
		channel === "telegram" ? openSettings({ ...process.env }) : undefined;
	settings?.apply();
}

const { isBrowserbaseEnabled } = await import("./src/web-content.ts");
if (!settingsOnly && !hasAnyAiKey()) {
	throw new Error(
		"Set a chat provider key such as DEEPSEEK_API_KEY, OPENAI_API_KEY or GOOGLE_API_KEY.",
	);
}

if (!settingsOnly) {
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
}
const runtime =
	channel === "telegram"
		? (await import("./src/adapters/telegram/index.ts")).telegramRuntime(
				settings,
				settingsOnly,
			)
		: channel === "whatsapp"
			? (await import("./src/adapters/whatsapp/index.ts")).whatsappRuntime()
			: (await import("./src/adapters/console/index.ts")).consoleRuntime();
const { startApplication } = await import("./src/bootstrap.ts");
// Re-exec after the queue and background work have drained. Reload the original
// environment, never the old overlay, so a removed credential stays removed.
const execve = process.execve;
const restart =
	settings && process.platform !== "win32" && execve
		? () =>
				execve(
					process.execPath,
					[
						process.execPath,
						...process.execArgv,
						...process.argv.slice(Bun.main.startsWith("/$bunfs/") ? 2 : 1),
					],
					launchEnv,
				)
		: undefined;
await startApplication(runtime, { settingsOnly, restart });
