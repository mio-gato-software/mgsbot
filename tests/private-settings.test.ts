import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot, Context } from "grammy";
import type { InlineKeyboardButton, Message, Update } from "grammy/types";
import {
	createSettingsPanel,
	isSettingsUpdate,
} from "../src/adapters/telegram/settings.ts";
import { resolveAiPlatform } from "../src/ai/platform.ts";
import { resolveImageProviderName } from "../src/provider-options.ts";
import {
	diagnose,
	parseHelpFrame,
	type Topic,
	topics,
} from "../src/settings/diagnostics.ts";
import { proposeSettings } from "../src/settings/proposal.ts";
import { checkSettings, openSettings } from "../src/settings/store.ts";

const base = {
	BOT_TOKEN: "42:fixture",
	OWNER_USER_ID: "100",
	DEEPSEEK_API_KEY: "deepseek-fixture",
};
let dir: string;
let previous: string | undefined;
beforeEach(() => {
	previous = process.env.OWNER_USER_ID;
	process.env.OWNER_USER_ID = "100";
	dir = mkdtempSync(join(tmpdir(), "private-settings-"));
});
afterEach(() => {
	if (previous === undefined) delete process.env.OWNER_USER_ID;
	else process.env.OWNER_USER_ID = previous;
	rmSync(dir, { recursive: true, force: true });
});
function open(env: NodeJS.ProcessEnv = base) {
	const store = openSettings(env, dir);
	if (!store) throw new Error("Missing settings");
	return store;
}
test("overlay masks inherited credentials, validates every write, survives restart and restores base", () => {
	const store = open({ ...base, OPENAI_API_KEY: "openai-fixture" });
	const other = open();
	store.commit({
		OPENAI_API_KEY: "",
		GOOGLE_API_KEY: "gemini-fixture",
		AI_PLATFORM: "deepseek",
		IMAGE_PROVIDER: "gemini",
	});
	const restored = open(store.base);
	const env = restored.effective(restored.saved);
	expect(resolveAiPlatform(env)).toBe("deepseek");
	expect(resolveImageProviderName(env)).toBe("gemini");
	expect(env.OPENAI_API_KEY).toBe("");
	if (process.platform !== "win32")
		expect(statSync(join(dir, "telegram-42.json")).mode & 0o777).toBe(0o600);
	expect(() => other.commit({})).toThrow("changed on disk");
	expect(() => open({ ...base, OWNER_USER_ID: "101" })).toThrow("owner");
	expect(() =>
		restored.commit({ DEEPSEEK_API_KEY: "", OPENAI_API_KEY: "" }),
	).toThrow();
	restored.commit({});
	expect(resolveAiPlatform(open(store.base).effective({}))).toBe("openai");
	expect(open({ ...base, BOT_TOKEN: "43:fixture" }).saved).toEqual({});
});
test("no chat changes to access, token, URL, path, shell or arbitrary fields", () => {
	for (const key of [
		"OWNER_USER_ID",
		"ALLOWED_GROUP_ID",
		"BOT_TOKEN",
		"MEMORY_DIR",
		"AZURE_ENDPOINT",
		"NODE_OPTIONS",
		"__proto__",
		"constructor",
	])
		expect(() => checkSettings({ [key]: "test-value" })).toThrow();
	for (const item of [
		{ OPENAI_API_KEY: "unsafe-value\nOTHER=1" },
		{ AI_PLATFORM: "fake" },
		{ DEEPSEEK_MODEL: "deepseek-pro" },
		{ BOT_TIMEZONE: "Not/Real" },
		{ OPENAI_MODEL: "../secret" },
	])
		expect(() => checkSettings(item)).toThrow();
});
test("local diagnostics distinguish reading from creating, missing voice, mode and web prerequisites", () => {
	for (const topic of Object.keys(topics) as Topic[])
		expect(JSON.stringify(diagnose(topic, base))).not.toContain(
			base.DEEPSEEK_API_KEY,
		);
	expect(diagnose("images", base).text).toContain("OpenAI");
	expect(diagnose("vision", base).text).toContain("deepseek");
	expect(
		diagnose("tts", {
			...base,
			CARTESIA_API_KEY: "fixture",
			SIMPLE_ASSISTANT_MODE: "true",
		}).links,
	).toEqual(
		expect.arrayContaining(["CARTESIA_VOICE_ID", "SIMPLE_ASSISTANT_MODE"]),
	);
	expect(diagnose("stt", base).text).toContain("120");
	expect(
		diagnose("web", { ...base, ENABLE_WEB_SEARCH: "false" }).links,
	).toEqual(["ENABLE_WEB_SEARCH", "BRAVE_API_KEY"]);
	expect(diagnose("weather", base).text).toContain("sin clave");
	expect(diagnose("youtube", base).links).toContain("GOOGLE_API_KEY");
	expect(parseHelpFrame("Explícame [CONFIG_HELP:images]")).toBeUndefined();
	expect(parseHelpFrame("[CONFIG_HELP:constructor]")).toBeUndefined();
});
test("model may propose supported switches but never credentials or arbitrary text", async () => {
	const allowed = {
		CHAT_PROVIDER: "deepseek",
		IMAGE_PROVIDER: "gemini",
		ENABLE_FOLLOW_UPS: "true",
	};
	const result = await proposeSettings(
		"Deja el diálogo en Flash, usa Gemini para imágenes y pregúntame por mis planes",
		async (instructions) => {
			expect(instructions).not.toContain("_API_KEY");
			return JSON.stringify(allowed);
		},
	);
	expect(result).toEqual(allowed);
	for (const bad of [
		{ OWNER_USER_ID: "999" },
		{ OPENAI_API_KEY: "value-fixture" },
		{ OPENAI_MODEL: "unknown" },
		{ AI_PLATFORM: "x" },
		{ ENABLE_WEB_SEARCH: true },
	])
		await expect(
			proposeSettings("test", async () => JSON.stringify(bad)),
		).rejects.toThrow();
});

function fixture(
	env: NodeJS.ProcessEnv = base,
	assistant: (system: string, request: string) => Promise<string> = async () =>
		"",
) {
	const store = open(env);
	const panel = createSettingsPanel(store, undefined, assistant);
	const owner = { id: 100, is_bot: false, first_name: "Test" };
	const chat = { id: 100, type: "private" as const, first_name: "Test" };
	const me = {
		id: 42,
		is_bot: true as const,
		first_name: "Bot",
		username: "fixture_bot",
		can_join_groups: true,
		can_read_all_group_messages: false,
		supports_inline_queries: false,
		can_connect_to_business: false,
		has_main_web_app: false,
		has_topics_enabled: false,
		allows_users_to_create_topics: false,
		can_manage_bots: false,
		supports_join_request_queries: false,
		supports_guest_queries: false,
		needs_inline_query_location: false,
		has_topic_sidebar: false,
	};
	const bot = new Bot(base.BOT_TOKEN, { botInfo: me });
	let id = 1000;
	let current: Message;
	let buttons: InlineKeyboardButton[] = [];
	let passed = 0;
	const sent: string[] = [];
	const deleted: number[] = [];
	bot.api.config.use(async (_previous, method, payload) => {
		sent.push(JSON.stringify(payload));
		if (method === "sendMessage" || method === "editMessageText") {
			const p = payload as {
				text: string;
				message_id?: number;
				reply_markup?: { inline_keyboard?: InlineKeyboardButton[][] };
			};
			current = {
				chat,
				from: me,
				date: 1,
				message_id: p.message_id ?? ++id,
				text: p.text,
			};
			buttons = p.reply_markup?.inline_keyboard?.flat() ?? [];
			return { ok: true, result: current } as never;
		}
		if (method === "deleteMessage")
			deleted.push((payload as { message_id: number }).message_id);
		return { ok: true, result: true } as never;
	});
	bot.use(panel.middleware);
	bot.use(() => {
		passed++;
	});
	async function deliver(u: Update) {
		const ctx = new Context(u, bot.api, me);
		expect(panel.intercept(ctx)).toBe(true);
		await bot.handleUpdate(u);
	}
	function message(text: string, reply?: Message, author = 100) {
		const mid = ++id;
		return {
			update_id: mid,
			message: {
				message_id: mid,
				chat,
				date: 1,
				from: { ...owner, id: author },
				text,
				reply_to_message: reply
					? { ...reply, reply_to_message: undefined }
					: undefined,
			},
		};
	}
	function click(label: string, author = 100) {
		const b = buttons.find((v) => v.text.includes(label));
		if (!b || !("callback_data" in b))
			throw new Error(`Missing button ${label} on ${current.text}`);
		return {
			update_id: ++id,
			callback_query: {
				id: String(id),
				from: { ...owner, id: author },
				message: current,
				chat_instance: "fixture",
				data: b.callback_data,
			},
		};
	}
	return {
		store,
		panel,
		deleted,
		sent,
		message,
		click,
		deliver,
		press: (label: string) => deliver(click(label)),
		current: () => current,
		passed: () => passed,
		context: (text: string) => new Context(message(text), bot.api, me),
	};
}
test("owner adds a first key with ForceReply, previews it, and explicitly saves. No input goes to chat", async () => {
	const f = fixture({ ...base, DEEPSEEK_API_KEY: "" });
	await f.deliver(f.message("/config"));
	await f.press("Claves");
	await f.press("DeepSeek");
	await f.press("Introducir clave");
	const secret = "synthetic-only-credential";
	const answer = f.message(secret, f.current());
	expect(
		isSettingsUpdate({
			update_id: 999,
			edited_message: { ...answer.message, edit_date: 2 },
		}),
	).toBe(true);
	await f.deliver(answer);
	expect(f.deleted).toContain(answer.update_id);
	expect(existsSync(join(dir, "telegram-42.json"))).toBe(false);
	const save = f.click("Confirmar");
	await f.deliver(f.click("Confirmar", 777));
	expect(f.store.saved).toEqual({});
	await f.deliver(save);
	expect(open().saved).toEqual({ DEEPSEEK_API_KEY: secret });
	await f.deliver(save);
	expect(f.passed()).toBe(0);
	expect(f.sent.join("")).not.toContain(secret);
});
test("wrong chat, forwarded inputs, stale replies and stale buttons cannot apply changes", async () => {
	const f = fixture();
	const msg = f.message("/key");
	await f.deliver({
		...msg,
		message: {
			...msg.message,
			chat: { id: -100, type: "group", title: "Test" },
		},
	});
	await f.deliver(f.message("/config", undefined, 200));
	expect(f.sent).toHaveLength(0);
	await f.deliver(f.message("/key"));
	await f.press("OpenAI");
	await f.press("Introducir clave");
	const prompt = f.current();
	const reply = f.message("secret-fixture", prompt);
	await f.deliver({
		...reply,
		message: {
			...reply.message,
			forward_origin: {
				type: "user",
				date: 1,
				sender_user: reply.message.from,
			},
		},
	});
	await f.deliver(f.message("/config"));
	await f.deliver(f.message("secret-fixture", prompt));
	await f.deliver(f.message("/key"));
	await f.press("OpenAI");
	await f.press("Introducir clave");
	await f.deliver(f.message("secret-fixture", f.current()));
	const save = f.click("Confirmar");
	await f.press("Cancelar");
	await f.deliver(save);
	expect(f.sent.join("")).not.toContain("secret-fixture");
	expect(f.store.saved).toEqual({});
	expect(f.passed()).toBe(0);
});
test("removing the sole chat provider is blocked and mixed edits are validated together", async () => {
	const f = fixture();
	await f.deliver(f.message("/key"));
	await f.press("DeepSeek");
	await f.press("Quitar clave");
	expect(() => f.click("Confirmar")).toThrow();
	await f.press("Menú");
	await f.press("Claves");
	await f.press("Gemini");
	await f.press("Introducir clave");
	await f.deliver(f.message("alternate-fixture", f.current()));
	await f.press("Confirmar");
	expect(f.store.saved).toEqual({
		DEEPSEEK_API_KEY: "",
		GOOGLE_API_KEY: "alternate-fixture",
	});
});
test("a model-selected question opens local help with context for a follow-up and no writes", async () => {
	const f = fixture();
	const first = f.panel.help(
		f.context("¿Qué tendría que poner para oírte hablar?"),
	);
	expect(await first?.respond("[CONFIG_HELP:tts]")).toBe(true);
	expect(f.current().text).toContain("Cartesia");
	const second = f.panel.help(f.context("¿Y para que entiendas mis audios?"));
	expect(second?.instructions).toContain("Last private help topic: tts");
	expect(await second?.respond("[CONFIG_HELP:stt]")).toBe(true);
	expect(f.current().text).toContain("Ogg");
	expect(f.store.saved).toEqual({});
});
test.skipIf(process.platform === "win32" || !process.execve)(
	"headless startup, first credential, graceful restart and polling never journal the key",
	() => {
		const probe = join(import.meta.dir, "helpers/private-settings-probe.ts");
		const entry = join(import.meta.dir, "../index.ts");
		const result = Bun.spawnSync(
			[process.execPath, "--no-env-file", "--preload", probe, entry],
			{
				cwd: dir,
				env: {
					BOT_TOKEN: base.BOT_TOKEN,
					OWNER_USER_ID: base.OWNER_USER_ID,
					SIMPLE_ASSISTANT_MODE: "true",
					PATH: process.env.PATH,
					HOME: dir,
				},
				stdin: "ignore",
				timeout: 7500,
			},
		);
		const logs = result.stdout.toString() + result.stderr.toString();
		expect(logs).not.toContain("private-key-probe-fixture");
		expect(result.exitCode, logs).toBe(0);
		expect(logs).toContain("Private setup resumed");
		expect(logs).toContain("deepseek-flash");
		const db = new Database(join(dir, "memory", "update-inbox.sqlite"), {
			readonly: true,
		});
		try {
			expect(db.query("SELECT COUNT(*) AS count FROM inbox").get()).toEqual({
				count: 0,
			});
		} finally {
			db.close();
		}
	},
	10000,
);

test("owner chat explains a verified checklist and offers an actionable draft without access to credentials", async () => {
	const calls: string[] = [];
	const f = fixture(base, async (system, request) => {
		calls.push(system, request);
		return calls.length === 2
			? "Puedes agregar Gemini para crear imágenes."
			: JSON.stringify({ IMAGE_PROVIDER: "gemini" });
	});
	const help = f.panel.help(
		f.context("¿Qué te haría falta para crear un dibujo?"),
	);
	expect(await help?.respond("[CONFIG_HELP:images]")).toBe(true);
	expect(f.current().text).toContain("Puedes agregar Gemini");
	expect(calls[0]).toContain("OpenAI, Gemini, fal.ai");
	const draft = f.panel.help(f.context("Usa Gemini para eso"));
	expect(await draft?.respond("[CONFIG_DRAFT]")).toBe(true);
	expect(calls[2]).toContain("Crear y editar imágenes");
	expect(calls.join("")).not.toContain(base.DEEPSEEK_API_KEY);
	expect(f.current().text).toContain("GOOGLE_API_KEY");
	expect(f.store.saved).toEqual({});
	await f.press("Completar · Gemini");
	await f.press("Introducir clave");
	await f.deliver(f.message("synthetic-gemini-key", f.current()));
	expect(calls.length).toBe(4);
	expect(f.sent.join("")).not.toContain("synthetic-gemini-key");
	await f.press("Confirmar");
	expect(f.store.saved.IMAGE_PROVIDER).toBe("gemini");
});
test("manual diagnosis never calls the model and the checklist survives an explanation failure", async () => {
	let calls = 0;
	const f = fixture(base, async () => {
		calls++;
		throw new Error("offline");
	});
	await f.deliver(f.message("/config"));
	await f.press("Qué me falta");
	await f.press("YouTube");
	expect(f.current().text).toContain("Gemini");
	expect(calls).toBe(0);
	await f.panel
		.help(f.context("¿Cómo activo los videos?"))
		?.respond("[CONFIG_HELP:youtube]");
	expect(calls).toBe(1);
	expect(f.current().text).toContain("Gemini");
});

test("settings generation uses the active /provider choice even with a different background model", () => {
	const panelPath = join(
		import.meta.dir,
		"../src/adapters/telegram/settings.ts",
	);
	const providersPath = join(import.meta.dir, "../src/providers/index.ts");
	const result = Bun.spawnSync(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
 const {settingsChat}=await import(${JSON.stringify(panelPath)});
 const {switchChatProvider,createChatProvider}=await import(${JSON.stringify(providersPath)});
 globalThis.fetch=()=>{throw Error("Network disabled")};
 const chat=createChatProvider();
 chat.generateResponse=async()=>"primary";
 if(await settingsChat("test","test")!=="primary")process.exit(2);
 const runtime=switchChatProvider("deepseek");
 runtime.generateResponse=async()=>"changed";
 if(await settingsChat("test","test")!=="changed")process.exit(3);
 `,
		],
		{
			cwd: dir,
			env: {
				PATH: process.env.PATH,
				HOME: dir,
				OPENAI_API_KEY: "openai-fixture",
				DEEPSEEK_API_KEY: "deepseek-fixture",
				BACKGROUND_PROVIDER: "openai",
				CHAT_PROVIDER: "openai",
			},
			timeout: 3000,
		},
	);
	expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("combined diagnosis reports each blocker once and links only relevant settings", () => {
	const selection: Parameters<typeof diagnose>[0] = {
		topics: ["agenda", "images"],
		time: "08:00",
	};
	const info = diagnose(selection, {
		...base,
		SIMPLE_ASSISTANT_MODE: "true",
		ENABLE_COMMITMENTS: "false",
		BOT_TIMEZONE: "Europe/Madrid",
	});
	expect(info.text).toContain("OpenAI, Gemini, fal.ai");
	expect(info.text).toContain("Europe/Madrid · 08:00");
	expect(info.text).toContain("un mes calendario");
	expect(info.text.match(/Modo simple/g)).toHaveLength(1);
	expect(info.text).not.toContain("Requisitos configurados");
	expect(info.links).toEqual(
		expect.arrayContaining([
			"OPENAI_API_KEY",
			"GOOGLE_API_KEY",
			"FAL_API_KEY",
			"SIMPLE_ASSISTANT_MODE",
			"ENABLE_COMMITMENTS",
			"BOT_TIMEZONE",
			"ENABLE_SLEEP_SCHEDULE",
		]),
	);
	for (const unrelated of [
		"ENABLE_CHECK_INS",
		"FULL_ACCESS_MODE",
		"BRAVE_API_KEY",
	])
		expect(info.links).not.toContain(unrelated);
	const ready = diagnose(selection, {
		...base,
		AI_PLATFORM: "deepseek",
		GOOGLE_API_KEY: "test-google-key",
	});
	expect(ready.text).toContain("Generación de imágenes · gemini");
	expect(ready.text).toContain("Requisitos configurados");
	expect(ready.text).not.toContain("test-google-key");
	const research = diagnose(
		{ topics: ["agenda", "images", "web"] },
		{ ...base, FAL_API_KEY: "test-fal-key" },
	);
	expect(research.links).toContain("BRAVE_API_KEY");
	expect(research.text).not.toContain("Requisitos configurados");
});
test("configuration checks use the actual sleep window including both boundaries", () => {
	const env = { ...base, OPENAI_API_KEY: "test-openai-key" };
	for (const time of ["23:29", "23:30", "00:00", "05:59", "06:00"]) {
		const selection = parseHelpFrame(`[CONFIG_HELP:agenda,images@${time}]`);
		if (!selection) throw new Error("Missing selection");
		const conflict = time !== "23:29" && time !== "06:00";
		expect(
			diagnose(selection, env).text.includes("coinciden con el descanso"),
		).toBe(conflict);
		expect(
			diagnose(selection, { ...env, ENABLE_SLEEP_SCHEDULE: "false" }).text,
		).toContain("Requisitos configurados");
	}
});
test("private support keeps the schedule for follow-ups and distinguishes resending a file", async () => {
	const f = fixture();
	const initial = f.panel.help(
		f.context(
			"¿Qué necesito configurar para programar una imagen recurrente a cierta hora?",
		),
	);
	expect(
		await initial?.respond("[CONFIG_HELP:agenda,images]\n¿A qué hora?"),
	).toBe(true);
	expect(f.current().text).toContain("generar imágenes");
	expect(f.current().text).not.toContain("CONFIG_HELP");
	const next = f.panel.help(f.context("¿Y a las dos de la madrugada?"));
	expect(next?.instructions).toContain("agenda,images");
	await next?.respond("[CONFIG_HELP:agenda,images@02:00]");
	expect(f.current().text).toContain("02:00 coinciden con el descanso");
	const fixed = f.panel.help(
		f.context("En realidad quiero que sea siempre el mismo archivo."),
	);
	expect(fixed?.instructions).toContain(
		"Last private help topic: agenda,images@02:00",
	);
	await fixed?.respond("[CONFIG_HELP:agenda,resend@02:00]");
	expect(f.current().text).toContain("no admite reenviar");
	expect(f.current().text).not.toContain("OpenAI");
	expect(f.store.saved).toEqual({});
});
test("the active chat provider can correct an incomplete diagnosis without exposing control frames", async () => {
	for (const frame of [
		"[CONFIG_HELP:checkins]",
		"[CONFIG_HELP:agenda]\n¿Una nueva?",
	]) {
		const f = fixture(base, async () => "[CONFIG_HELP:agenda,images@08:00]");
		await f.panel
			.help(
				f.context(
					"¿Qué me faltaría para recibir un dibujo nuevo cada mañana a las ocho?",
				),
			)
			?.respond(frame);
		expect(f.current().text).toContain("08:00");
		expect(f.current().text).toContain("generar imágenes");
		expect(f.current().text).not.toContain("Saludos espontáneos");
		expect(f.current().text).not.toContain("CONFIG_HELP");
		expect(f.store.saved).toEqual({});
	}
});
test("invalid model frames cannot expose controls or save settings, and a manual combined check works offline", async () => {
	const f = fixture();
	const helper = f.panel.help(f.context("¿Cómo se configura?"));
	for (const malformed of [
		"[CONFIG_HELP:agenda,constructor]",
		"[CONFIG_HELP:images@24:99]",
		"Texto [CONFIG_DRAFT]",
		"[CONFIG_HELP:images",
	]) {
		expect(await helper?.respond(malformed)).toBe(true);
		expect(f.current().text).not.toContain("CONFIG_");
	}
	expect(await helper?.respond("Una respuesta común")).toBe(false);
	await f.press("Imágenes programadas");
	expect(f.current().text).toContain("Agenda activada");
	expect(f.current().text).toContain("generar imágenes");
	expect(f.store.saved).toEqual({});
});
test("an ambiguous help frame can be repaired in context without a second verdict or a draft", async () => {
	const calls: string[] = [];
	const f = fixture(base, async (system) => {
		calls.push(system);
		return "[CONFIG_HELP:agenda,images@02:00]";
	});
	await f.panel
		.help(f.context("¿Qué necesito para recibir un dibujo nuevo cada mañana?"))
		?.respond("[CONFIG_HELP:agenda,images]");
	expect(calls).toHaveLength(0);
	await f.panel
		.help(f.context("¿Y de madrugada, por ejemplo a las dos?"))
		?.respond("Reviso esto. [CONFIG_HELP:agenda,images@2am]");
	expect(calls).toHaveLength(1);
	expect(calls[0]).toContain("Previous help: agenda,images");
	expect(f.current().text).toContain("02:00 coinciden con el descanso");
	expect(f.current().text).toContain("generar imágenes");
	expect(f.current().text).not.toContain("CONFIG_");
	expect(f.store.saved).toEqual({});
});
