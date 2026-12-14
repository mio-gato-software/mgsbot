import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { animationSheet } from "../src/adapters/telegram/animation-preview.ts";
import { telegramTurn } from "../src/adapters/telegram/conversation.ts";
import { getMessageAnimation } from "../src/adapters/telegram/images.ts";
import * as appearance from "../src/appearance.ts";
import { type ImageReactionRule, parseBotRules } from "../src/bot-rules.ts";
import type { OutgoingMessage } from "../src/contracts/messaging.ts";
import {
	canSendImageReaction,
	imageReactionPrompt,
	imageReactionsAvailable,
	sendImageReaction,
} from "../src/image-reactions.ts";
import { loadSensory, saveSensory } from "../src/memory/sensory.ts";
import { parseResponse } from "../src/response-plan.ts";
import {
	defaultResponseDependencies,
	sendResponse,
} from "../src/response-processor.ts";
import { makeMockContext } from "./helpers/telegram-mock.ts";

const rule: ImageReactionRule = {
	enabled: true,
	format: "image",
	when: "Un meme se burla de ti.",
	style: "Sarcasmo seco en acuarela",
	cooldownMinutes: 30,
	useCharacter: false,
};
const testEnv = {
	IMAGE_PROVIDER: "openai",
	OPENAI_API_KEY: "test-offline",
	OPENAI_IMAGE_MODEL: "gpt-image-2.6-sunburst",
};
const env = Object.entries(testEnv).map(
	([key]) => [key, process.env[key]] as const,
);
beforeEach(() => {
	Object.assign(process.env, testEnv);
});
afterEach(() => {
	for (const [key, value] of env)
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
});

function context(chatId: number) {
	const { ctx } = makeMockContext({
		chatId,
		chatType: "group",
		messageId: 91,
		photo: [{ file_id: "photo", width: 200, height: 200 }],
	});
	const input = telegramTurn(ctx, "[Image from Ada]", "Ada");
	const sent: OutgoingMessage[] = [];
	input.delivery.send = async (_, message) => {
		sent.push(message);
		return { messageId: 92 };
	};
	return { input, sent };
}

test("image reactions require an enabled valid rule, OpenAI and a capable human turn", () => {
	expect(parseBotRules({}).imageReactions).toBeUndefined();
	expect(
		parseBotRules({ imageReactions: { ...rule, format: undefined } })
			.imageReactions,
	).toEqual(rule);
	for (const bad of [
		{ style: " " },
		{ when: "" },
		{ cooldownMinutes: 0 },
		{ cooldownMinutes: "60" },
		{ format: "video" },
		{ useCharacter: "yes" },
	])
		expect(
			parseBotRules({ imageReactions: { ...rule, ...bad } }).imageReactions,
		).toBeUndefined();
	const { input } = context(-88501);
	expect(canSendImageReaction(input, rule)).toBe(true);
	expect(canSendImageReaction({ ...input, human: false }, rule)).toBe(false);
	expect(imageReactionsAvailable({ ...rule, enabled: false })).toBe(false);
	input.delivery.capabilities.animations = false;
	expect(canSendImageReaction(input, { ...rule, format: "gif" })).toBe(false);
	process.env.OPENAI_IMAGE_MODEL = "gpt-image-2";
	expect(imageReactionsAvailable({ ...rule, format: "gif" })).toBe(false);
	for (const provider of ["fal", "gemini"]) {
		process.env.IMAGE_PROVIDER = provider;
		expect(imageReactionsAvailable(rule)).toBe(false);
	}
	process.env.IMAGE_PROVIDER = "openai";
	delete process.env.OPENAI_API_KEY;
	expect(imageReactionsAvailable(rule)).toBe(false);
});

test("ten simultaneous requests reserve a single generation and share the saved cooldown across formats", async () => {
	const { input, sent } = context(-88502);
	const buffer = await loadSensory(input.chatId);
	buffer.allowPhotoRequest = true;
	await saveSensory(buffer);
	let calls = 0;
	const generate = async (format: string, scene: string, style: string) => {
		calls++;
		expect([format, scene, style]).toEqual(["image", "Slow clap", rule.style]);
		return Buffer.from("sample");
	};
	const attempts = await Promise.all(
		Array.from({ length: 10 }, () =>
			sendImageReaction(
				input,
				rule,
				{ scene: "Slow clap", self: false },
				generate,
			),
		),
	);
	expect(calls).toBe(1);
	expect(attempts.filter(Boolean)).toHaveLength(1);
	expect(sent).toMatchObject([{ kind: "image", quote: 91 }]);
	const saved = await loadSensory(input.chatId);
	expect(saved.allowPhotoRequest).toBe(true);
	expect(saved.lastImageDate).toBeUndefined();
	expect(saved.lastImageReactionAt).toBeNumber();
	const gif = { ...rule, format: "gif" as const };
	expect(canSendImageReaction(input, gif, saved.lastImageReactionAt)).toBe(
		false,
	);
	expect(
		await sendImageReaction(
			input,
			gif,
			{ scene: "wink", self: false },
			generate,
		),
	).toBeUndefined();
	expect(calls).toBe(1);
	expect(canSendImageReaction(context(-88503).input, gif)).toBe(true);
	saved.lastImageReactionAt = Date.now() - 31 * 60_000;
	await saveSensory(saved);
	expect(
		canSendImageReaction(
			{ ...input, timestamp: saved.lastImageReactionAt + 1000 },
			gif,
			saved.lastImageReactionAt,
		),
	).toBe(false);
	await sendImageReaction(
		input,
		gif,
		{ scene: "wink", self: false },
		async () => Buffer.from("sample"),
	);
	expect(sent[1]).toMatchObject({ kind: "animation", quote: 91 });
});

test("invalid or conflicting marker output is removed without triggering a reaction", () => {
	const marker = "[IMAGE_REACTION: wave]";
	for (const extra of [
		marker,
		"[IMAGE_REACTION_SELF: wink]",
		"[SILENCE]",
		"[IMAGE: lake]",
		"[REACT: 👍]",
		"[TTS]hey[/TTS]",
	]) {
		const plan = parseResponse(`${marker} ${extra}`, {
			allowImages: true,
			allowImageEdits: true,
			allowSpeech: true,
		});
		expect(plan.text).not.toContain("IMAGE_REACTION");
		expect(plan.imageReaction).toBeUndefined();
	}
});

test("a failed generation sends just the text alternative and does not retry the burst", async () => {
	const { input, sent } = context(-88504);
	const buffer = await loadSensory(input.chatId);
	let calls = 0;
	for (let i = 0; i < 2; i++)
		await sendResponse(
			{
				ctx: input,
				reactionRule: rule,
				buffer,
				responseText: "[IMAGE_REACTION: slow clap] Qué original.",
				isGroup: true,
				allowPhotoRequest: false,
				shouldGenImage: false,
			},
			{
				...defaultResponseDependencies,
				generateImageReaction: async () => {
					calls++;
					throw new Error("unavailable");
				},
			},
		);
	expect(calls).toBe(1);
	expect(sent).toMatchObject([
		{ kind: "text", text: "Qué original." },
		{ kind: "text", text: "Qué original." },
	]);
});

test("the OpenAI image API receives the style and only animated output sets GIF fields", async () => {
	const proc = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
 import {generateOpenAIImageReaction} from "./src/image/openai.ts";
 import {join} from "node:path";
 const calls=[];
 const base=join(process.env.MEMORY_DIR,"reaction-reference.png");
 await Bun.write(base, Buffer.from("89504e470d0a1a0a","hex"));
 globalThis.fetch=async(input,init)=>{
 const request=new Request(input,init);
 const body=request.url.endsWith("edits")?Object.fromEntries(await request.formData()):await request.json();
 calls.push({path:new URL(request.url).pathname,...body});
 return Response.json({data:[{b64_json:"R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"}]});
 };
 await generateOpenAIImageReaction("image","slow clap","watercolor");
 await generateOpenAIImageReaction("gif","slow clap","watercolor",base);
 console.log(JSON.stringify(calls));
 `,
		],
		{
			env: {
				...process.env,
				OPENAI_BASE_URL: "https://api.openai.com/v1",
				LOG_LEVEL: "error",
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect({ code, err }).toEqual({ code: 0, err: "" });
	const [image, gif] = JSON.parse(out);
	expect(image.path).toBe("/v1/images/generations");
	expect(image.output_format).toBeUndefined();
	expect(gif).toMatchObject({
		path: "/v1/images/edits",
		output_format: "gif",
		size: "512x512",
		frame_count: "9",
		frame_duration_ms: "200",
	});
	for (const call of [image, gif]) {
		expect(call.prompt).toContain("watercolor");
		expect(call.prompt).toContain("slow clap");
	}
});

const ffmpeg = Bun.which("ffmpeg");
test.skipIf(!ffmpeg)(
	"FFmpeg turns a short GIF into a chronological six-panel preview",
	async () => {
		if (!ffmpeg) return;
		const sample = Bun.spawnSync([
			ffmpeg,
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc=size=64x64:rate=10:duration=2",
			"-f",
			"gif",
			"pipe:1",
		]);
		const sheet = await animationSheet(ffmpeg, sample.stdout, 2);
		expect(await new Bun.Image(sheet).metadata()).toMatchObject({
			width: 960,
			height: 640,
			format: "jpeg",
		});
	},
);

test("a GIF document cannot borrow the original photo as a new or editable image", () => {
	const { ctx } = makeMockContext({
		document: { file_id: "animation", file_name: "tease.GIF" },
		replyToMessage: {
			message_id: 2,
			from: { id: 42 },
			photo: [{ file_id: "unrelated", width: 320, height: 200 }],
		},
	});
	expect(getMessageAnimation(ctx)?.file_id).toBe("animation");
	const turn = telegramTurn(ctx, "[GIF]", "Ada");
	expect(turn.botReplyImage).toBeUndefined();
	expect(turn.incomingImage).toBeUndefined();
	expect(turn.hasAttachment).toBe(true);
});

test("Telegram rejection permits text fallback but a lost receipt must not be retried", async () => {
	for (const rejected of [true, false]) {
		const { input } = context(rejected ? -88505 : -88506);
		const calls: string[] = [];
		input.delivery.send = async (_, message) => {
			calls.push(message.kind);
			if (message.kind === "animation")
				throw rejected
					? Object.assign(new Error("invalid animation"), { error_code: 400 })
					: new Error("receipt lost");
			return { messageId: 12 };
		};
		const attempt = sendResponse(
			{
				ctx: input,
				reactionRule: { ...rule, format: "gif" },
				buffer: await loadSensory(input.chatId),
				responseText: "[IMAGE_REACTION: slow clap] Qué original.",
				isGroup: true,
				allowPhotoRequest: false,
				shouldGenImage: false,
			},
			{
				...defaultResponseDependencies,
				generateImageReaction: async () => Buffer.from("sample"),
			},
		);
		if (rejected) expect((await attempt)?.cleanedText).toBe("Qué original.");
		else await expect(attempt).rejects.toThrow("receipt lost");
		expect(calls).toEqual(rejected ? ["animation", "text"] : ["animation"]);
	}
});

test("auto lets the model choose a reference for each visual reaction while fixed settings override it", async () => {
	const auto = { ...rule, useCharacter: "auto" as const };
	expect(parseBotRules({ imageReactions: auto }).imageReactions).toEqual(auto);
	expect(
		parseBotRules({ imageReactions: { ...rule, useCharacter: undefined } })
			.imageReactions?.useCharacter,
	).toBe(false);
	const base = spyOn(appearance, "getBaseImagePath").mockReturnValue(
		"base.png",
	);
	try {
		expect(imageReactionPrompt(auto)).toContain("[IMAGE_REACTION_SELF:");
		expect(imageReactionPrompt(auto)).toContain("[IMAGE_REACTION:");
		expect(imageReactionPrompt(rule)).not.toContain("IMAGE_REACTION_SELF");
		const references: (string | undefined)[] = [];
		let id = -88600;
		for (const format of ["image", "gif"] as const) {
			for (const [useCharacter, marker] of [
				["auto", "IMAGE_REACTION_SELF"],
				["auto", "IMAGE_REACTION"],
				[true, "IMAGE_REACTION"],
				[false, "IMAGE_REACTION_SELF"],
			] as const) {
				const { input, sent } = context(--id);
				const result = await sendResponse(
					{
						ctx: input,
						reactionRule: { ...rule, format, useCharacter },
						buffer: await loadSensory(id),
						responseText: `[${marker}: take a bow] Gracias.`,
						isGroup: true,
						shouldGenImage: false,
						allowPhotoRequest: false,
					},
					{
						...defaultResponseDependencies,
						generateImageReaction: async (
							_format,
							_scene,
							_style,
							reference,
						) => {
							references.push(reference);
							return Buffer.from("sample");
						},
					},
				);
				expect(sent.map((m) => m.kind)).toEqual([
					format === "gif" ? "animation" : "image",
				]);
				expect(result?.cleanedText).toContain("take a bow");
				expect(result?.cleanedText).not.toContain("IMAGE_REACTION");
			}
		}
		expect(references).toEqual([
			"base.png",
			undefined,
			"base.png",
			undefined,
			"base.png",
			undefined,
			"base.png",
			undefined,
		]);
		base.mockReturnValue(null);
		expect(imageReactionsAvailable(auto)).toBe(true);
		expect(imageReactionsAvailable({ ...rule, useCharacter: true })).toBe(
			false,
		);
		expect(imageReactionPrompt(auto)).not.toContain("IMAGE_REACTION_SELF");
	} finally {
		base.mockRestore();
	}
});
