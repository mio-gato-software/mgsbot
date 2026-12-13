import { afterEach, beforeEach, expect, test } from "bun:test";
import { Bot, Context } from "grammy";
import { telegramBurstKey } from "../src/adapters/telegram/bursts.ts";
import {
	registerUpdateProcessing,
	startBotRunner,
} from "../src/adapters/telegram/update-processing.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import {
	cancelActiveOperations,
	currentOperationSignal,
	withDeadline,
} from "../src/operation-deadline.ts";
import { isRuntimeHealthy, RuntimeHealth } from "../src/runtime-health.ts";

let previousOwner: string | undefined;
let previousGroup: string | undefined;
beforeEach(() => {
	previousOwner = process.env.OWNER_USER_ID;
	previousGroup = process.env.ALLOWED_GROUP_ID;
	process.env.OWNER_USER_ID = "100";
	process.env.ALLOWED_GROUP_ID = "-101";
});
afterEach(() => {
	if (previousOwner === undefined) delete process.env.OWNER_USER_ID;
	else process.env.OWNER_USER_ID = previousOwner;
	if (previousGroup === undefined) delete process.env.ALLOWED_GROUP_ID;
	else process.env.ALLOWED_GROUP_ID = previousGroup;
});

function update(id: number, chat: number, text: string) {
	return {
		update_id: id,
		message: {
			message_id: id,
			date: 1,
			chat: { id: chat, type: "private" as const, first_name: "Test" },
			from: { id: chat, is_bot: false, first_name: "Test" },
			text,
		},
	};
}
function botFixture() {
	return new Bot("test-no-network", {
		botInfo: {
			id: 42,
			is_bot: true,
			first_name: "Bot",
			username: "test_bot",
			can_join_groups: true,
			can_read_all_group_messages: false,
			supports_inline_queries: false,
			can_connect_to_business: false,
			has_main_web_app: false,
			has_topics_enabled: false,
			allows_users_to_create_topics: false,
			can_manage_bots: false,
			supports_join_request_queries: false,
		},
	});
}

test("a hanging turn times out, reports failure, and releases the next command in the same chat", async () => {
	const bot = botFixture();
	const health = new RuntimeHealth();
	const replies: string[] = [];
	bot.api.config.use(async (_previous, method, payload) => {
		if (method === "sendMessage")
			replies.push((payload as { text: string }).text);
		return { ok: true, result: {} } as never;
	});
	registerUpdateProcessing(bot, health, 20);
	const events: string[] = [];
	let cancelled = false;
	bot.on("message:text", async (ctx) => {
		events.push(ctx.message.text);
		if (ctx.message.text === "slow") {
			currentOperationSignal()?.addEventListener("abort", () => {
				cancelled = true;
			});
			await new Promise<void>(() => {});
		}
	});
	await Promise.all([
		bot.handleUpdate(update(1, 100, "slow")),
		bot.handleUpdate(update(2, 100, "/on")),
	]);
	expect(events).toEqual(["slow", "/on"]);
	expect(cancelled).toBe(true);
	expect(replies).toHaveLength(1);
	expect(health.snapshot(0).oldestTurnStartedAt).toBeNull();
});

test("the production runner handles another chat while preserving order in a busy chat", async () => {
	const bot = botFixture();
	const health = new RuntimeHealth();
	const events: string[] = [];
	let finishSlow!: () => void;
	const slow = new Promise<void>((resolve) => {
		finishSlow = resolve;
	});
	let finishOther!: () => void;
	const other = new Promise<void>((resolve) => {
		finishOther = resolve;
	});
	let delivered = false;
	bot.api.config.use(async (_previous, method, _payload, signal) => {
		if (method !== "getUpdates") throw new Error("Unexpected network call");
		if (!delivered) {
			delivered = true;
			return {
				ok: true,
				result: [
					update(1, 100, "slow"),
					update(2, 100, "next"),
					update(3, 100, "next2"),
					update(4, 100, "next3"),
					update(5, 200, "/on"),
				],
			} as never;
		}
		return new Promise((resolve) => {
			if (signal?.aborted) resolve({ ok: true, result: [] } as never);
			else
				signal?.addEventListener(
					"abort",
					() => resolve({ ok: true, result: [] } as never),
					{ once: true },
				);
		});
	});
	registerUpdateProcessing(bot, health);
	bot.on("message:text", async (ctx) => {
		events.push(ctx.message.text);
		if (ctx.message.text === "slow") await slow;
		if (ctx.message.text === "/on") finishOther();
	});
	const runner = startBotRunner(bot, health);
	try {
		await withDeadline("test runner", 1000, () => other);
		expect(events).toEqual(["slow", "/on"]);
		finishSlow();
		await runner.stop();
		expect(events).toEqual(["slow", "/on", "next", "next2", "next3"]);
	} finally {
		finishSlow();
		await runner.stop();
	}
});

test("the Telegram runner groups ten messages, preserves entity offsets and skips replays", async () => {
	const bot = botFixture();
	const health = new RuntimeHealth();
	const old = loadConfig();
	saveConfig({ botName: "Iris", isConfigured: true });
	const batch = Array.from({ length: 10 }, (_, i) =>
		update(5100 + i, 100, i === 1 ? "@test_bot" : `🙂 ${i}`),
	);
	const [first, second] = batch;
	if (!first || !second) throw new Error("Missing test updates");
	Object.assign(second.message, {
		entities: [{ type: "mention", offset: 0, length: 9 }],
	});
	const received: Context[] = [];
	const complete = Promise.withResolvers<void>();
	let delivered = false;
	bot.api.config.use(async (_previous, method, _payload, signal) => {
		if (method !== "getUpdates") throw new Error("Unexpected network call");
		if (!delivered) {
			delivered = true;
			return { ok: true, result: [...batch, first] } as never;
		}
		return new Promise((resolve) => {
			const end = () => resolve({ ok: true, result: [] } as never);
			if (signal?.aborted) end();
			else signal?.addEventListener("abort", end, { once: true });
		});
	});
	registerUpdateProcessing(bot, health);
	bot.on("message:text", (ctx) => {
		received.push(ctx);
		complete.resolve();
	});
	const runner = startBotRunner(bot, health, telegramBurstKey);
	try {
		await withDeadline("burst", 3000, () => complete.promise);
	} finally {
		await runner.stop();
		saveConfig(old);
	}
	expect(received).toHaveLength(1);
	expect(received[0]?.message?.text).toBe(
		batch.map((i) => i.message.text).join("\n"),
	);
	expect(received[0]?.message?.message_id).toBe(5109);
	expect(received[0]?.message?.entities?.[0]?.offset).toBe(
		first.message.text.length + 1,
	);
});

test("Telegram batches keep commands, quoted targets, threads, forwards and people separate", () => {
	const bot = botFixture();
	const old = loadConfig();
	saveConfig({ botName: "Iris", isConfigured: true });
	try {
		const original = update(5510, 100, "Hola");
		const key = (overrides: object) =>
			telegramBurstKey(
				new Context(
					{
						...original,
						message: { ...original.message, ...overrides },
					},
					bot.api,
					bot.botInfo,
				),
			)?.key;
		expect(key({})).toBeDefined();
		expect(
			key({
				text: "/off",
				entities: [{ type: "bot_command", offset: 0, length: 4 }],
			}),
		).toBeUndefined();
		expect(key({ forward_origin: { type: "hidden_user" } })).toBeUndefined();
		expect(key({ text: "https://example.org/" })).toBeUndefined();
		expect(key({ from: { id: 200 } })).not.toBe(key({}));
		expect(key({ message_thread_id: 3 })).not.toBe(
			key({ message_thread_id: 4 }),
		);
		expect(key({ reply_to_message: { message_id: 8 } })).not.toBe(
			key({ reply_to_message: { message_id: 9 } }),
		);
	} finally {
		saveConfig(old);
	}
});

test("fresh heartbeat alone cannot conceal stalled polling or an overdue turn", () => {
	const health = new RuntimeHealth();
	const now = Date.now();
	health.polled(now - 121_000);
	expect(isRuntimeHealthy(health.snapshot(0, now), now)).toBe(false);
	health.polled(now);
	expect(isRuntimeHealthy(health.snapshot(0, now), now)).toBe(true);
	health.started(1, now - 400_000);
	expect(isRuntimeHealthy(health.snapshot(4, now), now)).toBe(false);
	health.completed(1, now);
	health.started(2, now);
	health.polled(now - 121_000);
	expect(isRuntimeHealthy(health.snapshot(4, now), now)).toBe(true);
});

test("Telegram polling rejections cannot refresh the successful-poll heartbeat", async () => {
	const bot = botFixture();
	const health = new RuntimeHealth();
	health.polled(Date.now() - 121_000);
	let rejected = true;
	bot.api.config.use(async () =>
		rejected
			? ({ ok: false, error_code: 503, description: "unavailable" } as never)
			: ({ ok: true, result: [] } as never),
	);
	registerUpdateProcessing(bot, health);
	await expect(bot.api.getUpdates({ timeout: 0 })).rejects.toThrow(
		"unavailable",
	);
	expect(isRuntimeHealthy(health.snapshot(0))).toBe(false);
	rejected = false;
	await bot.api.getUpdates({ timeout: 0 });
	expect(isRuntimeHealthy(health.snapshot(0))).toBe(true);
});

test("expired middleware cannot deliver a late reply after the timeout notice", async () => {
	const bot = botFixture();
	const health = new RuntimeHealth();
	const replies: string[] = [];
	bot.api.config.use(async (_previous, method, payload) => {
		if (method === "sendMessage")
			replies.push((payload as { text: string }).text);
		return { ok: true, result: {} } as never;
	});
	registerUpdateProcessing(bot, health, 10);
	bot.on("message:text", async (ctx) => {
		await Bun.sleep(30);
		await ctx.reply("late reply");
	});
	await bot.handleUpdate(update(1, 100, "slow"));
	await Bun.sleep(40);
	expect(replies).toHaveLength(1);
	expect(replies).not.toContain("late reply");
});

test("timeouts in unauthorized chats and undirected group turns are quiet", async () => {
	const bot = botFixture();
	const health = new RuntimeHealth();
	let replies = 0;
	bot.api.config.use(async (_previous, method) => {
		if (method === "sendMessage") replies++;
		return { ok: true, result: {} } as never;
	});
	registerUpdateProcessing(bot, health, 5);
	bot.on("message:text", () => new Promise<void>(() => {}));
	const group = update(2, -101, "Buenas a todos");
	await Promise.all([
		bot.handleUpdate(update(1, 200, "hola")),
		bot.handleUpdate({
			...group,
			message: {
				...group.message,
				chat: { type: "group", id: -101, title: "Test" },
			},
		}),
	]);
	expect(replies).toBe(0);
});

test("the shutdown latch refuses new deadline work", () => {
	const modulePath = new URL("../src/operation-deadline.ts", import.meta.url)
		.pathname;
	const result = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`
			const { cancelActiveOperations, withDeadline } = await import(${JSON.stringify(modulePath)});
			cancelActiveOperations(true);
			try {
				await withDeadline("late work", 1000, async () => process.exit(2));
				process.exit(3);
			} catch (error) {
				if (error.name !== "AbortError") process.exit(4);
			}
		`,
		],
		{ timeout: 3_000, stdout: "pipe", stderr: "pipe" },
	);
	expect(result.exitCode).toBe(0);
});
test("shutdown cancels active work and drains queued turns without starting them", async () => {
	const bot = botFixture();
	const health = new RuntimeHealth();
	registerUpdateProcessing(bot, health);
	let started!: () => void;
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	const events: string[] = [];
	bot.on("message:text", async (ctx) => {
		events.push(ctx.message.text);
		started();
		await new Promise<void>(() => {});
	});
	const outcomes = Promise.allSettled([
		bot.handleUpdate(update(1, 100, "slow")),
		bot.handleUpdate(update(2, 100, "queued")),
	]);
	await ready;
	health.stopAccepting();
	cancelActiveOperations();
	await health.drain();
	await outcomes;
	expect(events).toEqual(["slow"]);
	expect(health.snapshot(0).oldestTurnStartedAt).toBeNull();
});

test("the heartbeat and shutdown cleanup use the instance memory directory", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { memoryPath } = await import("../src/runtime-paths.ts");
	const root = await mkdtemp(memoryPath("heartbeats-"));
	const first = join(root, "first");
	const second = join(root, "second");
	async function run(instance: string, command: string) {
		const child = Bun.spawn(
			[
				process.execPath,
				"--eval",
				`
				import { RuntimeHealth, writeRuntimeHeartbeat, removeRuntimeHeartbeat } from "./src/runtime-health.ts";
				await ${command};
			`,
			],
			{
				env: { ...process.env, MEMORY_DIR: instance },
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		const [exit, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		expect(stderr).toBe("");
		expect(exit).toBe(0);
	}
	try {
		await Promise.all([
			run(first, "writeRuntimeHeartbeat(new RuntimeHealth().snapshot(1))"),
			run(second, "writeRuntimeHeartbeat(new RuntimeHealth().snapshot(2))"),
		]);
		const firstFile = Bun.file(join(first, "runtime-health.json"));
		const secondFile = Bun.file(join(second, "runtime-health.json"));
		expect(await firstFile.json()).toMatchObject({ inFlightUpdates: 1 });
		expect(await secondFile.json()).toMatchObject({ inFlightUpdates: 2 });
		await run(first, "removeRuntimeHeartbeat()");
		expect(await firstFile.exists()).toBe(false);
		expect(await secondFile.exists()).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("polling advances only after admission and shutdown leaves the next turn for restart", async () => {
	const events: number[] = [];
	const first = Promise.withResolvers<void>();
	const queued = Promise.withResolvers<void>();
	const stop = Promise.withResolvers<void>();
	const replayed = Promise.withResolvers<void>();
	const batch = [update(901, 100, "first"), update(902, 100, "second")];
	function start(restart: boolean) {
		const bot = botFixture();
		const health = new RuntimeHealth();
		let delivered = false;
		bot.api.config.use(async (_prev, method, payload, signal) => {
			if (method !== "getUpdates") throw new Error("Unexpected request");
			if (!restart && !delivered) {
				delivered = true;
				return { ok: true, result: batch } as never;
			}
			if ((payload as { offset?: number }).offset === 903) queued.resolve();
			return new Promise((resolve) => {
				const finish = () => resolve({ ok: true, result: [] } as never);
				if (signal?.aborted) finish();
				else signal?.addEventListener("abort", finish, { once: true });
			});
		});
		registerUpdateProcessing(bot, health);
		bot.on("message:text", async (ctx) => {
			events.push(ctx.update.update_id);
			if (restart) replayed.resolve();
			else {
				first.resolve();
				await stop.promise;
			}
		});
		return { health, runner: startBotRunner(bot, health) };
	}
	const original = start(false);
	await Promise.all([first.promise, queued.promise]);
	original.health.stopAccepting();
	stop.resolve();
	await original.runner.stop();
	expect(events).toEqual([901]);
	const resumed = start(true);
	await replayed.promise;
	await resumed.runner.stop();
	expect(events).toEqual([901, 902]);
});

test("a failed inbox batch rolls back, interrupted work is suppressed and permissions are rechecked", async () => {
	const { UpdateInbox } = await import("../src/adapters/telegram/inbox.ts");
	const { memoryPath } = await import("../src/runtime-paths.ts");
	const path = memoryPath("isolated-inbox.sqlite");
	const batch = [
		update(5, 100, "first"),
		update(6, 100, "second"),
		update(7, 101, "revoked"),
	];
	const inbox = new UpdateInbox(1, path);
	expect(() =>
		inbox.admit(batch, (u) => {
			if (u.update_id === 6) throw new Error("fail batch");
			return true;
		}),
	).toThrow("fail batch");
	expect(inbox.recover(() => true).pending).toEqual([]);
	inbox.admit(batch, () => true);
	expect(inbox.start(5)).toBe(true);
	inbox.close();
	const reopened = new UpdateInbox(1, path);
	expect(reopened.recover((u) => u.message?.chat.id === 100)).toEqual({
		interrupted: 1,
		pending: batch.slice(1, 2),
	});
	reopened.admit(batch, () => true);
	expect(reopened.start(5)).toBe(false);
	expect(reopened.start(7)).toBe(false);
	expect(reopened.start(6)).toBe(true);
	reopened.close();
});

test("a process exit after admission only replays untouched updates", async () => {
	const { UpdateInbox } = await import("../src/adapters/telegram/inbox.ts");
	const { memoryPath } = await import("../src/runtime-paths.ts");
	const path = memoryPath("crash-inbox.sqlite");
	const batch = [update(41, 100, "started"), update(42, 100, "queued")];
	const child = Bun.spawnSync(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
 import {UpdateInbox} from "./src/adapters/telegram/inbox.ts";
 const inbox=new UpdateInbox(42,${JSON.stringify(path)});
 inbox.admit(${JSON.stringify(batch)},()=>true);
 if(inbox.start(41))process.exit(21);
 `,
		],
		{ timeout: 3000, stdout: "pipe", stderr: "pipe" },
	);
	expect(child.exitCode).toBe(21);
	const reopened = new UpdateInbox(42, path);
	try {
		const recovered = reopened.recover(() => true);
		expect(recovered.interrupted).toBe(1);
		expect(recovered.pending).toEqual(batch.slice(1));
	} finally {
		reopened.close();
	}
});
