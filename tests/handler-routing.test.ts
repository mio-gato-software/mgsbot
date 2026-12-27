import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot, Context } from "grammy";
import * as conversation from "../src/adapters/telegram/conversation.ts";
import { isGroupChat } from "../src/adapters/telegram/conversation.ts";
import {
	buildGroupResponseOptions,
	buildPassiveVoiceContent,
	buildReplyAwareTextContent,
	buildUntranscribedVoiceContent,
	buildVoiceContent,
	detectMentionType,
	getTelegramReplyContext,
	isUsableTranscription,
	registerHandlers,
	shouldTranscribePassiveGroupVoice,
} from "../src/adapters/telegram/handlers.ts";
import * as media from "../src/adapters/telegram/media-handlers.ts";
import { classifyGroupTurn } from "../src/adapters/telegram/routing.ts";
import * as classifiers from "../src/ai/classifiers.ts";
import { getOpenAIClient } from "../src/ai/openai-client.ts";
import * as state from "../src/bot-state.ts";
import * as config from "../src/config.ts";
import * as autonomy from "../src/group-autonomy.ts";
import {
	canAutoReplyInGroup,
	registerGroupAutoReply,
	resetGroupState,
} from "../src/group-state.ts";
import { loadSensory, saveSensory } from "../src/memory/sensory.ts";
import { worldContext } from "../src/world-context.ts";
import { makeMockContext } from "./helpers/telegram-mock.ts";

const BOT = { id: 42, username: "mgs_test_bot" };

function groupTextHandler() {
	const handlers = new Map<string, (ctx: Context) => Promise<void>>();
	registerHandlers({
		token: "test-token",
		use() {},
		command() {},
		callbackQuery() {},
		on(filter: string, handler: (ctx: Context) => Promise<void>) {
			handlers.set(filter, handler);
		},
	} as unknown as Bot);
	const handleText = handlers.get("message");
	if (!handleText) throw new Error("Missing text handler");
	return handleText;
}

test("a reply to the bot's photo follows the text route", async () => {
	const { ctx } = makeMockContext({
		chatType: "group",
		text: "Mándamela otra vez",
		replyToMessage: {
			message_id: 4,
			from: { id: BOT.id, is_bot: true },
			photo: [{ file_id: "bot-photo", width: 640, height: 480 }],
		},
	});
	const download = spyOn(media, "downloadImageByFileId");
	const respond = spyOn(conversation, "processConversation").mockResolvedValue(
		true,
	);
	try {
		await groupTextHandler()(ctx);
		expect(download).not.toHaveBeenCalled();
		expect(respond).toHaveBeenCalledTimes(1);
		expect(respond.mock.calls[0]?.[3]).toMatchObject({ mentionType: "reply" });
	} finally {
		respond.mockRestore();
		download.mockRestore();
	}
});

describe("isGroupChat (DM vs group gating)", () => {
	test("private chats are not groups", () => {
		const { ctx } = makeMockContext({ chatType: "private" });
		expect(isGroupChat(ctx)).toBe(false);
	});

	test("group and supergroup chats are groups", () => {
		expect(isGroupChat(makeMockContext({ chatType: "group" }).ctx)).toBe(true);
		expect(isGroupChat(makeMockContext({ chatType: "supergroup" }).ctx)).toBe(
			true,
		);
	});
});

describe("detectMentionType", () => {
	test("reply to the bot is 'reply'", () => {
		const { ctx } = makeMockContext({
			chatType: "group",
			me: BOT,
			text: "sí claro",
			replyToMessage: { message_id: 5, from: { id: BOT.id, is_bot: true } },
		});
		expect(detectMentionType(ctx, BOT.id)).toBe("reply");
	});

	test("reply to another user is not 'reply'", () => {
		const { ctx } = makeMockContext({
			chatType: "group",
			me: BOT,
			text: "sí claro",
			replyToMessage: { message_id: 5, from: { id: 999 } },
		});
		expect(detectMentionType(ctx, BOT.id)).toBe("none");
	});

	test("@mention of the bot username is 'tag'", () => {
		const text = `hola @${BOT.username} dime algo`;
		const { ctx } = makeMockContext({
			chatType: "group",
			me: BOT,
			text,
			entities: [
				{
					type: "mention",
					offset: text.indexOf("@"),
					length: `@${BOT.username}`.length,
				},
			],
		});
		expect(detectMentionType(ctx, BOT.id)).toBe("tag");
	});

	test("@mention of another bot is 'none'", () => {
		const text = "hola @other_bot dime algo";
		const { ctx } = makeMockContext({
			chatType: "group",
			me: BOT,
			text,
			entities: [
				{
					type: "mention",
					offset: text.indexOf("@"),
					length: "@other_bot".length,
				},
			],
		});
		expect(detectMentionType(ctx, BOT.id)).toBe("none");
	});

	test("@mention in a photo caption is 'tag'", () => {
		const caption = `mira esto @${BOT.username}`;
		const { ctx } = makeMockContext({
			chatType: "group",
			me: BOT,
			photo: [{ file_id: "p1", width: 100, height: 100 }],
			caption,
			captionEntities: [
				{
					type: "mention",
					offset: caption.indexOf("@"),
					length: `@${BOT.username}`.length,
				},
			],
		});
		expect(detectMentionType(ctx, BOT.id)).toBe("tag");
	});

	test("plain text with no mention is 'none'", () => {
		const { ctx } = makeMockContext({
			chatType: "group",
			me: BOT,
			text: "hola a todos",
		});
		expect(detectMentionType(ctx, BOT.id)).toBe("none");
	});

	test("context without a message is 'none'", () => {
		const { ctx } = makeMockContext({
			chatType: "group",
			me: BOT,
			noMessage: true,
		});
		expect(detectMentionType(ctx, BOT.id)).toBe("none");
	});
});

test("Telegram username mentions are case-insensitive", () => {
	const text = `@${BOT.username.toUpperCase()}`;
	const { ctx } = makeMockContext({
		chatType: "group",
		me: BOT,
		text,
		entities: [{ type: "mention", offset: 0, length: text.length }],
	});
	expect(detectMentionType(ctx, BOT.id)).toBe("tag");
});

test("a silent spontaneous turn leaves the delivery quota available", async () => {
	const chatId = -100558;
	const { ctx } = makeMockContext({
		chatId,
		chatType: "group",
		text: "Qué buena tarde",
	});
	const classify = spyOn(
		classifiers,
		"classifyGroupSocialIntent",
	).mockResolvedValue({
		addressing: "ambient",
		action: "respond",
		confidence: 1,
	});
	const observe = spyOn(
		conversation,
		"observeConversationTurn",
	).mockResolvedValue(undefined);
	const process = spyOn(conversation, "processConversation").mockResolvedValue(
		false,
	);
	try {
		await groupTextHandler()(ctx);
		expect(process).toHaveBeenCalledTimes(1);
		expect(canAutoReplyInGroup(chatId)).toBe(true);
	} finally {
		classify.mockRestore();
		observe.mockRestore();
		process.mockRestore();
	}
});
describe("getTelegramReplyContext", () => {
	test("undefined when the message is not a reply", () => {
		const { ctx } = makeMockContext({ text: "hola" });
		expect(getTelegramReplyContext(ctx, BOT.id)).toBeUndefined();
	});

	test("captures sender name, trimmed text, and non-bot flag", () => {
		const { ctx } = makeMockContext({
			text: "respuesta",
			replyToMessage: {
				from: { id: 9, first_name: "Juan", last_name: "Ejemplo" },
				text: "  hola mundo  ",
			},
		});
		expect(getTelegramReplyContext(ctx, BOT.id)).toEqual({
			senderName: "Juan Ejemplo",
			content: "hola mundo",
			isBot: false,
		});
	});

	test("marks replies to the bot", () => {
		const { ctx } = makeMockContext({
			text: "gracias",
			replyToMessage: {
				from: { id: BOT.id, is_bot: true, first_name: "Bot" },
				text: "de nada",
			},
		});
		expect(getTelegramReplyContext(ctx, BOT.id)?.isBot).toBe(true);
	});

	test("falls back to caption, then media placeholders", () => {
		const base = { from: { id: 9, first_name: "Ana" } };
		const cases: [Record<string, unknown>, string][] = [
			[{ ...base, caption: "una foto" }, "una foto"],
			[{ ...base, photo: [{ file_id: "p", width: 1, height: 1 }] }, "[photo]"],
			[{ ...base, voice: { file_id: "v" } }, "[voice message]"],
			[{ ...base, audio: { file_id: "a" } }, "[audio file]"],
			[
				{ ...base, document: { file_id: "d", file_name: "report.pdf" } },
				"[document: report.pdf]",
			],
			[{ ...base }, "[message]"],
		];
		for (const [replyToMessage, expected] of cases) {
			const { ctx } = makeMockContext({ text: "mira", replyToMessage });
			expect(getTelegramReplyContext(ctx, BOT.id)?.content).toBe(expected);
		}
	});
});

describe("buildReplyAwareTextContent truncation", () => {
	test("reply context longer than 500 chars is truncated", () => {
		const result = buildReplyAwareTextContent("ok", {
			senderName: "Ana",
			content: "a".repeat(600),
			isBot: false,
		});
		expect(result).toContain(" [truncated]");
		expect(result).toContain(`"${"a".repeat(488)} [truncated]"`);
	});

	test("reply context of exactly 500 chars is kept verbatim", () => {
		const content = "b".repeat(500);
		const result = buildReplyAwareTextContent("ok", {
			senderName: "Ana",
			content,
			isBot: false,
		});
		expect(result).toContain(`"${content}"`);
		expect(result).not.toContain("[truncated]");
	});
});

// Default env: ENABLE_GROUP_VOICE_CONTEXT unset (enabled),
// GROUP_PASSIVE_VOICE_MAX_SECONDS unset (120).
describe("passive group voice gating (defaults)", () => {
	test("unknown duration is transcribed", () => {
		expect(shouldTranscribePassiveGroupVoice(undefined)).toBe(true);
	});

	test("durations up to 120s are transcribed", () => {
		expect(shouldTranscribePassiveGroupVoice(1)).toBe(true);
		expect(shouldTranscribePassiveGroupVoice(120)).toBe(true);
	});

	test("durations over 120s are not transcribed", () => {
		expect(shouldTranscribePassiveGroupVoice(121)).toBe(false);
	});

	test("untranscribed content cites the 120s passive limit", () => {
		expect(buildUntranscribedVoiceContent("Juan", 200)).toBe(
			"[Voice message from Juan, 200s, not transcribed because it exceeds the passive group limit of 120s]",
		);
	});

	test("untranscribed content omits duration when unknown", () => {
		expect(buildUntranscribedVoiceContent("Juan")).toBe(
			"[Voice message from Juan, not transcribed because it exceeds the passive group limit of 120s]",
		);
	});
});

describe("voice content builders", () => {
	test("direct voice content format", () => {
		expect(buildVoiceContent("Juan", "hola")).toBe("[Audio from Juan]: hola");
	});

	test("passive voice content format", () => {
		expect(buildPassiveVoiceContent("Juan", "hola")).toBe(
			"[Voice message from Juan]: hola",
		);
	});

	test("passive transcript over 1200 chars is truncated", () => {
		const result = buildPassiveVoiceContent("Juan", "y".repeat(1300));
		expect(result.endsWith(" [truncated]")).toBe(true);
		expect(result).toContain("y".repeat(1200));
		expect(result).not.toContain("y".repeat(1201));
	});
});

describe("group response memory context", () => {
	test("continuations retain long-term historical context", () => {
		expect(
			buildGroupResponseOptions({
				groupAutoReply: false,
				groupContinuation: true,
			}),
		).toEqual({
			skipHistoricalContext: false,
			userTurnAlreadyRecorded: true,
			groupAutoReply: false,
			groupContinuation: true,
		});
	});
});

test("a late group follow-up can reply during the spontaneous cooldown", async () => {
	const chatId = -100503;
	const postedAt = Math.floor(Date.now() / 1000);
	const previousAnswer = "Los Nubes están a tres partidos de clasificar.";
	const laterAnswer = "La tabla cambió después de ese mensaje.";
	const buffer = await loadSensory(chatId);
	buffer.messages = [
		{
			role: "model",
			content: previousAnswer,
			timestamp: (postedAt - 58 * 60) * 1000,
		},
		{
			role: "user",
			name: "Ana",
			content: "Vi la tabla ayer.",
			timestamp: (postedAt + 30) * 1000,
		},
		{ role: "model", content: laterAnswer, timestamp: (postedAt + 60) * 1000 },
	];
	await saveSensory(buffer);
	registerGroupAutoReply(chatId);
	const followUp = makeMockContext({
		chatType: "group",
		chatId,
		text: "¿Todavía pueden alcanzar al cuarto?",
	}).ctx;
	Object.assign(followUp.message ?? {}, { date: postedAt });
	const toHuman = makeMockContext({
		chatType: "group",
		chatId,
		text: "¿Todavía se pueden meter?",
		replyToMessage: {
			from: { id: 123, first_name: "Ana" },
			text: "Vi la tabla ayer.",
		},
	}).ctx;
	const classify = spyOn(
		classifiers,
		"classifyGroupSocialIntent",
	).mockResolvedValue({
		addressing: "continuation",
		action: "respond",
		confidence: 0.95,
	});
	const process = spyOn(conversation, "processConversation").mockResolvedValue(
		true,
	);
	const observe = spyOn(
		conversation,
		"observeConversationTurn",
	).mockResolvedValue(undefined);
	const handleText = groupTextHandler();
	try {
		await handleText(followUp);
		expect(classify.mock.calls[0]?.[0]).toMatchObject({
			lastBotMessage: previousAnswer,
			minutesSinceLastBotMessage: 58,
		});
		expect(
			classify.mock.calls[0]?.[0].recentMessages.map((turn) => turn.content),
		).toEqual([previousAnswer, "Vi la tabla ayer."]);
		expect(process.mock.calls[0]?.[3]).toMatchObject({
			groupContinuation: true,
			groupAutoReply: false,
			userTurnAlreadyRecorded: true,
		});
		await handleText(toHuman);
		expect(classify.mock.calls[1]?.[0].replyContext?.isBot).toBe(false);
		classify.mockResolvedValueOnce({
			addressing: "ambient",
			action: "respond",
			confidence: 0.95,
		});
		await handleText(followUp);
		classify.mockResolvedValueOnce({
			addressing: "ambient",
			action: "silence",
			confidence: 0.52,
		});
		await handleText(followUp);
		const { ctx: noEarlierBotTurn } = makeMockContext({
			chatType: "group",
			chatId: -100504,
			text: "¿Y qué tal el otro?",
		});
		await handleText(noEarlierBotTurn);
		expect(classify.mock.calls[4]?.[0].lastBotMessage).toBeUndefined();
		expect(canAutoReplyInGroup(chatId)).toBe(false);
		expect(process).toHaveBeenCalledTimes(1);
		expect(observe).toHaveBeenCalledTimes(5);
	} finally {
		classify.mockRestore();
		process.mockRestore();
		observe.mockRestore();
		resetGroupState();
	}
});

test("group context follows Telegram order when delivery timestamps disagree", async () => {
	const chatId = -100557;
	const now = Date.now();
	const buffer = await loadSensory(chatId);
	buffer.messages = [
		{
			role: "model",
			content: "Earlier reply",
			timestamp: now + 60_000,
			telegramMessageId: 50,
		},
		{
			role: "model",
			content: "Later reply",
			timestamp: now - 60_000,
			telegramMessageId: 52,
		},
	];
	await saveSensory(buffer);
	const { ctx } = makeMockContext({ chatId, chatType: "group", messageId: 51 });
	Object.assign(ctx.message ?? {}, { date: Math.floor(now / 1000) });
	const classify = spyOn(
		classifiers,
		"classifyGroupSocialIntent",
	).mockResolvedValue(null);
	try {
		await classifyGroupTurn(ctx, "¿Y después?", "Ana");
		expect(classify.mock.calls[0]?.[0]).toMatchObject({
			lastBotMessage: "Earlier reply",
			minutesSinceLastBotMessage: 0,
		});
	} finally {
		classify.mockRestore();
	}
});

test("open group questions bypass spontaneous cooldown but quoted and forwarded questions stay passive", async () => {
	const chatId = -100509;
	registerGroupAutoReply(chatId);
	const question =
		"¿Alguien sabe quién canta el tema de la película Luces de Abril?";
	const open = makeMockContext({
		chatType: "group",
		chatId,
		text: question,
	}).ctx;
	const quoted = makeMockContext({
		chatType: "group",
		chatId,
		text: question,
		replyToMessage: {
			from: { id: 123, first_name: "Ana" },
			text: "Yo vi esa película.",
		},
	}).ctx;
	const forwarded = makeMockContext({
		chatType: "group",
		chatId,
		text: question,
	}).ctx;
	Object.assign(forwarded.message ?? {}, {
		forward_origin: { type: "hidden_user" },
	});
	const classify = spyOn(
		classifiers,
		"classifyGroupSocialIntent",
	).mockResolvedValue({
		addressing: "group_question",
		action: "respond",
		confidence: 0.95,
	});
	const process = spyOn(conversation, "processConversation").mockResolvedValue(
		true,
	);
	const observe = spyOn(
		conversation,
		"observeConversationTurn",
	).mockResolvedValue(undefined);
	const handleText = groupTextHandler();
	try {
		expect(canAutoReplyInGroup(chatId)).toBe(false);
		await handleText(open);
		expect(process.mock.calls[0]?.[1]).toBe(question);
		expect(process.mock.calls[0]?.[3]).toMatchObject({
			groupQuestion: true,
		});
		await handleText(quoted);
		await handleText(forwarded);
		expect(process).toHaveBeenCalledTimes(1);
		expect(observe).toHaveBeenCalledTimes(2);
	} finally {
		classify.mockRestore();
		process.mockRestore();
		observe.mockRestore();
		resetGroupState();
	}
});

test.each([
	{
		label: "a request to the bot about another participant's question",
		text: "Nora. Ayúdame a entender lo que pregunta Luis sobre el editor.",
		reply: "none",
		choice: "direct",
		confidence: 0.52,
		direct: true,
	},
	{
		label: "a quoted request to the bot in a human exchange",
		text: "Luis, yo escribí «Nora. ¿Me explicas lo del editor?»",
		reply: "none",
		choice: "direct",
		confidence: 0.54,
		direct: false,
	},
	{
		label: "presence check after unrelated chat",
		text: "Nora. ¿Estás?",
		reply: "none",
		choice: "direct",
		confidence: 0.32,
		direct: true,
	},
	{
		label: "name as a call on the sender's own voice note",
		text: "Nora",
		reply: "own",
		choice: "silence",
		confidence: 0.74,
		direct: true,
	},
	{
		label: "name while answering someone else's voice note",
		text: "Nora",
		reply: "other",
		choice: "direct",
		confidence: 0.35,
		direct: false,
	},
] as const)(
	"group routing handles $label",
	async ({ text, reply, choice, confidence, direct }) => {
		const previousProvider = process.env.CLASSIFIER_PROVIDER;
		const previousKey = process.env.OPENAI_API_KEY;
		process.env.CLASSIFIER_PROVIDER = "openai-decisions";
		process.env.OPENAI_API_KEY = "test-openai-key";
		const speaker = { id: 345, first_name: "Ana" };
		const { ctx, spies } = makeMockContext({
			chatType: "group",
			chatId: -100508,
			from: speaker,
			text,
			replyToMessage:
				reply === "none"
					? undefined
					: {
							message_id: 42,
							from: reply === "own" ? speaker : { id: 678, first_name: "Luis" },
							voice: { file_id: "voice-note", duration: 10 },
						},
		});
		const buffer = await loadSensory(-100508);
		buffer.messages = [
			{
				role: "user",
				name: "Luis",
				content: "¿Alguien conoce un editor de PDF?",
				timestamp: Date.now() - 60_000,
			},
		];
		await saveSensory(buffer);
		const botName = spyOn(config, "getBotName").mockReturnValue("Nora");
		const client = getOpenAIClient();
		const decisions = spyOn(client.decisions, "create").mockResolvedValue({
			status: "completed",
			answers: [
				{ name: "participation", type: "choice", choice, confidence },
				{ name: "named", type: "predicate", probability: 0.02 },
			],
		} as unknown as Awaited<ReturnType<typeof client.decisions.create>>);
		const confirmation = spyOn(client.responses, "create").mockResolvedValue({
			status: "completed",
			output_text: JSON.stringify({
				audience: direct ? "bot" : "participant",
				addressing: direct ? "direct" : "silence",
			}),
		} as Awaited<ReturnType<typeof client.responses.create>>);
		const transcription = spyOn(
			media,
			"downloadAndTranscribeByFileId",
		).mockResolvedValue("Me sorprendió escuchar esa voz.");
		const observe = spyOn(
			conversation,
			"observeConversationTurn",
		).mockResolvedValue(undefined);
		const processTurn = spyOn(
			conversation,
			"processConversation",
		).mockImplementation(async (ctx) => {
			await ctx.reply("Aquí estoy.");
			return true;
		});
		try {
			await groupTextHandler()(ctx);
			expect(decisions).toHaveBeenCalledTimes(1);
			expect(confirmation).toHaveBeenCalledTimes(1);
			const request = confirmation.mock.calls[0]?.[0];
			for (const instructions of [
				decisions.mock.calls[0]?.[0].questions[0]?.instructions,
				request?.instructions,
			]) {
				expect(instructions).toContain("explain another person's remark");
				expect(instructions).toContain("Exclude quoted calls");
			}
			const confirmationInput = JSON.parse(String(request?.input));
			expect(confirmationInput).toMatchObject({
				botName: "Nora",
				currentMessage: text,
				recentMessages: "Luis: ¿Alguien conoce un editor de PDF?",
			});
			expect(confirmationInput.replyTargetIsSameSpeaker).toBe(
				reply === "none" ? undefined : reply === "own",
			);
			expect(spies.replies.map((message) => message.text)).toEqual(
				direct ? ["Aquí estoy."] : [],
			);
			expect(observe).toHaveBeenCalledTimes(direct ? 0 : 1);
			expect(transcription).toHaveBeenCalledTimes(reply === "own" ? 1 : 0);
			if (direct)
				expect(processTurn.mock.calls[0]?.[3]?.mentionType).toBe("name");
			if (reply === "own")
				expect(processTurn.mock.calls[0]?.[1]).toContain("referenced by Ana");
		} finally {
			for (const mock of [
				botName,
				decisions,
				confirmation,
				transcription,
				observe,
				processTurn,
			])
				mock.mockRestore();
			if (previousProvider === undefined)
				delete process.env.CLASSIFIER_PROVIDER;
			else process.env.CLASSIFIER_PROVIDER = previousProvider;
			if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = previousKey;
		}
	},
);

describe("group message helpers", () => {
	test("isUsableTranscription", () => {
		expect(isUsableTranscription("")).toBe(false);
		expect(isUsableTranscription("   ")).toBe(false);
		expect(isUsableTranscription("[transcription failed]")).toBe(false);
		expect(isUsableTranscription("hola")).toBe(true);
	});
});

// --- Env-dependent behavior (constants baked at module load) ---
// Runs tests/helpers/routing-probe.ts in a subprocess with a controlled env
// and a hermetic temp cwd (no .env, controlled bot_config.json).

interface ProbeResult {
	gating: {
		short: boolean;
		atLimit30: boolean;
		over30: boolean;
		unknownDuration: boolean;
		untranscribedMsg: string;
		passiveLong: string;
	};
	security: {
		allowedGroupNext: boolean;
		allowedGroupLeaveCalls: { method: string; args: unknown[] }[];
		otherGroupNext: boolean;
		otherGroupLeaveCalls: { method: string; args: unknown[] }[];
		ownerDmNext: boolean;
		ownerDmReplies: { text: string }[];
		strangerDmNextFirst: boolean;
		strangerDmNextSecond: boolean;
		strangerDmReplies: { text: string }[];
	};
}

function runProbe(env: Record<string, string>): ProbeResult {
	const cwd = mkdtempSync(join(tmpdir(), "mgsbot-routing-"));
	try {
		mkdirSync(join(cwd, "memory"), { recursive: true });
		writeFileSync(
			join(cwd, "memory", "bot_config.json"),
			JSON.stringify({ isConfigured: true, botName: "Niña" }),
		);
		const probe = join(import.meta.dir, "helpers", "routing-probe.ts");
		const proc = Bun.spawnSync([process.execPath, probe], {
			cwd,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? "",
				...env,
			},
		});
		const stdout = proc.stdout.toString();
		if (proc.exitCode !== 0) {
			throw new Error(`probe failed: ${stdout}\n${proc.stderr.toString()}`);
		}
		// The middleware logs [guard] lines; the JSON payload is the last line.
		const lines = stdout.trim().split("\n");
		return JSON.parse(lines[lines.length - 1] ?? "");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

describe("security middleware (subprocess, ALLOWED_GROUP_ID/OWNER_USER_ID set)", () => {
	const result = runProbe({
		ALLOWED_GROUP_ID: "-100500",
		OWNER_USER_ID: "777",
		GROUP_PASSIVE_VOICE_MAX_SECONDS: "0",
	});

	test("allowed group passes through to handlers", () => {
		expect(result.security.allowedGroupNext).toBe(true);
		expect(result.security.allowedGroupLeaveCalls).toHaveLength(0);
	});

	test("unauthorized group is left without calling handlers", () => {
		expect(result.security.otherGroupNext).toBe(false);
		expect(result.security.otherGroupLeaveCalls).toEqual([
			{ method: "leaveChat", args: [-100999] },
		]);
	});

	test("owner DM passes through without a warning reply", () => {
		expect(result.security.ownerDmNext).toBe(true);
		expect(result.security.ownerDmReplies).toHaveLength(0);
	});

	test("unauthorized DM gets the access warning once per user", () => {
		expect(result.security.strangerDmNextFirst).toBe(false);
		expect(result.security.strangerDmNextSecond).toBe(false);
		expect(result.security.strangerDmReplies).toHaveLength(1);
		expect(result.security.strangerDmReplies[0]?.text).toContain("888");
		expect(result.security.strangerDmReplies[0]?.text).toContain(
			"No tienes acceso a este bot",
		);
	});

	test("GROUP_PASSIVE_VOICE_MAX_SECONDS=0 disables passive transcription", () => {
		expect(result.gating.short).toBe(false);
		expect(result.gating.unknownDuration).toBe(false);
	});
});

describe("passive voice gating (subprocess, env overrides)", () => {
	test("ENABLE_GROUP_VOICE_CONTEXT=false disables passive transcription", () => {
		const result = runProbe({ ENABLE_GROUP_VOICE_CONTEXT: "false" });
		expect(result.gating.short).toBe(false);
		expect(result.gating.unknownDuration).toBe(false);
		expect(result.gating.untranscribedMsg).toBe(
			"[Voice message from Juan, 200s, not transcribed because group voice context is disabled]",
		);
	});

	test("GROUP_PASSIVE_VOICE_MAX_SECONDS / TRANSCRIPT_MAX_CHARS overrides", () => {
		const result = runProbe({
			GROUP_PASSIVE_VOICE_MAX_SECONDS: "30",
			GROUP_PASSIVE_VOICE_TRANSCRIPT_MAX_CHARS: "20",
		});
		expect(result.gating.atLimit30).toBe(true);
		expect(result.gating.over30).toBe(false);
		expect(result.gating.unknownDuration).toBe(true);
		expect(result.gating.untranscribedMsg).toContain(
			"exceeds the passive group limit of 30s",
		);
		expect(result.gating.passiveLong).toBe(
			`[Voice message from Juan]: ${"x".repeat(20)} [truncated]`,
		);
	});
});

test("a declined link or quoted attachment does not start an external read", async () => {
	const env = { ...process.env };
	process.env.ENABLE_GROUP_PERSONALITY = "true";
	const awake = spyOn(state, "isSleepingHour").mockReturnValue(false);
	const on = spyOn(state, "isBotOff").mockReturnValue(false);
	const decision = spyOn(autonomy, "resolveGroupRequest").mockResolvedValue({
		kind: "decline",
	});
	const respond = spyOn(conversation, "processConversation").mockResolvedValue(
		true,
	);
	const read = spyOn(worldContext, "read").mockResolvedValue(
		"Unexpected web visit",
	);
	const download = spyOn(media, "downloadTextByFileId").mockResolvedValue(
		"Unexpected attachment read",
	);
	try {
		const handle = groupTextHandler();
		for (const link of [true, false]) {
			const { ctx } = makeMockContext({
				chatType: "group",
				chatId: -100765,
				me: BOT,
				text: link
					? "¿Puedes mirar https://example.org/story?"
					: "¿Me resumes ese archivo?",
				replyToMessage: {
					message_id: 5,
					from: { id: BOT.id, is_bot: true },
					document: link
						? undefined
						: { file_id: "example-document", file_name: "sample.txt" },
				},
			});
			await handle(ctx);
		}
		expect(
			decision.mock.calls.map(([, input]) => input.evidence?.kind),
		).toEqual(["web", "text"]);
		expect(respond).toHaveBeenCalledTimes(2);
		for (const args of respond.mock.calls)
			expect(args[3]?.groupRequestDecision).toEqual({ kind: "decline" });
		expect(read).not.toHaveBeenCalled();
		expect(download).not.toHaveBeenCalled();
	} finally {
		awake.mockRestore();
		on.mockRestore();
		decision.mockRestore();
		respond.mockRestore();
		read.mockRestore();
		download.mockRestore();
		process.env = env;
	}
});
