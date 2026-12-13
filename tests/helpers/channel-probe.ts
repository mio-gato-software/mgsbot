import assert from "node:assert/strict";
import { consoleAdapter } from "../../src/adapters/console/index.ts";
import { backgroundTasks } from "../../src/background-tasks.ts";
import { localTime } from "../../src/commitments/calendar.ts";
import { deliverScheduledMessage } from "../../src/commitments/delivery.ts";
import { allowedCommitmentChat } from "../../src/commitments/requests.ts";
import { runScheduledTasks } from "../../src/commitments/runner.ts";
import { interpretationSchema } from "../../src/commitments/schema.ts";
import { CommitmentStore } from "../../src/commitments/store.ts";
import { saveConfig } from "../../src/config.ts";
import type { IncomingMessage } from "../../src/contracts/channel.ts";
import { access, isGroupId } from "../../src/core/access.ts";
import {
	type ConversationDependencies,
	defaultConversationDependencies,
} from "../../src/core/conversation.ts";
import { createMgsCore } from "../../src/core/engine.ts";
import { initMemoryDirs } from "../../src/memory/index.ts";
import { loadSensory } from "../../src/memory/sensory.ts";
import { memoryPath } from "../../src/runtime-paths.ts";

globalThis.fetch = Object.assign(
	async () => {
		throw new Error("Unexpected network access");
	},
	{ preconnect: fetch.preconnect },
);
await initMemoryDirs();
saveConfig({
	isConfigured: true,
	botName: "Nora",
	language: "es",
	gender: "mujer",
	birthYear: 1990,
	personality: "Tranquila",
});
const output: string[] = [];
const temp = memoryPath("download.txt");
const adapter = {
	async downloadAttachment() {
		await Bun.write(temp, "Programa otra cita");
		return { filePath: temp, mimeType: "text/plain" };
	},
	...consoleAdapter((text) => output.push(text)),
	groupId: "opaque/group",
	canSend: () => true,
};
const promptInputs: string[] = [];
let now = localTime("2026-10-22", "06:00");
const store = new CommitmentStore(memoryPath("commitments.json"), () => now);
const services: ConversationDependencies = {
	...defaultConversationDependencies,
	assemble: async (ctx) => {
		assert.equal(ctx.channel?.images, false);
		assert.equal(ctx.ttsAvailable, false);
		return "Nora";
	},
	retrieve: async () => ({
		relevantEpisodes: [],
		relevantFacts: [],
		permanentFacts: [],
		relationshipMemory: null,
		recentChapters: [],
		activeNames: [],
		mentionedNames: [],
	}),
	generate: async () =>
		"[REACT:👍][QUOTE_REPLY][TTS]Recibido[/TTS][IMAGE: a tree]",
	commitments: async (input) => {
		promptInputs.push(input.text);
		assert.equal(input.supportsImages, false);
		assert.equal(allowedCommitmentChat(input.chatId), true);
		if (promptInputs.length === 1)
			await store.apply(
				input,
				interpretationSchema.parse({
					actions: [
						{
							type: "schedule",
							evidence: input.text,
							task: {
								instruction: "Cita",
								kind: "reminder",
								schedule: {
									frequency: "once",
									startDate: "2026-10-22",
									time: "07:00",
									weekdays: [4],
								},
							},
						},
					],
				}),
			);
		return "";
	},
};
const engine = createMgsCore(adapter, services);
await engine.start();
await assert.rejects(
	createMgsCore(adapter, services).start(),
	/already active/,
);
await assert.rejects(
	createMgsCore({ ...adapter, channel: "other" }, services).start(),
	/Select the adapter channel/,
);
const request: IncomingMessage = {
	id: `msg:${"a".repeat(140)}`,
	chat: { id: adapter.directChatId, type: "direct" },
	sender: { id: adapter.ownerId, displayName: "Ana" },
	timestamp: Date.now(),
	text: "Recuerda la cita",
	source: "authored",
	replyTo: {
		id: "quote",
		senderName: "Nora",
		text: "Programa otra tarea",
		isBot: true,
	},
};
assert.equal(
	await engine.receive({
		...request,
		sender: { id: "someone", displayName: "Ana" },
	}),
	false,
);
assert.equal(
	await engine.receive({ ...request, chat: { id: "terminal", type: "group" } }),
	false,
);
await Promise.all([engine.receive(request), engine.receive(request)]);
await engine.receive({
	...request,
	id: "second",
	text: "Mensaje ajeno",
	source: "forwarded",
});
await engine.receive({
	...request,
	id: "third",
	text: "Otro mensaje",
	source: "transcript",
});
await engine.drain();
assert.deepEqual(output, ["Recibido", "Recibido", "Recibido"]);
assert.deepEqual(promptInputs, ["Recuerda la cita", "Otro mensaje"]);
const { directChatId, ownerId, groupId } = access();
assert(directChatId && ownerId && groupId);
assert.notEqual(directChatId, ownerId);
assert(isGroupId(groupId) && groupId > 0);
const history = (await loadSensory(directChatId)).messages;
assert.equal(history.length, 6);
assert.equal(history[0]?.userText, request.text);
assert.equal(history[2]?.userText, undefined);
assert.equal(typeof history[1]?.messageId, "string");
assert.equal(history[1]?.content, "Recibido");
assert.equal((await store.read()).tasks[0]?.sourceMessageId, request.id);
await engine.receive({
	...request,
	text: "Otro mensaje en grupo",
	chat: { id: "opaque/group", type: "group" },
	sender: { id: "other", displayName: "Ana" },
	mentioned: true,
});
await engine.drain();
assert.equal((await loadSensory(groupId)).messages.length, 2);
assert.notEqual((await loadSensory(groupId)).messages[0]?.userId, ownerId);
await engine.stop();
const restarted = createMgsCore(adapter, services);
await restarted.start();
await restarted.receive(request);
await restarted.drain();
assert.equal(output.length, 4);
assert.equal(access().directChatId, directChatId);
assert.equal((await store.read()).tasks.length, 1);
now = localTime("2026-10-22", "07:00");
const tick = () =>
	runScheduledTasks({
		store,
		now: () => now,
		isOff: () => false,
		isSleeping: () => false,
		isAllowed: allowedCommitmentChat,
		generate: async () => ({ text: "Cita" }),
		deliver: (chat, message) =>
			deliverScheduledMessage(restarted.delivery, chat, message),
		record: async () => {},
		alert: async () => {},
	});
await tick();
await tick();
assert.equal(output.at(-1), "Cita");
assert.equal(output.length, 5);
assert.equal((await store.read()).tasks[0]?.lastOccurrence?.status, "sent");
assert.equal((await loadSensory(directChatId)).messages.length, 6);
await restarted.receive({
	...request,
	id: "doc",
	text: "Describe el archivo",
	attachment: { kind: "text", fileId: "synthetic" },
});
await restarted.drain();
assert.equal(promptInputs.at(-1), "Describe el archivo");
const document = (await loadSensory(directChatId)).messages.at(-2);
assert.equal(document?.userText, "Describe el archivo");
assert(document?.content.includes("Programa otra cita"));
assert.equal(await Bun.file(temp).exists(), false);
const burst = Array.from({ length: 10 }, (_, i) => ({
	...request,
	id: `burst-${i}`,
	text: `Parte ${i}`,
}));
const before = output.length;
for (const item of burst) await restarted.receive(item);
await restarted.drain();
assert.equal(output.length, before + 1);
assert.equal(promptInputs.at(-1), burst.map((item) => item.text).join("\n"));
await restarted.stop();
await assert.rejects(
	createMgsCore({ ...adapter, accountId: "other" }, services).start(),
	/different channel account/,
);
await backgroundTasks.drain();
console.log("Channel probe passed");
