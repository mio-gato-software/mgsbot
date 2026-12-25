import { expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deliverScheduledMessage } from "../src/commitments/delivery.ts";
import {
	DeliveryDenied,
	type MessagingPort,
	sendText,
	textOnly,
} from "../src/contracts/messaging.ts";
import * as weather from "../src/daily-weather.ts";
import { assembleSystemPrompt } from "../src/prompt/assemble.ts";
import { buildPromptContext } from "../src/prompt/context.ts";
import { isRuntimeHealthy, RuntimeHealth } from "../src/runtime-health.ts";

function run(script: string[], simple = false, channel = "console") {
	const cwd = mkdtempSync(join(tmpdir(), "channel-test-"));
	try {
		const result = Bun.spawnSync(
			[process.execPath, "--no-env-file", ...script],
			{
				cwd,
				env: {
					PATH: process.env.PATH,
					HOME: cwd,
					MESSAGING_CHANNEL: channel,
					WHATSAPP_PHONE_NUMBER_ID: "42",
					WHATSAPP_OWNER_USER_ID: "EX.demo",
					ENABLE_SLEEP_SCHEDULE: "false",
					ENABLE_COMMITMENTS: "true",
					ENABLE_WEB_SEARCH: "false",
					ENABLE_WEB_READING: "false",
					ENABLE_WEATHER_LOOKUP: "false",
					ENABLE_CHARACTER_PREFERENCES: "false",
					SIMPLE_ASSISTANT_MODE: String(simple),
					OPENAI_API_KEY: "synthetic-test-key",
				},
				stdin: Buffer.from("Hola\nOtra vez\n"),
				timeout: 15000,
			},
		);
		expect(
			result.exitCode,
			result.stderr.toString() + result.stdout.toString(),
		).toBe(0);
		expect(
			new Bun.Glob(`memory/.channels/${channel}/**/channel-directory.json`)
				.scanSync({ cwd })
				.next().done === false,
		).toBe(true);
		expect(existsSync(join(cwd, "memory/semantic.json"))).toBe(false);
		return result.stdout.toString();
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
test("healthcheck reads only the selected channel heartbeat without starting a bot", () => {
	const cwd = mkdtempSync(join(tmpdir(), "mgsbot-health-"));
	try {
		const dir = join(cwd, "state", ".channels", "console");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "runtime-health.json");
		const check = (channel: string) =>
			Bun.spawnSync(
				[
					process.execPath,
					"--no-env-file",
					resolve(import.meta.dir, "../index.ts"),
					"--channel",
					channel,
					"--healthcheck",
				],
				{
					cwd,
					env: { PATH: process.env.PATH, MEMORY_DIR: "state" },
					timeout: 3000,
				},
			).exitCode;
		expect(check("console")).toBe(1);
		writeFileSync(file, "damaged");
		expect(check("console")).toBe(1);
		const health = new RuntimeHealth();
		writeFileSync(file, JSON.stringify(health.snapshot(0)));
		expect(check("console")).toBe(0);
		expect(check("telegram")).toBe(1);
		writeFileSync(
			file,
			JSON.stringify(health.snapshot(0, Date.now() - 180000)),
		);
		expect(check("console")).toBe(1);
		expect(existsSync(join(cwd, "audios"))).toBe(false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}, 20000);

test("console engine isolates opaque accounts, routes authorship and delivers a saved reminder once after restart", () => {
	expect(run([join(import.meta.dir, "helpers/channel-probe.ts")])).toContain(
		"Channel probe passed",
	);
}, 20000);
test("the real CLI handles piped turns without a Telegram token or network", () => {
	const main = resolve(import.meta.dir, "../index.ts");
	const stdout = run(
		[
			"-e",
			`
 Bun.plugin({name:"no-telegram",setup(build){build.onResolve({filter:/^(grammy|@grammyjs)/},()=>{throw new Error("Loaded Telegram SDK")})}});
 globalThis.fetch=async()=>Response.json({object:"response",output_text:"Local",output:[{type:"message",content:[{type:"output_text",text:"Local"}]}]});
 process.argv.push("--channel","console");await import(${JSON.stringify(main)});
 `,
		],
		true,
	);
	expect(stdout.split("MGS Bot> Local")).toHaveLength(3);
	expect(stdout.split("[alert:provider-startup]")).toHaveLength(2);
	expect(stdout).toContain("AI_PLATFORM=openai");
	expect(stdout).not.toContain("/provider openai");
	expect(stdout).not.toContain("synthetic-test-key");
	expect(stdout).toContain("Background work drained");
}, 20000);
test("text-only limits, policy changes, image-only confidentiality and capability prompts", async () => {
	const sent: string[] = [];
	const port: MessagingPort = {
		capabilities: { ...textOnly, maxTextLength: 3 },
		canSend: () => sent.length < 2,
		send: async (_id, m) => {
			if (m.kind !== "text") throw new Error("Unexpected media");
			expect(m.formatted).toBe(false);
			expect(m.quote).toBeUndefined();
			expect(m.buttons).toBeUndefined();
			sent.push(m.text);
			return { messageId: "receipt" };
		},
	};
	await expect(
		sendText(port, 1, "aa🙂bc", "scheduled", {
			formatted: true,
			quote: "opaque",
			buttons: [[{ label: "test", value: "test" }]],
		}),
	).rejects.toBeInstanceOf(DeliveryDenied);
	expect(sent).toEqual(["aa", "🙂b"]);
	await expect(
		deliverScheduledMessage(port, 1, {
			delivery: "image_only",
			image: Buffer.from("image"),
			text: "hidden",
		}),
	).rejects.toThrow("Image-only");
	expect(sent).toHaveLength(2);
	const weatherContext = spyOn(
		weather,
		"getCurrentWeatherContext",
	).mockResolvedValue(null);
	const prompt = await assembleSystemPrompt(
		buildPromptContext({
			channel: { ...textOnly, scheduled: false },
			mentionType: "tag",
			relevantFacts: [],
			relevantEpisodes: [],
			shouldGenerateImage: true,
			ttsAvailable: true,
		}),
	).finally(() => weatherContext.mockRestore());
	for (const marker of ["[TTS]", "[IMAGE:", "[REACT:", "[QUOTE_REPLY]"])
		expect(prompt).not.toContain(marker);
	expect(prompt).toContain("Use plain text");
	expect(prompt).toContain("Never promise a future message");
});
test("push transports have no poll deadline but still detect stalled turns", () => {
	const health = new RuntimeHealth();
	health.disablePolling();
	const now = Date.now() + 500000;
	expect(isRuntimeHealthy(health.snapshot(0, now), now)).toBe(true);
	health.started("receipt", now - 500000);
	expect(isRuntimeHealthy(health.snapshot(1, now), now)).toBe(false);
});

test("signed WhatsApp redelivery produces one accepted reply through the shared engine", () => {
	expect(
		run([join(import.meta.dir, "helpers/whatsapp-probe.ts")], true, "whatsapp"),
	).toContain("WhatsApp probe passed");
}, 20000);
