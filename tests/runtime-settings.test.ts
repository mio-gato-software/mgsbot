import { expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function inTemporaryDirectory(fn: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "mgsbot-runtime-settings-"));
	try {
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runProbe(dir: string, code: string, env: Record<string, string> = {}) {
	return Bun.spawnSync([process.execPath, "--no-env-file", "-e", code], {
		env: { PATH: process.env.PATH, MEMORY_DIR: dir, ...env },
		timeout: 5_000,
	});
}

test("damaged configuration cannot trigger setup or overwrite the original", () => {
	inTemporaryDirectory((dir) => {
		const file = join(dir, "bot_config.json");
		const invalid = '{ "botName":';
		writeFileSync(file, invalid);
		writeFileSync(
			join(dir, "permanent.md"),
			"# Demo's Personality\n\nYou are Demo, born in 1994, and your gender is female.",
		);
		const load = runProbe(
			dir,
			'import { loadConfig } from "./src/config.ts"; loadConfig();',
		);
		expect(load.exitCode).toBe(1);
		expect(load.stderr.toString()).toContain("bot_config.json is invalid");

		const save = runProbe(
			dir,
			'import { saveConfig } from "./src/config.ts"; saveConfig({ isConfigured: false, botName: "Demo" });',
		);
		expect(save.exitCode).toBe(1);
		expect(readFileSync(file, "utf-8")).toBe(invalid);
	});
});

test("saving base settings keeps the valid manual profile effective", () => {
	inTemporaryDirectory((dir) => {
		writeFileSync(
			join(dir, "bot_profile.json"),
			JSON.stringify({
				botName: "Demo",
				birthYear: 1994,
				gender: "female",
				personality: "Curious",
				language: "es",
			}),
		);
		const result = runProbe(
			dir,
			`
			import { loadConfig, saveBotLanguage } from "./src/config.ts";
			if (loadConfig().botName !== "Demo") process.exit(1);
			saveBotLanguage("en");
			console.log(JSON.stringify(loadConfig()));
		`,
		);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toMatchObject({
			botName: "Demo",
			language: "es",
		});
		expect(
			JSON.parse(readFileSync(join(dir, "bot_config.json"), "utf-8")),
		).toMatchObject({ isConfigured: false, language: "en" });
	});
});

test("failed synchronous atomic rename removes the temporary file", () => {
	inTemporaryDirectory((dir) => {
		mkdirSync(join(dir, "destination"));
		const result = runProbe(
			dir,
			`
			import { memoryPath } from "./src/runtime-paths.ts";
			import { atomicWriteFileSync } from "./src/utils.ts";
			atomicWriteFileSync(memoryPath("destination"), "test");
		`,
		);
		expect(result.exitCode).toBe(1);
		expect(readdirSync(dir)).toEqual(["destination"]);
	});
});

test("pause and resume are durable across fresh processes", () => {
	inTemporaryDirectory((dir) => {
		const read =
			'import { isBotOff } from "./src/bot-state.ts"; console.log(isBotOff());';
		const write = 'import { setBotOff } from "./src/bot-state.ts";';
		expect(runProbe(dir, read).stdout.toString().trim()).toBe("false");
		expect(runProbe(dir, `${write}setBotOff(true);`).exitCode).toBe(0);
		expect(runProbe(dir, read).stdout.toString().trim()).toBe("true");
		expect(runProbe(dir, `${write}setBotOff(false);`).exitCode).toBe(0);
		expect(runProbe(dir, read).stdout.toString().trim()).toBe("false");
	});
});

test("chat logs retain order and chat IDs in the chosen directory", () => {
	inTemporaryDirectory((dir) => {
		const logDir = join(dir, "transcripts");
		const old = join(logDir, "2027-01-03.txt");
		mkdirSync(logDir);
		writeFileSync(old, "Existing entry\n");
		if (process.platform !== "win32") chmodSync(old, 0o644);
		const result = runProbe(
			dir,
			`
			globalThis.Date = new Proxy(Date, {
				construct(target, args) {
					return Reflect.construct(target, args.length ? args : ["2027-01-05T02:00:00Z"]);
				},
			});
			const { logUserMessage, logBotMessage } = await import("./src/chat-logger.ts");
			await Promise.all([
				logUserMessage(101, "Demo user", "First message"),
				logUserMessage(-202, "Example user", "Second message"),
				logBotMessage(101, "Third message"),
			]);
		`,
			{
				CHAT_LOG_DIR: logDir,
				ENABLE_CHAT_LOG: "true",
				BOT_TIMEZONE: "America/Santo_Domingo",
			},
		);
		expect(result.exitCode).toBe(0);
		const today = join(logDir, "2027-01-04.txt");
		const lines = readFileSync(today, "utf-8").trimEnd().split("\n");
		expect(lines).toEqual([
			"[chat 101] [Demo user - 2027-01-04 22:00:00] First message",
			"[chat -202] [Example user - 2027-01-04 22:00:00] Second message",
			"[chat 101] [MGS Bot - 2027-01-04 22:00:00] Third message",
		]);
		if (process.platform !== "win32") {
			expect(statSync(old).mode & 0o777).toBe(0o600);
			expect(statSync(today).mode & 0o777).toBe(0o600);
		}
	});
});

test("holiday default uses the bot year and recognizes verified 2027 dates", () => {
	inTemporaryDirectory((dir) => {
		const result = runProbe(
			dir,
			`
			globalThis.Date = new Proxy(Date, {
				construct(target, args) {
					return Reflect.construct(target, args.length ? args : ["2027-01-01T02:00:00Z"]);
				},
			});
			const { isHoliday } = await import("./src/holidays.ts");
			console.log(JSON.stringify([isHoliday(0, 5), isHoliday(0, 4, 2027), isHoliday(0, 6, 2027)]));
		`,
			{ BOT_TIMEZONE: "America/Santo_Domingo" },
		);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual([true, true, false]);
	});
});

test("memory command bounds ambiguous matches and reports sanitized storage errors", () => {
	inTemporaryDirectory((dir) => {
		const semantic = join(dir, "semantic.json");
		const ids = Array.from(
			{ length: 150 },
			(_, i) => `demofact-fixture-${String(i).padStart(4, "0")}-aaaaaaaaaaaaaa`,
		);
		writeFileSync(
			semantic,
			JSON.stringify(
				ids.map((id) => ({
					id,
					content: "Example fact",
					category: "group",
					embedding: [],
					importance: 2,
					confidence: 0.8,
					createdAt: 1000,
					lastConfirmed: 2000,
				})),
			),
		);
		const script = `
			import { registerCommands } from "./src/adapters/telegram/commands.ts";
			let handle;
			registerCommands({command(name, fn) { if (name === "memories") handle = fn; }});
			await handle({chat: {type: "private"}, match: "forget demofact", reply: async (text) => console.log(text)});
		`;
		const ambiguous = runProbe(dir, script);
		expect(ambiguous.exitCode).toBe(0);
		const reply = ambiguous.stdout.toString();
		expect(reply.length).toBeLessThan(4096);
		expect(reply).toContain("150 hechos");
		expect(reply).toContain(ids[0] ?? "");
		expect(reply).not.toContain(ids.at(-1) ?? "");

		writeFileSync(
			semantic,
			"invalid data containing a synthetic private value",
		);
		const damaged = runProbe(dir, script);
		expect(damaged.exitCode).toBe(0);
		expect(damaged.stdout.toString()).toContain(
			"No pude consultar o actualizar las memorias",
		);
		expect(damaged.stdout.toString()).not.toContain("synthetic private value");
	});
});
