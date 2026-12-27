import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLegacyClassifierProvider } from "../src/ai/platform.ts";
import { knownEnvVarNames } from "../src/provider-options.ts";
import { requireImageRuntime } from "../src/runtime-check.ts";

requireImageRuntime();

// Always replace inherited configuration: bun test must never mutate live memory.
for (const name of knownEnvVarNames()) {
	if (name !== "NODE_ENV") delete process.env[name];
}
const root = mkdtempSync(join(tmpdir(), "mgsbot-tests-"));
process.env.MEMORY_DIR = root;
process.env.MESSAGING_CHANNEL = "telegram";
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

process.env.ENABLE_FOLLOW_UPS = "false";
process.env.ENABLE_CHECK_INS = "false";
process.env.SIMPLE_ASSISTANT_MODE = "false";
process.env.FULL_ACCESS_MODE = "false";
process.env.SHOW_TRANSCRIPTION = "false";
process.env.ENABLE_CHAT_LOG = "false";
process.env.ENABLE_GROUP_VOICE_CONTEXT = "true";
process.env.ENABLE_GROUP_PERSONALITY = "false";
process.env.GROUP_PASSIVE_VOICE_MAX_SECONDS = "120";
process.env.GROUP_PASSIVE_VOICE_TRANSCRIPT_MAX_CHARS = "1200";
// Optional internet features must never spend inherited API credentials in tests.
process.env.ENABLE_WEB_SEARCH = "false";
process.env.ENABLE_WEB_READING = "false";
process.env.ENABLE_WEATHER_LOOKUP = "false";
process.env.ENABLE_COMMITMENTS = "false";
process.env.ENABLE_CHARACTER_PREFERENCES = "false";
// Typed classifier tests select their provider explicitly and mock its transport.
process.env.CLASSIFIER_PROVIDER = resolveLegacyClassifierProvider();
delete process.env.TYPESAFE_API_KEY;
delete process.env.PLUGINS_DIR;
