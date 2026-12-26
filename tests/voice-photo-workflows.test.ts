import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { type Bot, type Context, HttpError } from "grammy";
import type { Update } from "grammy/types";
import {
	combineTelegramUpdates,
	telegramBurstKey,
} from "../src/adapters/telegram/bursts.ts";
import * as conversation from "../src/adapters/telegram/conversation.ts";
import { handlePhoto } from "../src/adapters/telegram/photo.ts";
import { handleVideo } from "../src/adapters/telegram/video.ts";
import { registerVoiceHandlers } from "../src/adapters/telegram/voice.ts";
import * as classifiers from "../src/ai/classifiers.ts";
import * as video from "../src/ai/video.ts";
import * as vision from "../src/ai/vision.ts";
import { backgroundTasks } from "../src/background-tasks.ts";
import * as state from "../src/bot-state.ts";
import { ChatUpdateQueue } from "../src/chat-update-queue.ts";
import { type BotConfig, loadConfig, saveConfig } from "../src/config.ts";
import * as weather from "../src/daily-weather.ts";
import { resetGroupState } from "../src/group-state.ts";
import { loadSensory, saveSensory } from "../src/memory/sensory.ts";
import { OperationTimeoutError } from "../src/operation-deadline.ts";
import * as providers from "../src/providers/index.ts";
import type { ChatMessage } from "../src/providers/types.ts";
import * as stt from "../src/stt/index.ts";
import * as tts from "../src/tts/index.ts";
import {
	type MockContextOptions,
	makeMockContext,
} from "./helpers/telegram-mock.ts";

const originalFetch = globalThis.fetch;
const originalDependencies = {
	...conversation.defaultConversationDependencies,
};
const restores: Array<() => void> = [];
const audioPaths: string[] = [];
const generate = mock(
	async (_system: string, _messages: ChatMessage[]) => "Received",
);
let originalConfig: BotConfig;
let nextChat = 870_000;
let transcript = "This is my question";
let downloads = 0;
let social: ReturnType<
	typeof spyOn<typeof classifiers, "classifyGroupSocialIntent">
>;
let describe: ReturnType<typeof spyOn<typeof vision, "describeImage">>;
let transcribe: ReturnType<typeof spyOn<typeof stt, "transcribeAudio">>;
let imageProvider: ReturnType<
	typeof spyOn<typeof providers, "createChatProvider">
>;
let edit: ReturnType<typeof spyOn<typeof classifiers, "classifyEditIntent">>;

beforeEach(() => {
	originalConfig = { ...loadConfig() };
	saveConfig({
		isConfigured: true,
		botName: "Mia",
		birthYear: 1995,
		gender: "mujer",
		personality: "Friendly",
		language: "en",
	});
	resetGroupState();
	generate.mockClear();
	transcript = "This is my question";
	downloads = 0;
	audioPaths.length = 0;
	social = spyOn(classifiers, "classifyGroupSocialIntent").mockResolvedValue({
		addressing: "about_bot",
		action: "silence",
		confidence: 1,
	});
	describe = spyOn(vision, "describeImage").mockResolvedValue("A blue chart");
	transcribe = spyOn(stt, "transcribeAudio").mockImplementation(
		async (path) => {
			expect(existsSync(path)).toBe(true);
			audioPaths.push(path);
			return transcript;
		},
	);
	imageProvider = spyOn(providers, "createChatProvider").mockReturnValue({
		name: "text-only",
		model: "test",
		generateResponse: generate,
	});
	edit = spyOn(classifiers, "classifyEditIntent").mockResolvedValue(false);
	const weatherContext = spyOn(
		weather,
		"getCurrentWeatherContext",
	).mockResolvedValue(null);
	restores.push(() => weatherContext.mockRestore());
	const off = spyOn(state, "isBotOff").mockReturnValue(false);
	const sleeping = spyOn(state, "isSleepingHour").mockReturnValue(false);
	const speech = spyOn(tts, "isTtsAvailable").mockReturnValue(false);
	restores.push(
		() => social.mockRestore(),
		() => describe.mockRestore(),
		() => transcribe.mockRestore(),
		() => imageProvider.mockRestore(),
		() => edit.mockRestore(),
		() => off.mockRestore(),
		() => sleeping.mockRestore(),
		() => speech.mockRestore(),
	);
	Object.assign(conversation.defaultConversationDependencies, {
		generate,
		retrieve: async () => ({
			relevantEpisodes: [],
			relevantFacts: [],
			relationship: null,
			relevantChapters: [],
		}),
	});
	globalThis.fetch = (async (input: string | URL | Request) => {
		expect(String(input)).toStartWith(
			"https://api.telegram.org/file/bottest-token/",
		);
		downloads++;
		return new Response("media bytes");
	}) as unknown as typeof fetch;
});
afterEach(async () => {
	await backgroundTasks.drain();
	for (const path of audioPaths) expect(existsSync(path)).toBe(false);
	restores.splice(0).forEach((restore) => {
		restore();
	});
	Object.assign(
		conversation.defaultConversationDependencies,
		originalDependencies,
	);
	globalThis.fetch = originalFetch;
	saveConfig(originalConfig);
	resetGroupState();
});
function context(options: MockContextOptions = {}) {
	const result = makeMockContext({
		chatId: options.chatType === "supergroup" ? -++nextChat : ++nextChat,
		from: { id: 987_654, first_name: "Ana" },
		...options,
	});
	Object.defineProperty(result.ctx, "api", {
		value: {
			getFile: async () => ({
				file_id: "media",
				file_unique_id: "media",
				file_path: "media/file.ogg",
			}),
		},
	});
	result.ctx.getFile = async () => result.ctx.api.getFile("media");
	return result;
}
function voiceHandler(kind: "voice" | "audio" = "voice") {
	const handlers = new Map<string, (ctx: Context) => Promise<void>>();
	registerVoiceHandlers(
		{
			on: (filter: string, handler: (ctx: Context) => Promise<void>) => {
				handlers.set(filter, handler);
			},
		} as unknown as Bot,
		"test-token",
	);
	const handler = handlers.get(`message:${kind}`);
	if (!handler) throw new Error("handler not registered");
	return handler;
}
async function messages(ctx: Context) {
	return (await loadSensory(ctx.chat?.id ?? 0)).messages;
}

test("DM voice downloads, transcribes, replies and saves the exchange", async () => {
	const { ctx, spies } = context({ voice: { file_id: "voice", duration: 20 } });
	await voiceHandler()(ctx);
	expect(downloads).toBe(1);
	expect(spies.replies.map((r) => r.text)).toEqual(["Received"]);
	expect(spies.chatActions.length).toBeGreaterThan(0);
	expect((await messages(ctx)).map((m) => [m.role, m.content])).toEqual([
		["user", "[Audio from Ana]: This is my question"],
		["model", "Received"],
	]);
});
test.each(["voice", "audio"] as const)(
	"ten %s clips generate a single reply with the usable transcripts in order",
	async (kind) => {
		const batch: Update[] = [];
		const chatId = ++nextChat;
		const parts: string[] = [];
		for (let i = 0; i < 10; ++i) {
			const { ctx } = context({
				chatId,
				messageId: i + 1,
				[kind]: { file_id: `file-${i}`, duration: 5 },
			});
			expect(telegramBurstKey(ctx)).toBeDefined();
			batch.push({ update_id: i + 1, message: ctx.message });
			if (i === 4) transcribe.mockRejectedValueOnce(new Error("unavailable"));
			else {
				parts.push(`part ${i}`);
				transcribe.mockResolvedValueOnce(`part ${i}`);
			}
		}
		const update = combineTelegramUpdates(batch);
		const { ctx, spies } = context({ chatId });
		Object.assign(ctx, { update, message: update.message });
		await voiceHandler(kind)(ctx);
		expect(downloads).toBe(10);
		expect(generate).toHaveBeenCalledTimes(1);
		expect(spies.replies.map((r) => r.text)).toEqual(["Received"]);
		const history = await messages(ctx);
		expect(history).toHaveLength(2);
		expect(history[0]?.content).toBe(`[Audio from Ana]: ${parts.join("\n")}`);
		expect(history[0]?.userText).toBe(
			kind === "voice" ? parts.join("\n") : undefined,
		);
	},
);

test("a DM alternating text and voice keeps all parts in order under voice authorization", async () => {
	const chatId = ++nextChat;
	const parts = [
		context({ chatId, messageId: 1, text: "Primero" }),
		context({ chatId, messageId: 2, voice: { file_id: "clip", duration: 4 } }),
		context({ chatId, messageId: 3, text: "Al final" }),
	];
	const keys = parts.map(({ ctx }) => telegramBurstKey(ctx)?.key);
	expect(keys[0]).toBeDefined();
	expect(new Set(keys).size).toBe(1);
	const update = combineTelegramUpdates(
		parts.map(({ ctx }, i) => ({ update_id: i + 1, message: ctx.message })),
	);
	expect(update.message?.message_id).toBe(3);
	expect(update.message?.voice).toBeDefined();
	const { ctx, spies } = context({ chatId });
	Object.assign(ctx, { update, message: update.message });
	transcribe.mockResolvedValueOnce("En medio");
	const commitments = mock(async () => "");
	conversation.defaultConversationDependencies.commitments = commitments;
	await voiceHandler()(ctx);
	expect(downloads).toBe(1);
	expect(spies.replies).toHaveLength(1);
	expect(commitments).toHaveBeenCalledWith(
		expect.objectContaining({
			voice: true,
			text: "Primero\nEn medio\nAl final",
		}),
		undefined,
		expect.anything(),
	);
});

test("direct group voice replies retain the referenced bot message", async () => {
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 500 },
		replyToMessage: {
			from: { id: 42, first_name: "Mia" },
			text: "What happened?",
		},
	});
	await voiceHandler()(ctx);
	expect(downloads).toBe(1);
	expect(spies.replies).toHaveLength(1);
	expect((await messages(ctx))[0]?.content).toContain(
		'Replying to Mia (bot): "What happened?"',
	);
	expect(social).not.toHaveBeenCalled();
});
test("passive group voice is observed without visible typing or a reply", async () => {
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	await voiceHandler()(ctx);
	expect(spies.replies).toHaveLength(0);
	expect(spies.chatActions).toHaveLength(0);
	expect(generate).not.toHaveBeenCalled();
	expect((await messages(ctx))[0]?.content).toContain(
		"[Voice message from Ana]",
	);
});
test("oversized passive voice is recorded without a download", async () => {
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 121 },
	});
	await voiceHandler()(ctx);
	expect(downloads).toBe(0);
	expect(transcribe).not.toHaveBeenCalled();
	expect(spies.chatActions).toHaveLength(0);
	expect((await messages(ctx))[0]?.content).toContain(
		"exceeds the passive group limit",
	);
});
test("a direct transcript without the bot name reaches the classifier and can receive a reply", async () => {
	transcript = "What do you think about it?";
	social.mockResolvedValue({
		addressing: "direct",
		action: "respond",
		confidence: 1,
	});
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	await voiceHandler()(ctx);
	expect(social.mock.calls[0]?.[0].currentMessage).toBe(transcript);
	expect(spies.replies).toHaveLength(1);
	expect((await messages(ctx)).filter((m) => m.role === "user")).toHaveLength(
		1,
	);
});
test("mentioning the bot in a transcript can remain an observation", async () => {
	transcript = "Mia is funny";
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	await voiceHandler()(ctx);
	expect(social).toHaveBeenCalledTimes(1);
	expect(generate).not.toHaveBeenCalled();
	expect(spies.replies).toHaveLength(0);
	expect(await messages(ctx)).toHaveLength(1);
});
test("delayed voice continuation uses the last bot turn and records the user only once", async () => {
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	const buffer = await loadSensory(ctx.chat?.id ?? 0);
	buffer.messages = [
		{
			role: "model",
			content: "Tell me more",
			timestamp: Date.now() - 58 * 60_000,
		},
	];
	await saveSensory(buffer);
	social.mockResolvedValue({
		addressing: "continuation",
		action: "respond",
		confidence: 1,
	});
	await voiceHandler()(ctx);
	expect(social.mock.calls[0]?.[0]).toMatchObject({
		lastBotMessage: "Tell me more",
		minutesSinceLastBotMessage: 58,
	});
	expect(spies.replies).toHaveLength(1);
	expect((await messages(ctx)).filter((m) => m.role === "user")).toHaveLength(
		1,
	);
});
test("voice replying to someone else never claims the bot continuation", async () => {
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
		replyToMessage: {
			from: { id: 999, first_name: "Luis" },
			text: "My question",
		},
	});
	const buffer = await loadSensory(ctx.chat?.id ?? 0);
	buffer.messages = [
		{
			role: "model",
			content: "Tell me more",
			timestamp: Date.now() - 58 * 60_000,
		},
	];
	await saveSensory(buffer);
	social.mockResolvedValue({
		addressing: "continuation",
		action: "respond",
		confidence: 1,
	});
	await voiceHandler()(ctx);
	expect(social.mock.calls[0]?.[0].replyContext?.isBot).toBe(false);
	expect(spies.replies).toHaveLength(0);
	expect((await messages(ctx)).at(-1)?.content).toContain("Replying to Luis");
});
test("failed passive transcription is observed without invoking classifiers", async () => {
	transcript = "[transcription failed]";
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	await voiceHandler()(ctx);
	expect(social).not.toHaveBeenCalled();
	expect(spies.replies).toHaveLength(0);
	expect((await messages(ctx))[0]?.content).toContain("transcription failed");
});
test("the model can leave an emoji-only transcript silent", async () => {
	transcript = "🙂";
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	await voiceHandler()(ctx);
	expect(social.mock.calls[0]?.[0].currentMessage).toBe("🙂");
	expect(spies.replies).toHaveLength(0);
});
test("passive transcript memory is bounded while the classifier sees the full text", async () => {
	transcript = "a".repeat(1600);
	const { ctx } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	await voiceHandler()(ctx);
	expect((await messages(ctx))[0]?.content).toContain("[truncated]");
	expect((await messages(ctx))[0]?.content.length).toBeLessThan(1300);
	expect(social.mock.calls[0]?.[0].currentMessage.length).toBe(1600);
});
test("addressed transcription timeouts propagate, passive timeouts stay invisible", async () => {
	transcribe.mockRejectedValue(new OperationTimeoutError("transcription"));
	const dm = context({ voice: { file_id: "voice", duration: 20 } });
	await expect(voiceHandler()(dm.ctx)).rejects.toBeInstanceOf(
		OperationTimeoutError,
	);
	expect(dm.spies.replies).toHaveLength(0);
	const group = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 20 },
	});
	await voiceHandler()(group.ctx);
	expect(group.spies.replies).toHaveLength(0);
});
test("audio files in groups remain passive unless addressed", async () => {
	const passive = context({
		chatType: "supergroup",
		audio: { file_id: "audio", mime_type: "audio/mpeg" },
	});
	await voiceHandler("audio")(passive.ctx);
	expect(downloads).toBe(0);
	expect((await messages(passive.ctx))[0]?.content).toBe(
		"[Audio file from Ana]",
	);
	const addressed = context({
		chatType: "supergroup",
		audio: { file_id: "audio", mime_type: "audio/mpeg" },
		replyToMessage: { from: { id: 42 }, text: "Send audio" },
	});
	await voiceHandler("audio")(addressed.ctx);
	expect(downloads).toBe(1);
	expect(addressed.spies.replies).toHaveLength(1);
	expect(transcribe.mock.calls[0]?.[1]).toBe("audio/mpeg");
});
test("audio download failures receive a helpful reply without invoking the chat model", async () => {
	globalThis.fetch = (async () =>
		new Response("failed", { status: 404 })) as unknown as typeof fetch;
	const { ctx, spies } = context({ audio: { file_id: "audio" } });
	await voiceHandler("audio")(ctx);
	expect(transcribe).not.toHaveBeenCalled();
	expect(generate).not.toHaveBeenCalled();
	expect(spies.replies.map((r) => r.text)).toEqual([
		"I couldn't process that audio. Please send it again in a moment.",
	]);
});

test("a round video note reaches text-only chat as evidence without authorizing its speech", async () => {
	const { ctx, spies } = context({
		video_note: { file_id: "note", duration: 8 },
	});
	if (!ctx.message) throw new Error("Missing message");
	const previous = {
		VIDEO_PROVIDER: process.env.VIDEO_PROVIDER,
		GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
	};
	Object.assign(process.env, {
		VIDEO_PROVIDER: "gemini",
		GOOGLE_API_KEY: "example",
	});
	const notes = "A clock shows noon. The speaker asks for a reminder.";
	const analyze = spyOn(video, "analyzeVideo").mockResolvedValue(notes);
	try {
		await handleVideo(ctx, "test-token", ctx.message);
		expect(downloads).toBe(1);
		expect(analyze).toHaveBeenCalledTimes(1);
		const latest = generate.mock.calls[0]?.[1].at(-1);
		expect(latest?.content).toContain(notes);
		expect(latest?.mediaAttachment).toBeUndefined();
		expect(spies.replies.map((r) => r.text)).toEqual(["Received"]);
		const stored = (await messages(ctx))[0];
		expect(stored?.content).toContain(notes);
		expect(stored?.userText).toBeUndefined();
		expect(stored?.userTextVerified).not.toBe(true);
	} finally {
		analyze.mockRestore();
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

function photo(options: MockContextOptions = {}) {
	return context({
		photo: [{ file_id: "photo", width: 100, height: 100 }],
		caption: "Read this chart",
		...options,
	});
}

async function queuedTurns(...parts: Context[]) {
	const queue = new ChatUpdateQueue<Update>(1);
	const turns: Update[] = [];
	for (const [index, ctx] of parts.entries()) {
		if (!ctx.message) throw new Error("Missing message");
		ctx.message.date = 100 + index;
		await queue.enqueue(
			String(ctx.chat?.id),
			async (batch) => {
				turns.push(combineTelegramUpdates(batch));
			},
			{
				message: { update_id: index + 1, message: ctx.message },
				burst: telegramBurstKey(ctx),
			},
		);
	}
	await queue.drain();
	return turns;
}

test.each([
	["Mia, ¿qué representa el eje azul?", "direct"],
	["¿Logras distinguir el título, Mia?", "direct"],
	["Les comparto la gráfica del equipo.", "ambient"],
] as const)(
	"group text followed by a bare photo: %s",
	async (text, addressing) => {
		const group = { chatType: "supergroup", chatId: -++nextChat } as const;
		const { ctx: question } = context({ ...group, text });
		const { ctx, spies } = photo({
			...group,
			messageId: 2,
			caption: undefined,
		});
		const turns = await queuedTurns(question, ctx);
		expect(turns).toHaveLength(1);
		const update = turns[0];
		Object.assign(ctx, { update, message: update?.message });
		social.mockResolvedValue({ addressing, action: "respond", confidence: 1 });
		await handlePhoto(ctx, "test-token");
		expect(social.mock.calls[0]?.[0]).toMatchObject({
			currentMessage: text,
			imageAttached: true,
		});
		const count = addressing === "direct" ? 1 : 0;
		expect(downloads).toBe(count);
		expect(describe).toHaveBeenCalledTimes(count);
		expect(generate).toHaveBeenCalledTimes(count);
		expect(spies.replies).toHaveLength(count);
		if (count) expect(describe.mock.calls[0]?.[2]).toBe(text);
		const history = await messages(ctx);
		expect(history).toHaveLength(1 + count);
		expect(history[0]).toMatchObject({
			userText: text,
			image: { fileId: "photo", messageId: 2 },
		});
	},
);

test("one visual file closes the text turn, preserving captions, entities and subsequent files", async () => {
	const chatId = ++nextChat;
	const text = "🎬 ¿Qué se oye?";
	const caption = "Al final";
	const clip = { file_id: "clip", duration: 10 };
	const turns = await queuedTurns(
		context({ chatId, text }).ctx,
		context({
			chatId,
			video: clip,
			caption,
			captionEntities: [{ type: "bold", length: 5, offset: 3 }],
		}).ctx,
		photo({ chatId, caption: undefined }).ctx,
		context({ chatId, text: "¿Y ahora?" }).ctx,
		context({ chatId, video_note: clip }).ctx,
	);
	expect(turns.map((turn) => turn.message)).toMatchObject([
		{
			video: clip,
			caption: `${text}\n${caption}`,
			caption_entities: [{ type: "bold", offset: text.length + 4, length: 5 }],
		},
		{ photo: [{ file_id: "photo" }], caption: undefined },
		{ video_note: clip, caption: "¿Y ahora?" },
	]);
});

test("a mixed voice turn cannot absorb a photo", async () => {
	const chatId = ++nextChat;
	const turns = await queuedTurns(
		context({ chatId, voice: { file_id: "voice", duration: 5 } }).ctx,
		context({ chatId, text: "Una cosa más" }).ctx,
		photo({ chatId, caption: undefined }).ctx,
	);
	expect(turns.map((turn) => turn.message)).toMatchObject([
		{ voice: { file_id: "voice" } },
		{ photo: [{ file_id: "photo" }], caption: undefined },
	]);
});

test("another person's text cannot absorb a photo", async () => {
	const group = { chatId: -++nextChat, chatType: "group" } as const;
	const turns = await queuedTurns(
		context({ ...group, text: "¿Qué ves?" }).ctx,
		photo({ ...group, from: { id: 33 }, caption: undefined }).ctx,
	);
	expect(turns.map((turn) => turn.message)).toMatchObject([
		{ text: "¿Qué ves?" },
		{ photo: [{ file_id: "photo" }], caption: undefined },
	]);
});

test("non-inline photo analysis includes the question and cleans the image", async () => {
	const { ctx, spies } = photo();
	await handlePhoto(ctx, "test-token");
	expect(describe.mock.calls[0]?.slice(1)).toEqual([
		"image/jpeg",
		"Read this chart",
	]);
	expect(spies.replies).toHaveLength(1);
	expect((await messages(ctx))[0]?.content).toContain("A blue chart");
	expect(existsSync(describe.mock.calls[0]?.[0] ?? "")).toBe(false);
});

test("photo getFile recovery analyzes and responds once", async () => {
	const { ctx, spies } = photo();
	const original = ctx.api.getFile.bind(ctx.api);
	const getFile = spyOn(ctx.api, "getFile")
		.mockRejectedValueOnce(
			new HttpError("getFile failed", new Error("connection reset")),
		)
		.mockImplementation(original);
	restores.push(() => getFile.mockRestore());
	await handlePhoto(ctx, "test-token");
	expect(getFile).toHaveBeenCalledTimes(2);
	expect(describe).toHaveBeenCalledTimes(1);
	expect(generate).toHaveBeenCalledTimes(1);
	expect(spies.replies).toHaveLength(1);
	expect(spies.replies[0]?.text).toBe("Received");
	expect(existsSync(describe.mock.calls[0]?.[0] ?? "")).toBe(false);
});

test("addressed group photo transport errors receive one nontechnical retry notice", async () => {
	const { ctx, spies } = photo({
		chatType: "supergroup",
		replyToMessage: { from: { id: 42 }, text: "Send a photo" },
	});
	const getFile = spyOn(ctx.api, "getFile").mockRejectedValue(
		new HttpError("getFile failed", new Error("private transport details")),
	);
	restores.push(() => getFile.mockRestore());
	await handlePhoto(ctx, "test-token");
	expect(getFile).toHaveBeenCalledTimes(3);
	expect(describe).not.toHaveBeenCalled();
	expect(generate).not.toHaveBeenCalled();
	expect(spies.replies.map((r) => r.text)).toEqual([
		"I couldn't read that image. Reply to the original image to try again.",
	]);
});
test("photo edit requests preserve raw evidence without redundant analysis", async () => {
	edit.mockResolvedValue(true);
	const { ctx, spies } = photo({ caption: "Make it brighter" });
	await handlePhoto(ctx, "test-token");
	expect(describe).not.toHaveBeenCalled();
	expect(generate).toHaveBeenCalledTimes(1);
	expect(spies.replies).toHaveLength(1);
});
test("failed photo analysis replies helpfully and removes the temporary file", async () => {
	describe.mockResolvedValue("[image description failed]");
	const { ctx, spies } = photo();
	await handlePhoto(ctx, "test-token");
	expect(generate).not.toHaveBeenCalled();
	expect(spies.replies[0]?.text).toContain("couldn't read that image");
	expect(existsSync(describe.mock.calls[0]?.[0] ?? "")).toBe(false);
});
test("passive group photos avoid downloads and preserve the caption", async () => {
	const { ctx, spies } = photo({ chatType: "supergroup" });
	await handlePhoto(ctx, "test-token");
	expect(downloads).toBe(0);
	expect(spies.replies).toHaveLength(0);
	expect(spies.chatActions).toHaveLength(0);
	expect((await messages(ctx))[0]?.content).toContain("Read this chart");
});
test.each([
	["Mia. Aquí tienes el dibujo que te prometí.", "direct", undefined, true],
	["Aquí está lo que te debía por la apuesta.", "continuation", 58, true],
	["Al final sí te hice la caricatura.", "continuation", 90, true],
	["Les comparto el dibujo del equipo.", "ambient", 58, false],
	[
		"¿Alguien distingue el número en la gráfica?",
		"group_question",
		undefined,
		true,
	],
] as const)(
	"group photo caption %s routes as %s after %s minutes",
	async (caption, addressing, minutesSinceLastBotMessage, shouldReply) => {
		social.mockResolvedValue({ addressing, action: "respond", confidence: 1 });
		const { ctx, spies } = photo({ chatType: "supergroup", caption });
		const previousTurn = "Acepto el trato. Luego me enseñas el dibujo.";
		if (minutesSinceLastBotMessage !== undefined) {
			const buffer = await loadSensory(ctx.chat?.id ?? 0);
			buffer.messages = [
				{
					role: "model",
					content: previousTurn,
					timestamp: Date.now() - minutesSinceLastBotMessage * 60_000,
				},
			];
			await saveSensory(buffer);
		}
		await handlePhoto(ctx, "test-token");
		expect(social.mock.calls[0]?.[0]).toMatchObject({
			currentMessage: caption,
			imageAttached: true,
			lastBotMessage:
				minutesSinceLastBotMessage === undefined ? undefined : previousTurn,
			minutesSinceLastBotMessage,
		});
		expect(downloads).toBe(shouldReply ? 1 : 0);
		expect(spies.replies).toHaveLength(shouldReply ? 1 : 0);
		const userTurns = (await messages(ctx)).filter(
			(turn) => turn.role === "user",
		);
		expect(userTurns).toHaveLength(1);
		expect(userTurns[0]?.userText).toBe(caption);
		if (shouldReply && addressing === "continuation") {
			expect(generate.mock.calls[0]?.[0]).toContain(
				"continuing an earlier exchange",
			);
		}
	},
);

test("a photo caption continuing a reply to another member is passive", async () => {
	social.mockResolvedValue({
		addressing: "continuation",
		action: "respond",
		confidence: 1,
	});
	const { ctx, spies } = photo({
		chatType: "supergroup",
		caption: "Vine a cumplir mi promesa",
		replyToMessage: { from: { id: 77 }, text: "A ver tu dibujo" },
	});
	const buffer = await loadSensory(ctx.chat?.id ?? 0);
	buffer.messages = [
		{
			role: "model",
			content: "Me enseñas el dibujo luego.",
			timestamp: Date.now() - 58 * 60_000,
		},
	];
	await saveSensory(buffer);
	await handlePhoto(ctx, "test-token");
	expect(downloads).toBe(0);
	expect(spies.replies).toHaveLength(0);
});

test("photo analysis timeout propagates after cleanup", async () => {
	describe.mockRejectedValue(new OperationTimeoutError("vision"));
	const { ctx, spies } = photo();
	await expect(handlePhoto(ctx, "test-token")).rejects.toBeInstanceOf(
		OperationTimeoutError,
	);
	expect(existsSync(describe.mock.calls[0]?.[0] ?? "")).toBe(false);
	expect(spies.replies).toHaveLength(0);
});
test("a dedicated vision provider keeps image bytes out of Flash chat", async () => {
	const previous = process.env.VISION_PROVIDER;
	try {
		process.env.VISION_PROVIDER = "gemini";
		imageProvider.mockReturnValue({
			name: "deepseek",
			model: "deepseek-flash",
			inlineImages: true,
			generateResponse: generate,
		});
		const { ctx } = photo();
		await handlePhoto(ctx, "test-token");
		expect(describe).toHaveBeenCalledTimes(1);
		const latest = generate.mock.calls[0]?.[1].at(-1);
		expect(latest?.mediaAttachment).toBeUndefined();
		expect(latest?.content).toContain("A blue chart");
	} finally {
		if (previous === undefined) delete process.env.VISION_PROVIDER;
		else process.env.VISION_PROVIDER = previous;
	}
});

test("inline providers receive image bytes and skip separate analysis", async () => {
	imageProvider.mockReturnValue({
		name: "openai",
		inlineImages: true,
		model: "test",
		generateResponse: generate,
	});
	const { ctx } = photo();
	await handlePhoto(ctx, "test-token");
	expect(describe).not.toHaveBeenCalled();
	expect(generate).toHaveBeenCalledTimes(1);
	expect(generate.mock.calls[0]?.[1].at(-1)?.mediaAttachment).toEqual({
		data: Buffer.from("media bytes").toString("base64"),
		mimeType: "image/jpeg",
	});
	const prompt = (await messages(ctx))[0];
	expect(prompt?.content).toContain("Read this chart");
});

test("passive group voice transport errors stay invisible even in development", async () => {
	const { ctx, spies } = context({
		chatType: "supergroup",
		voice: { file_id: "voice", duration: 21 },
		replyToMessage: {
			from: { id: 987655, first_name: "Luis" },
			text: "An unrelated conversation",
		},
	});
	const getFile = spyOn(ctx.api, "getFile").mockRejectedValue(
		new HttpError(
			"Network request for getFile failed",
			new Error("private transport details"),
		),
	);
	restores.push(() => getFile.mockRestore());
	await voiceHandler()(ctx);
	expect(getFile).toHaveBeenCalledTimes(3);
	expect(spies.replies).toHaveLength(0);
	expect(spies.chatActions).toHaveLength(0);
	expect(transcribe).not.toHaveBeenCalled();
	expect(generate).not.toHaveBeenCalled();
});

test.each(["voice", "audio"] as const)(
	"addressed %s transport errors receive one nontechnical retry notice",
	async (kind) => {
		const { ctx, spies } = context({
			chatType: "supergroup",
			[kind]: { file_id: "file", duration: 20 },
			replyToMessage: { from: { id: 42 }, text: "Send audio" },
		});
		const getFile = spyOn(ctx.api, "getFile").mockRejectedValue(
			new HttpError(
				"Network request for getFile failed",
				new Error("private transport details"),
			),
		);
		restores.push(() => getFile.mockRestore());
		await voiceHandler(kind)(ctx);
		expect(getFile).toHaveBeenCalledTimes(3);
		expect(spies.replies.map((r) => r.text)).toEqual([
			"I couldn't process that audio. Please send it again in a moment.",
		]);
		expect(generate).not.toHaveBeenCalled();
	},
);

test("uncertain edit classification keeps image analysis even when the caption has an edit word", async () => {
	edit.mockResolvedValue(null);
	const { ctx } = context({
		photo: [{ file_id: "sample", width: 30, height: 40 }],
		caption: "Can you explain why the caption uses the word change?",
	});
	await handlePhoto(ctx, "test-token");
	expect(edit).toHaveBeenCalledWith(
		"Can you explain why the caption uses the word change?",
	);
	expect(describe).toHaveBeenCalledTimes(1);
});
