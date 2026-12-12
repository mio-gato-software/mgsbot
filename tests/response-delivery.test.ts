import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseResponse } from "../src/response-plan.ts";
import {
	defaultResponseDependencies,
	type SendResponseOptions,
	sendResponse,
} from "./helpers/telegram-delivery.ts";
import { makeMockContext } from "./helpers/telegram-mock.ts";

function options(text: string): SendResponseOptions {
	return {
		ctx: makeMockContext().ctx,
		responseText: text,
		shouldGenImage: false,
		allowPhotoRequest: false,
		isGroup: false,
		buffer: {
			chatId: 820001,
			messages: [],
			lastActivity: Date.now(),
			messageCountSincePromotion: 0,
		},
	};
}
test("combined markers produce a delivery plan without exposing markers", () => {
	const plan = parseResponse(
		"[QUOTE_REPLY][REACT:🔥][IMAGE:cat] Mira [TTS]hola[/TTS]",
		{ allowImages: true, allowImageEdits: false, allowSpeech: true },
	);
	expect(plan).toEqual({
		quoteReplyRequested: true,
		reaction: "🔥",
		image: { prompt: "cat", self: false },
		text: "Mira hola",
		textOutsideSpeech: "Mira",
		speech: "hola",
	});
});
test("formatting errors fall back to plain text, transport errors do not", async () => {
	const input = options("*malformed");
	let calls = 0;
	input.ctx.reply = async () => {
		calls++;
		if (calls === 1) throw new Error("Bad Request: can't parse entities");
		return {} as never;
	};
	expect((await sendResponse(input))?.sent).toBe(true);
	expect(calls).toBe(2);
});
test("long replies split into valid-sized parts without losing text", async () => {
	const text = `${"x".repeat(3999)}🙂${"y".repeat(4100)}`;
	const { ctx, spies } = makeMockContext();
	await sendResponse({ ...options(text), ctx });
	expect(spies.replies.map((reply) => reply.text).join("")).toBe(text);
	expect(spies.replies.every((reply) => reply.text.length <= 4000)).toBe(true);
});
test("speech plus surrounding text delivers both and removes its temporary file", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mgs-voice-test-"));
	const file = join(dir, "voice.ogg");
	try {
		await writeFile(file, "fake audio");
		const { ctx, spies } = makeMockContext();
		let voices = 0;
		ctx.replyWithVoice = async () => {
			voices++;
			return {} as never;
		};
		const result = await sendResponse(
			{ ...options("Nota [TTS]hola[/TTS]"), ctx },
			{ ...defaultResponseDependencies, textToSpeech: async () => file },
		);
		expect(voices).toBe(1);
		expect(spies.replies.map((reply) => reply.text)).toEqual(["Nota"]);
		expect(result?.cleanedText).toBe("Nota hola");
		await expect(stat(file)).rejects.toThrow();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
test("failed voice delivery cleans up its file and propagates a failed fallback", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mgs-voice-test-"));
	const file = join(dir, "voice.ogg");
	try {
		await writeFile(file, "audio");
		const input = options("[TTS]hola[/TTS]");
		input.ctx.replyWithVoice = async () => {
			throw new Error("voice failed");
		};
		input.ctx.reply = async () => {
			throw new Error("text failed");
		};
		await expect(
			sendResponse(input, {
				...defaultResponseDependencies,
				textToSpeech: async () => file,
			}),
		).rejects.toThrow("text failed");
		await expect(stat(file)).rejects.toThrow();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
test("an image-only reply counts as delivery and carries a memory description", async () => {
	const input = {
		...options("[IMAGE_EDIT: add a hat]"),
		userImagePath: "fixture.png",
	};
	let photos = 0;
	input.ctx.replyWithPhoto = async () => {
		photos++;
		return {} as never;
	};
	const result = await sendResponse(input, {
		...defaultResponseDependencies,
		editImage: async () => Buffer.from("fake image"),
	});
	expect(photos).toBe(1);
	expect(result?.sent).toBe(true);
	expect(result?.cleanedText).toContain("add a hat");
});

for (const [marker, userImagePath, expected] of [
	["IMAGE_SELF", "recent-food.png", "character"],
	["IMAGE_SELF", undefined, "character"],
	["IMAGE", "recent-food.png", "new"],
	["IMAGE_EDIT", "recent-food.png", "edit"],
	["IMAGE_EDIT", undefined, "none"],
] as const) {
	test(`${marker} with ${userImagePath ? "a recent image" : "no user image"} uses the model-selected reference`, async () => {
		const input = {
			...options(`[${marker}: winter scene]`),
			userImagePath,
			shouldGenImage: true,
		};
		const calls: Array<{ action: string; reference?: string }> = [];
		input.ctx.replyWithPhoto = async () => ({}) as never;
		input.buffer.chatId = 820010;
		await sendResponse(input, {
			...defaultResponseDependencies,
			baseImage: () => "character-reference.jpg",
			fullAccess: () => true,
			generateImage: async (_prompt, reference) => {
				calls.push({ action: "generate", reference });
				return Buffer.from("generated image");
			},
			editImage: async (_prompt, reference) => {
				calls.push({ action: "edit", reference });
				return Buffer.from("edited image");
			},
		});
		expect(calls).toEqual(
			expected === "none"
				? []
				: [
						{
							action: expected === "edit" ? "edit" : "generate",
							reference:
								expected === "character"
									? "character-reference.jpg"
									: expected === "edit"
										? "recent-food.png"
										: undefined,
						},
					],
		);
	});
}

test("a self image without a character reference never substitutes a user photo or an invented identity", async () => {
	const calls: string[] = [];
	await sendResponse(
		{
			...options("[IMAGE_SELF: winter scene]"),
			shouldGenImage: true,
			userImagePath: "food.png",
		},
		{
			...defaultResponseDependencies,
			baseImage: () => null,
			fullAccess: () => true,
			generateImage: async () => {
				calls.push("generate");
				return Buffer.from("image");
			},
			editImage: async () => {
				calls.push("edit");
				return Buffer.from("image");
			},
		},
	);
	expect(calls).toEqual([]);
});

test("explicit edit markers are parsed and stripped even when image delivery is disabled", () => {
	expect(
		parseResponse("Aquí [IMAGE_EDIT: add a hat]", {
			allowImages: false,
			allowImageEdits: true,
			allowSpeech: false,
		}).image,
	).toEqual({ prompt: "add a hat", self: false, edit: true });
	expect(
		parseResponse("Aquí [IMAGE_EDIT: add a hat]", {
			allowImages: true,
			allowImageEdits: false,
			allowSpeech: false,
		}),
	).toMatchObject({ text: "Aquí", image: undefined });
});

test("manual image-only delivery suppresses short and long captions while retaining report history", async () => {
	for (const text of ["Report", "report ".repeat(300)]) {
		const input = options(text);
		let photos = 0;
		input.ctx.replyWithPhoto = async (_photo, config) => {
			photos++;
			expect(config?.caption).toBeUndefined();
			return {} as never;
		};
		input.ctx.reply = async () => {
			throw Error("Unexpected accompanying message");
		};
		const result = await sendResponse({
			...input,
			preparedImage: Buffer.from("report"),
			preparedImageOnly: true,
		});
		expect(result?.cleanedText).toBe(text.trim());
		expect(photos).toBe(1);
	}
});

test("a user image permits an edit without authorizing a new character photo", async () => {
	const calls: string[] = [];
	const deps = {
		...defaultResponseDependencies,
		baseImage: () => "character.jpg",
		fullAccess: () => false,
		generateImage: async () => {
			calls.push("generate");
			return Buffer.from("unused");
		},
		editImage: async (_prompt: string, reference: string) => {
			calls.push(reference);
			return Buffer.from("edited");
		},
	};
	for (const marker of ["IMAGE_SELF", "IMAGE", "IMAGE_EDIT"]) {
		const input = {
			...options(`Aquí [${marker}: garden]`),
			userImagePath: "user.jpg",
		};
		input.ctx.replyWithPhoto = async () => ({}) as never;
		await sendResponse(input, deps);
	}
	expect(calls).toEqual(["user.jpg"]);
});

test("a confirmed captioned selfie survives a later text failure and is the visual reference for another take", async () => {
	const { loadSensory } = await import("../src/memory/sensory.ts");
	const input = options(
		`${"caption ".repeat(200)}[IMAGE_SELF: on the balcony]`,
	);
	input.buffer.chatId = 820110;
	input.allowPhotoRequest = true;
	input.ctx.replyWithPhoto = async () =>
		({
			message_id: 5,
			date: 12345,
			photo: [{ file_id: "small" }, { file_id: "original" }],
		}) as never;
	input.ctx.reply = async () => {
		throw Error("text failed");
	};
	const deps = {
		...defaultResponseDependencies,
		baseImage: () => "identity.jpg",
		generateImage: async () => Buffer.from("selfie"),
	};
	await expect(sendResponse(input, deps)).rejects.toThrow("text failed");
	const saved = await loadSensory(input.buffer.chatId);
	expect(saved.lastSelfie?.fileId).toBe("original");
	expect(saved.allowPhotoRequest).toBe(false);
	const dir = await mkdtemp(join(tmpdir(), "selfie-retake-"));
	const path = join(dir, "original.jpg");
	try {
		const next = {
			...input,
			ctx: makeMockContext({ messageId: 6 }).ctx,
			buffer: saved,
			lastSelfie: saved.lastSelfie,
			userImagePath: "unrelated.jpg",
			responseText: "Aquí va [SELFIE_RETAKE: side profile]",
		};
		next.ctx.replyWithPhoto = async () =>
			({
				message_id: 7,
				date: 12346,
				photo: [{ file_id: "profile" }],
			}) as never;
		const calls: string[] = [];
		const services = {
			...deps,
			generateImage: async () => {
				throw Error("Unexpected fresh image");
			},
			downloadImage: async (
				_port: import("../src/contracts/messaging.ts").MessagingPort,
				fileId: string,
			) => {
				calls.push(fileId);
				await writeFile(path, "original");
				return { filePath: path, mimeType: "image/jpeg" };
			},
			editImage: async (prompt: string, reference: string) => {
				calls.push(reference);
				expect(prompt).toContain("exact outfit, location");
				expect(prompt).toContain("side profile");
				return Buffer.from("second take");
			},
		};
		await sendResponse({ ...next, allowPhotoRequest: false }, services);
		expect(calls).toBeEmpty();
		const result = await sendResponse(next, services);
		expect(result?.cleanedText).toContain("Aquí va");
		expect(calls).toEqual(["original", path]);
		expect((await loadSensory(input.buffer.chatId)).lastSelfie?.fileId).toBe(
			"profile",
		);
		await expect(stat(path)).rejects.toThrow();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
