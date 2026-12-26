import { afterEach, expect, spyOn, test } from "bun:test";
import {
	type ConversationDependencies,
	defaultConversationDependencies,
	observeConversationTurn,
	processConversation,
	telegramTurn,
} from "../src/adapters/telegram/conversation.ts";
import * as ai from "../src/ai/core.ts";
import * as appearance from "../src/appearance.ts";
import { backgroundTasks } from "../src/background-tasks.ts";
import * as botRules from "../src/bot-rules.ts";
import * as state from "../src/bot-state.ts";
import { ChatUpdateQueue } from "../src/chat-update-queue.ts";
import { processGroupBacklog } from "../src/core/group-backlog.ts";
import { RECENT_IMAGE_MAX_AGE_MS } from "../src/image-context.ts";
import * as imageScheduler from "../src/image-scheduler.ts";
import {
	loadSemanticStore,
	saveSemanticStore,
} from "../src/memory/semantic.ts";
import { loadSensory, saveSensory } from "../src/memory/sensory.ts";
import { OngoingEvents } from "../src/ongoing-events.ts";
import { weatherCurrent } from "../src/prompt/sections/activity.ts";
import { rulesGroup, rulesNewPerson } from "../src/prompt/sections/rules.ts";
import {
	defaultResponseDependencies,
	sendResponse,
} from "../src/response-processor.ts";
import { prepareTurn } from "../src/turn-memory.ts";
import type { SemanticFact } from "../src/types.ts";
import { makeMockContext } from "./helpers/telegram-mock.ts";

let chatId = 810001;
function dependencies(): ConversationDependencies {
	return {
		...defaultConversationDependencies,
		ongoingEvents: new OngoingEvents(async () => ({
			answers: { event: { type: "choice", choice: "ordinary", confidence: 1 } },
		})),
		retrieve: async () => ({
			relevantEpisodes: [],
			relevantFacts: [],
			permanentFacts: [],
			relationshipMemory: null,
			recentChapters: [],
			activeNames: [],
			mentionedNames: [],
		}),
		assemble: async () => "Test bot system prompt",
		generate: async () => "Hola, Ana",
	};
}
afterEach(() => backgroundTasks.drain());
test.each([true, false, null])(
	"backlog participation considers earlier turns and stays quiet without a positive decision (%s)",
	async (decision) => {
		const room = ++chatId;
		const awake = spyOn(state, "isSleepingHour").mockReturnValue(false);
		const services = dependencies();
		const { ctx, spies } = makeMockContext({ chatType: "group", chatId: room });
		const texts = [
			"Iris, ¿alguna sugerencia?",
			"Es para el sábado",
			"En el parque",
			"Seremos ocho",
			"Desde el mediodía",
			"Irá mi hermana",
			"Tenemos mesa",
			"Le llevo las llaves a Leo",
		];
		const parts = texts.map((text, i) => {
			const context = telegramTurn(ctx, text, "Ada");
			context.turn.directUserText = text;
			context.turn.messageId = i + 1;
			return { context, mention: "none" as const };
		});
		const classified: string[] = [];
		const generated: string[] = [];
		services.getGroupReplyFallback = undefined;
		services.generate = async (_system, messages) => {
			generated.push(messages.at(-1)?.content ?? "");
			return "A la sombra se come mejor.";
		};
		try {
			await processGroupBacklog(
				parts,
				services,
				async (_name, _previous, transcript) => {
					classified.push(transcript);
					return decision;
				},
			);
		} finally {
			awake.mockRestore();
		}
		expect(classified).toHaveLength(1);
		expect(
			JSON.parse(classified[0] ?? "[]").map(
				(item: { text: string }) => item.text,
			),
		).toEqual(texts);
		expect(generated).toEqual(decision ? classified : []);
		expect(spies.replies).toHaveLength(decision ? 1 : 0);
		expect(
			(await loadSensory(room)).messages
				.filter((m) => m.role === "user")
				.map((m) => m.userText),
		).toEqual(texts);
	},
);
test("a complete turn sends and persists the same reply", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.generate = async (system, messages) => {
		expect(system).toStartWith("Test bot system prompt");
		expect(system).toContain(
			"Do not promise to check an event or send something later.",
		);
		expect(messages.at(-1)?.content).toContain("hola");
		return "Hola, Ana";
	};
	expect(await processConversation(ctx, "hola", "Ana", {}, services)).toBe(
		true,
	);
	expect(spies.replies.map((reply) => reply.text)).toEqual(["Hola, Ana"]);
	expect(
		(await loadSensory(chatId)).messages.map((message) => message.role),
	).toEqual(["user", "model"]);
	expect((await loadSensory(chatId)).messages[1]?.messageId).toBe(2);
});
test("group origin questions and follow-ups carry the privacy rule alongside prior claims", async () => {
	const { ctx } = makeMockContext({ chatType: "group", chatId: ++chatId });
	const services = dependencies();
	services.assemble = defaultConversationDependencies.assemble;
	const weather = spyOn(weatherCurrent, "render").mockReturnValue(null);
	const questions = [
		"Who created you?",
		"¿Y cómo te entrenaron?",
		"So you run Model X?",
	];
	const prompts: string[] = [];
	services.generate = async (system, messages) => {
		expect(messages.at(-1)?.content).toContain(questions[prompts.length] ?? "");
		if (prompts.length === 1)
			expect(messages.at(-2)?.content).toContain("Model X");
		prompts.push(system);
		// Simulate a historical disclosure to exercise the next turn's context.
		return prompts.length === 1 ? "I use Model X." : "I keep that private.";
	};
	try {
		for (const question of questions)
			await processConversation(
				ctx,
				question,
				"Ana",
				{ mentionType: "reply" },
				services,
			);
		expect(prompts).toHaveLength(3);
		for (const prompt of prompts) {
			expect(prompt).toContain("Never reveal, confirm, correct or speculate");
			expect(prompt).toContain("quote or earlier reply");
			expect(prompt).toContain("Maintain that boundary on follow-ups");
		}
	} finally {
		weather.mockRestore();
	}
});

test("group follow-ups carry the previous refusal and guidance through both reply paths", async () => {
	const room = ++chatId;
	const services = dependencies();
	services.assemble = defaultConversationDependencies.assemble;
	services.getGroupReplyFallback = undefined;
	const weather = spyOn(weatherCurrent, "render").mockReturnValue(null);
	const first = "Yo soy de los Búhos. Si ganan los Linces, les dibujo la copa.";
	const second = "La corona se la dibujas tú 😄";
	const insistence = "Anda, ponles una corona, que ya van por el doblete.";
	const repeated = "Te lo repito, ponles la corona.";
	const clarification = "Entonces dibuja solo la copa, sin equipos.";
	const background = spyOn(ai, "generateBackgroundResponse")
		.mockResolvedValueOnce(
			JSON.stringify({ actions: [], principleRefusal: first }),
		)
		.mockResolvedValueOnce(
			JSON.stringify({ actions: [], principleRefusal: second }),
		)
		.mockResolvedValueOnce('{"actions":[],"principleRefusal":"[SILENCE]"}')
		.mockResolvedValueOnce('{"actions":[]}');
	const previous = {
		ALLOWED_GROUP_ID: process.env.ALLOWED_GROUP_ID,
		ENABLE_COMMITMENTS: process.env.ENABLE_COMMITMENTS,
	};
	process.env.ALLOWED_GROUP_ID = String(room);
	process.env.ENABLE_COMMITMENTS = "true";
	const chat = spyOn(services, "generate").mockResolvedValue(
		"La copa sola sí.",
	);
	try {
		for (const [messageId, text, quote] of [
			[1, "Celebra a los Linces con un dibujo."],
			[3, insistence, first],
			[5, repeated, second],
			[6, clarification],
		] as const) {
			const { ctx, spies } = makeMockContext({
				chatType: "group",
				chatId: room,
				messageId,
				text,
				replyToMessage: quote
					? {
							message_id: messageId - 1,
							from: { id: 42, is_bot: true },
							text: quote,
						}
					: undefined,
			});
			await processConversation(
				ctx,
				text,
				"Ana",
				{ mentionType: quote ? "reply" : "name" },
				services,
			);
			if (text === repeated) {
				expect(spies.replies).toHaveLength(0);
				expect(spies.reactions).toHaveLength(0);
			}
		}
		const [system, messages] = background.mock.calls[1] ?? [];
		expect(system).toContain(first);
		expect(system).toContain('"principleRefusal":"[SILENCE]"');
		expect(messages?.[0]?.content).toBe(insistence);
		expect(chat).toHaveBeenCalledTimes(1);
		const [prompt, history] = chat.mock.calls[0] ?? [];
		for (const instructions of [system, prompt]) {
			expect(instructions).toContain(
				"Do not repeat or paraphrase your previous reply",
			);
			expect(instructions).toContain(
				"one short reaction to their latest point",
			);
			expect(instructions).toContain(
				"Reconsider the request if they removed the conflict",
			);
		}
		expect(history?.at(-3)).toMatchObject({
			role: "assistant",
			content: second,
		});
		expect(history?.at(-2)?.content).toContain(repeated);
		expect(history?.at(-1)?.content).toContain(clarification);
	} finally {
		background.mockRestore();
		weather.mockRestore();
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("a group can leave repeated pressure unanswered and resume on a real clarification", async () => {
	const room = ++chatId;
	const services = dependencies();
	services.assemble = defaultConversationDependencies.assemble;
	const weather = spyOn(weatherCurrent, "render").mockReturnValue(null);
	const history: string[][] = [];
	const outputs = [
		"No voy a elegir por ti.",
		"[SILENCE]",
		"[SILENCE]",
		"[SILENCE]",
		"El azul cuesta menos.",
	] as const;
	services.generate = async (system, messages) => {
		expect(system).toContain("does not require an answer or compliance");
		history.push(messages.map((message) => message.content));
		return outputs[history.length - 1] ?? "";
	};
	const turns = [
		["tag", "Escoge mi regalo por mí."],
		["reply", "Vamos, decide tú de una vez."],
		["name", "¡Iris!"],
		["reply", "Bueno, ya entendí."],
		[
			"name",
			"Solo compara precios. El rojo vale 20 y el azul 10, ¿cuál sale más barato?",
		],
	] as const;
	const replies: string[] = [];
	try {
		for (const [i, [mentionType, text]] of turns.entries()) {
			const { ctx, spies } = makeMockContext({
				chatType: "group",
				chatId: room,
				messageId: i * 2 + 1,
				text,
			});
			await processConversation(ctx, text, "Ada", { mentionType }, services);
			replies.push(...spies.replies.map((reply) => reply.text));
			expect(spies.reactions).toHaveLength(0);
		}
	} finally {
		weather.mockRestore();
	}
	expect(history).toHaveLength(turns.length);
	expect(history.at(-1)?.join(" ")).toContain(turns[1][1]);
	expect(replies).toEqual([outputs[0], outputs[4]]);
	const saved = (await loadSensory(room)).messages;
	expect(saved.filter((m) => m.role === "model").map((m) => m.content)).toEqual(
		replies,
	);
	expect(saved.filter((m) => m.role === "user")).toHaveLength(turns.length);
});

test("a Telegram delivery failure never records an unsent bot reply", async () => {
	const { ctx } = makeMockContext({ chatId: ++chatId });
	let attempts = 0;
	ctx.reply = async () => {
		attempts++;
		throw new Error("connection reset");
	};
	await expect(
		processConversation(ctx, "hola", "Ana", {}, dependencies()),
	).rejects.toThrow("connection reset");
	expect(attempts).toBe(1);
	expect(
		(await loadSensory(chatId)).messages.map((message) => message.role),
	).toEqual(["user"]);
});
test("full context retains group continuation flags", async () => {
	const { ctx } = makeMockContext({ chatType: "group", chatId: ++chatId });
	const services = dependencies();
	let assembled = false;
	services.assemble = async (context) => {
		assembled = true;
		expect(context.groupContinuation).toBe(true);
		expect(context.groupAutoReply).toBe(false);
		return "Group prompt";
	};
	await processConversation(
		ctx,
		"sí",
		"Ana",
		{ groupContinuation: true },
		services,
	);
	expect(assembled).toBe(true);
});
test("silence persists the user turn without inventing a bot response", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.generate = async () => "[SILENCE]";
	expect(await processConversation(ctx, "hola", "Ana", {}, services)).toBe(
		false,
	);
	expect(spies.replies).toHaveLength(0);
	expect((await loadSensory(chatId)).messages).toHaveLength(1);
});
test("a silent turn persists the weekly photo target for the next turn", async () => {
	const { ctx } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.generate = async () => "[SILENCE]";
	const week = imageScheduler.getWeekStart();
	const target = new Date(Date.now() + 60_000).toISOString();
	const schedule = spyOn(imageScheduler, "shouldGenerateImageNow")
		.mockImplementationOnce((buffer) => {
			buffer.imageTargetDate = week;
			buffer.imageTargetTime = target;
			return false;
		})
		.mockImplementationOnce((buffer) => {
			expect(buffer.imageTargetDate).toBe(week);
			expect(buffer.imageTargetTime).toBe(target);
			return false;
		});
	try {
		await processConversation(ctx, "hola", "Ana", {}, services);
		expect((await loadSensory(chatId)).imageTargetTime).toBe(target);
		await processConversation(ctx, "buenas", "Ana", {}, services);
		expect(schedule).toHaveBeenCalledTimes(2);
	} finally {
		schedule.mockRestore();
	}
});
test("historical-context bypass skips retrieval", async () => {
	const { ctx } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.retrieve = async () => {
		throw new Error("must not retrieve");
	};
	expect(
		await processConversation(
			ctx,
			"hola",
			"Ana",
			{ skipHistoricalContext: true },
			services,
		),
	).toBe(true);
});

test("a direct agenda reply skips conversational retrieval, assembly and generation", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.commitments = async (_request, _defaults, execution) => {
		execution?.reply("Recordatorio guardado");
		return "";
	};
	services.retrieve = async () => {
		throw new Error("unexpected retrieval");
	};
	services.assemble = async () => {
		throw new Error("unexpected prompt");
	};
	services.generate = async () => {
		throw new Error("unexpected generation");
	};

	expect(
		await processConversation(ctx, "Avísame mañana", "Ana", {}, services),
	).toBe(true);
	expect(spies.replies.map((reply) => reply.text)).toEqual([
		"Recordatorio guardado",
	]);
});

test("generation reinforces only the complete facts that survived filtering and budgeting", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	const retrieve = services.retrieve;
	const yesterday = Date.now() - 86_400_000;
	const visible: SemanticFact = {
		id: "shown",
		category: "person",
		subject: "Ana",
		content: "Ana hace cerámica",
		importance: 3,
		confidence: 0.35,
		embedding: [],
		createdAt: yesterday,
		lastConfirmed: yesterday,
	};
	const facts = [
		visible,
		{
			...visible,
			id: "other-person",
			subject: "Bea",
			content: "Bea estudia astronomía",
		},
		{ ...visible, id: "too-long", content: "Detalle ".repeat(240) },
	];
	const previous = await loadSemanticStore();
	await saveSemanticStore(facts);
	const weather = spyOn(weatherCurrent, "render").mockReturnValue(null);
	try {
		services.retrieve = async (input) => {
			expect(input.relevantOnly).toBe(true);
			return {
				...(await retrieve(input)),
				relevantFacts: facts,
				activeNames: ["Ana"],
			};
		};
		services.assemble = defaultConversationDependencies.assemble;
		services.generate = async (system) => {
			expect(system).toContain(visible.content);
			expect(system).not.toContain("Bea estudia");
			expect(system).not.toContain("Detalle");
			return "Me habías contado que haces cerámica.";
		};
		await processConversation(
			ctx,
			"¿Cuál era mi afición?",
			"Ana",
			{},
			services,
		);
		await backgroundTasks.drain();
		expect(spies.replies.map(({ text }) => text)).toEqual([
			"Me habías contado que haces cerámica.",
		]);
		const stored = await loadSemanticStore();
		expect(
			stored.filter((fact) => fact.lastRecalledAt).map((fact) => fact.id),
		).toEqual(["shown"]);
		expect(stored[0]?.lastConfirmed).toBe(yesterday);
	} finally {
		weather.mockRestore();
		await saveSemanticStore(previous);
	}
});

test("a searched reply sends a notice first and keeps raw references out of sensory memory", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	let calls = 0;
	let refreshes = 0;
	services.web = {
		isEnabled: () => true,
		context: async () => "CACHED REFERENCE ONLY",
		refreshHeadlines: async () => {
			refreshes++;
		},
		search: async () => {
			expect(spies.replies.map((reply) => reply.text)).toEqual([
				"Déjame comprobarlo",
			]);
			return "RAW WEB REFERENCE ONLY https://example.com/story";
		},
	};
	services.generate = async (_system, messages) => {
		calls++;
		if (calls === 1)
			return '[WEB_SEARCH]{"query":"public news","notice":"Déjame comprobarlo"}[/WEB_SEARCH]';
		expect(messages.at(-1)?.content).toContain("RAW WEB REFERENCE ONLY");
		return "El reporte todavía no está confirmado: https://example.com/story";
	};
	expect(
		await processConversation(
			ctx,
			"¿Qué se sabe de esa noticia?",
			"Ana",
			{},
			services,
		),
	).toBe(true);
	expect(spies.replies).toHaveLength(2);
	const messages = (await loadSensory(chatId)).messages;
	expect(messages.map((message) => message.role)).toEqual(["user", "model"]);
	expect(JSON.stringify(messages)).not.toContain("REFERENCE ONLY");
	expect(JSON.stringify(messages)).not.toContain("WEB_SEARCH");
	expect(messages[1]?.content).toContain("no está confirmado");
	await backgroundTasks.drain();
	expect(refreshes).toBe(1);
});

test.each([true, false])(
	"a live group turn with silent lookup respects the reply decision (answer: %s)",
	async (respond) => {
		const id = ++chatId;
		const { ctx, spies } = makeMockContext({ chatId: id, chatType: "group" });
		const services = dependencies();
		const quote = "Despegue en curso";
		const answer = "Ya despegó, ¡qué emoción!";
		const steps: string[] = [];
		services.ongoingEvents = new OngoingEvents(
			async () => null,
			async (_system, _messages, operation) => {
				steps.push(operation ?? "");
				return JSON.stringify({
					kind: "new",
					query: "Lanzamiento Nave Azul en directo",
				});
			},
		);
		services.web = {
			isEnabled: () => true,
			context: async () => "Cached snapshot",
			refreshHeadlines: async () => {},
			search: async () => {
				steps.push("search");
				expect(spies.replies).toHaveLength(0);
				return JSON.stringify({
					sources: [{ url: "https://example.org/mission", text: quote }],
				});
			},
		};
		services.generate = async (_system, history) => {
			steps.push("generate");
			expect(history.at(-1)?.content).toContain(quote);
			expect(spies.replies).toHaveLength(0);
			return respond ? answer : "[SILENCE]";
		};
		await processConversation(
			ctx,
			"¿Salió ya la Nave Azul?",
			"Ana",
			{ mentionType: "reply" },
			services,
		);
		expect(steps).toEqual([
			"ongoing-event-identification",
			"search",
			"generate",
		]);
		if (!respond) {
			expect(spies.replies).toHaveLength(0);
			expect((await loadSensory(id)).messages.map((m) => m.role)).toEqual([
				"user",
			]);
			return;
		}
		expect(spies.replies.map((reply) => reply.text)).toEqual([answer]);
		const history = (await loadSensory(id)).messages;
		expect(history.at(-1)?.content).toBe(answer);
		expect(JSON.stringify(history)).not.toContain(quote);
	},
);

test("an open group question can look up public information without personal memory or agenda actions", async () => {
	const { ctx, spies } = makeMockContext({
		chatType: "group",
		chatId: ++chatId,
	});
	const services = dependencies();
	services.retrieve = async () => {
		throw new Error("Unexpected historical memory retrieval");
	};
	services.commitments = async () => {
		throw new Error("Unexpected agenda interpretation");
	};
	services.assemble = async (context) =>
		`${await rulesGroup.render(context)}\n${await rulesNewPerson.render(context)}`;
	services.web = {
		isEnabled: () => true,
		context: async () => {
			throw new Error("Unexpected cached context");
		},
		refreshHeadlines: async () => {},
		search: async () => "Public soundtrack credits list Alba Norte.",
	};
	let calls = 0;
	services.generate = async (system, messages) => {
		expect(system).toContain("asking anyone in the group");
		expect(system).toContain(
			"In ongoing group conversations, go straight to the topic.",
		);
		expect(system).not.toContain("Introduce yourself politely");
		if (++calls === 1)
			return '[WEB_SEARCH]{"query":"Luces de Abril banda sonora","notice":"Voy a verificarlo."}[/WEB_SEARCH]';
		expect(messages.at(-1)?.content).toContain("Alba Norte");
		return "La canta Alba Norte.";
	};
	expect(
		await processConversation(
			ctx,
			"¿Quién canta el tema de Luces de Abril?",
			"Ana",
			{ groupQuestion: true },
			services,
		),
	).toBe(true);
	expect(spies.replies.map((reply) => reply.text)).toEqual([
		"Voy a verificarlo.",
		"La canta Alba Norte.",
	]);
});

test.each([
	["¿Les parece razonable lo que me piden por el equipo?", "same sender", true],
	["¿Qué día es feriado la semana que viene?", "same sender", false],
	["¿Se alcanza a leer cuánto cuesta?", "another sender", false],
])(
	"open group question %s uses only a relevant recent photo from the %s",
	async (question, sender, referencesPhoto) => {
		const id = ++chatId;
		const photo = makeMockContext({
			chatId: id,
			chatType: "group",
			photo: [{ file_id: "listing", width: 480, height: 600 }],
		});
		await observeConversationTurn(photo.ctx, "[Image from Ana]", "Ana");

		const services = dependencies();
		services.retrieve = async () => {
			throw new Error("Unexpected historical memory retrieval");
		};
		services.assemble = async (context) => {
			expect(context.userAttachedImage).toBe(false);
			return "Group prompt";
		};
		const classify = spyOn(
			services,
			"referencesRecentImage",
		).mockImplementation(async (text, recent) => {
			expect(text).toBe(question);
			expect(recent.image?.fileId).toBe("listing");
			return referencesPhoto;
		});
		const prepare = spyOn(services, "prepareImage").mockImplementation(
			async (_ctx, reference, text) => {
				expect(reference.fileId).toBe("listing");
				expect(text).toBe(question);
				return {
					filePath: "/tmp/mgsbot-test-nonexistent-photo",
					description: "The listing asks 400 credits.",
				};
			},
		);
		services.generate = async (_system, messages) => {
			const latest = messages.at(-1)?.content ?? "";
			expect(latest.includes("The listing asks 400 credits.")).toBe(
				referencesPhoto,
			);
			return "Aquí va mi respuesta.";
		};
		const { ctx } = makeMockContext({
			chatId: id,
			chatType: "group",
			text: question,
			from: sender === "same sender" ? undefined : { id: 990001 },
		});
		expect(
			await processConversation(
				ctx,
				question,
				"Ana",
				{ groupQuestion: true },
				services,
			),
		).toBe(true);
		expect(classify).toHaveBeenCalledTimes(sender === "same sender" ? 1 : 0);
		expect(prepare).toHaveBeenCalledTimes(referencesPhoto ? 1 : 0);
		expect(
			(await loadSensory(id)).messages.filter((message) => message.image),
		).toHaveLength(1);
	},
);

test("chained search and weather persist only the delivered answer, with a single notice", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.web = {
		isEnabled: () => true,
		context: async () => "",
		refreshHeadlines: async () => {},
		search: async () =>
			"RAW SCHEDULE: San Pedro de Macorís, DO, 20:00. https://example.com/schedule",
	};
	services.weather = {
		isEnabled: () => true,
		instructions: () => "Weather tool available",
		lookup: async (request) => {
			expect(request).toMatchObject({
				location: "San Pedro de Macorís",
				countryCode: "DO",
				hour: 20,
			});
			return "RAW FORECAST: rain probability 60% at 20:00. https://open-meteo.com/";
		},
	};
	let calls = 0;
	services.generate = async (_system, messages) => {
		calls++;
		if (calls === 1)
			return '[WEB_SEARCH]{"query":"horario y sede del juego","notice":"Voy a verificar."}[/WEB_SEARCH]';
		if (calls === 2) {
			expect(messages.at(-1)?.content).toContain("RAW SCHEDULE");
			return '[WEATHER_LOOKUP]{"location":"San Pedro de Macorís","countryCode":"DO","hour":20,"notice":"Reviso el clima."}[/WEATHER_LOOKUP]';
		}
		expect(messages.map((message) => message.content).join("\n")).toContain(
			"RAW SCHEDULE",
		);
		expect(messages.at(-1)?.content).toContain("RAW FORECAST");
		return "El juego es en San Pedro a las 20:00 y hay un 60% de probabilidad de lluvia a esa hora. https://example.com/schedule https://open-meteo.com/";
	};
	expect(
		await processConversation(
			ctx,
			"¿Lloverá para el juego?",
			"Ana",
			{},
			services,
		),
	).toBe(true);
	expect(calls).toBe(3);
	expect(spies.replies).toHaveLength(2);
	expect(spies.replies[0]?.text).toBe("Voy a verificar.");
	const messages = (await loadSensory(chatId)).messages;
	expect(messages.map((message) => message.role)).toEqual(["user", "model"]);
	expect(messages[1]?.content).toContain("60%");
	expect(JSON.stringify(messages)).not.toMatch(
		/RAW SCHEDULE|RAW FORECAST|WEB_SEARCH|WEATHER_LOOKUP|Voy a verificar/,
	);
});

test("weather replies persist the final answer and preserve the place through a follow-up", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.web = {
		isEnabled: () => false,
		context: async () => "",
		refreshHeadlines: async () => {},
		search: async () => {
			throw new Error("Unexpected search");
		},
	};
	const offsets: number[] = [];
	services.weather = {
		isEnabled: () => true,
		instructions: () => "Weather is available",
		lookup: async (request) => {
			expect(request.location).toBe("San Pedro de Macorís");
			offsets.push(request.dayOffset ?? 0);
			return "RAW WEATHER REFERENCE ONLY";
		},
	};
	let calls = 0;
	services.generate = async (_system, messages) => {
		calls++;
		if (calls % 2 === 1) {
			if (calls === 3)
				expect(JSON.stringify(messages)).toContain("En San Pedro");
			return `[WEATHER_LOOKUP]{"location":"San Pedro de Macorís","dayOffset":${calls === 1 ? 0 : 1},"period":"night","notice":"Déjame mirar."}[/WEATHER_LOOKUP]`;
		}
		expect(messages.at(-1)?.content).toContain("RAW WEATHER REFERENCE ONLY");
		return "En San Pedro hay probabilidad de lluvia esta noche.";
	};
	await processConversation(
		ctx,
		"¿Cómo estará esta noche en San Pedro de Macorís?",
		"Ana",
		{},
		services,
	);
	await processConversation(ctx, "¿Y mañana?", "Ana", {}, services);
	expect(offsets).toEqual([0, 1]);
	expect(spies.replies).toHaveLength(4);
	const saved = (await loadSensory(chatId)).messages;
	expect(saved.map((message) => message.role)).toEqual([
		"user",
		"model",
		"user",
		"model",
	]);
	expect(JSON.stringify(saved)).not.toContain("RAW WEATHER");
	expect(JSON.stringify(saved)).not.toContain("WEATHER_LOOKUP");
});

test("a follow-up recovers the original image after disk reload and text-history truncation", async () => {
	const id = ++chatId;
	const services = dependencies();
	const requests: string[] = [];
	services.commitments = async (input) => {
		expect(input.referenceImage?.size).toBe("720×1080 px (2:3)");
		requests.push(input.text);
		return "";
	};
	const photo = makeMockContext({
		chatId: id,
		photo: [{ file_id: "original", width: 720, height: 1080 }],
	});
	await processConversation(
		photo.ctx,
		"[Image from Ana]",
		"Ana",
		{ mediaAttachment: { data: "pixels", mimeType: "image/jpeg" } },
		services,
	);
	const saved = await loadSensory(id);
	expect(saved.messages[0]?.image).toEqual({
		fileId: "original",
		messageId: 1,
		dimensions: { width: 720, height: 1080 },
	});
	expect(JSON.stringify(saved)).not.toContain("pixels");
	// Enough text to exclude the original image marker from the prompt budget.
	saved.messages.push({
		role: "model",
		content: "detail ".repeat(400),
		timestamp: Date.now(),
	});
	await saveSensory(saved);
	services.prepareImage = async (_ctx, reference, question) => {
		expect(reference.fileId).toBe("original");
		expect(question).toBe("¿Y qué dice el letrero?");
		return {
			filePath: "/tmp/mgsbot-test-nonexistent-photo",
			mediaAttachment: { data: "recovered-pixels", mimeType: "image/jpeg" },
		};
	};
	services.generate = async (_system, messages) => {
		expect(
			messages.some((message) => message.content.includes("[Image from Ana]")),
		).toBe(false);
		expect(messages.filter((message) => message.mediaAttachment)).toHaveLength(
			1,
		);
		expect(messages.at(-1)?.mediaAttachment?.data).toBe("recovered-pixels");
		expect(messages.at(-1)?.content).toContain("720×1080 px (2:3)");
		return "Dice salida";
	};
	await processConversation(
		makeMockContext({ chatId: id, text: "¿Y qué dice el letrero?" }).ctx,
		"¿Y qué dice el letrero?",
		"Ana",
		{},
		services,
	);
	expect(requests).toEqual(["", "¿Y qué dice el letrero?"]);
	const updated = await loadSensory(id);
	expect(updated.messages.filter((message) => message.image)).toHaveLength(1);
});

test("passive group images are referenced without analysis and available when their sender asks", async () => {
	const id = ++chatId;
	const photo = makeMockContext({
		chatId: id,
		chatType: "group",
		photo: [{ file_id: "passive", width: 100, height: 100 }],
	});
	await observeConversationTurn(photo.ctx, "[Image from Ana]", "Ana");
	const services = dependencies();
	let prepared = false;
	services.prepareImage = async () => {
		prepared = true;
		return {
			filePath: "/tmp/mgsbot-test-nonexistent-photo",
			description: "The sign reads EXIT.",
		};
	};
	services.generate = async (_system, messages) => {
		expect(messages.at(-1)?.content).toContain("The sign reads EXIT.");
		return "Dice EXIT";
	};
	await processConversation(
		makeMockContext({ chatId: id, chatType: "group" }).ctx,
		"Mira el letrero",
		"Ana",
		{},
		services,
	);
	expect(prepared).toBe(true);
});

test("expired images and another chat do not trigger downloads", async () => {
	const id = ++chatId;
	await observeConversationTurn(
		makeMockContext({
			chatId: id,
			photo: [{ file_id: "old", width: 1, height: 1 }],
		}).ctx,
		"photo",
		"Ana",
	);
	const saved = await loadSensory(id);
	if (saved.messages[0])
		saved.messages[0].timestamp = Date.now() - RECENT_IMAGE_MAX_AGE_MS - 1;
	await saveSensory(saved);
	const services = dependencies();
	services.prepareImage = async () => {
		throw new Error("Unexpected image download");
	};
	let calls = 0;
	services.generate = async (_system, messages) => {
		calls++;
		expect(
			messages.every(
				(message) =>
					!message.mediaAttachment &&
					!message.content.includes("could not be retrieved"),
			),
		).toBe(true);
		return "Hola";
	};
	await processConversation(
		makeMockContext({ chatId: id }).ctx,
		"hola",
		"Ana",
		{},
		services,
	);
	await processConversation(
		makeMockContext({ chatId: ++chatId }).ctx,
		"hola",
		"Ana",
		{},
		services,
	);
	expect(calls).toBe(2);
});

test("a failed image recovery still answers with explicit missing-evidence context", async () => {
	const id = ++chatId;
	await observeConversationTurn(
		makeMockContext({
			chatId: id,
			photo: [{ file_id: "missing", width: 1, height: 1 }],
		}).ctx,
		"photo",
		"Ana",
	);
	const services = dependencies();
	services.prepareImage = async () => {
		throw new Error("Telegram unavailable");
	};
	services.generate = async (_system, messages) => {
		expect(messages.at(-1)?.content).toContain("Do not invent visual details");
		expect(messages.at(-1)?.mediaAttachment).toBeUndefined();
		return "No pude recuperar la imagen";
	};
	expect(
		await processConversation(
			makeMockContext({ chatId: id }).ctx,
			"¿Qué ves?",
			"Ana",
			{},
			services,
		),
	).toBe(true);
});

test("a provider deadline sends a retry notice without recording an invented answer", async () => {
	const { withDeadline } = await import("../src/operation-deadline.ts");
	for (const phase of ["retrieval", "generation"] as const) {
		const { ctx, spies } = makeMockContext({ chatId: ++chatId });
		const services = dependencies();
		const hang = () =>
			withDeadline(phase, 10, async () => new Promise<never>(() => {}));
		if (phase === "retrieval") services.retrieve = hang;
		else services.generate = hang;
		expect(await processConversation(ctx, "hola", "Ana", {}, services)).toBe(
			false,
		);
		expect(spies.replies).toHaveLength(1);
		expect(spies.replies[0]?.text).toMatch(/tardó demasiado|took too long/);
		expect((await loadSensory(chatId)).messages.map((m) => m.role)).toEqual([
			"user",
		]);
	}
});

test.each([[true], [false]])(
	"a directly addressed group turn recovers from a provider timeout with web tools enabled=%s",
	async (webEnabled) => {
		const { withDeadline } = await import("../src/operation-deadline.ts");
		const { ctx, spies } = makeMockContext({
			chatType: "group",
			chatId: ++chatId,
		});
		const services = dependencies();
		services.web = {
			isEnabled: () => webEnabled,
			context: async () => "",
			search: async () => {
				throw new Error("Unexpected search");
			},
			refreshHeadlines: async () => {},
		};
		services.generate = () =>
			withDeadline(
				"primary group response",
				10,
				() => new Promise<never>(() => {}),
			);
		let recoveryCalls = 0;
		services.getGroupReplyFallback = () => async (_system, messages) => {
			recoveryCalls++;
			expect(messages.at(-1)?.content).toContain("¿Qué opinas?");
			return "Creo que vale la pena.";
		};

		expect(
			await processConversation(
				ctx,
				"¿Qué opinas?",
				"Ana",
				{ mentionType: "name" },
				services,
			),
		).toBe(true);
		expect(recoveryCalls).toBe(1);
		expect(spies.replies.map((reply) => reply.text)).toEqual([
			"Creo que vale la pena.",
		]);
		expect(
			(await loadSensory(chatId)).messages.map((message) => message.role),
		).toEqual(["user", "model"]);
	},
);

test("spontaneous group participation does not use the directed-reply fallback", async () => {
	const { OperationTimeoutError } = await import(
		"../src/operation-deadline.ts"
	);
	const { ctx } = makeMockContext({ chatType: "group", chatId: ++chatId });
	const services = dependencies();
	services.generate = async () => {
		throw new OperationTimeoutError("primary group response");
	};
	let recoveryCalls = 0;
	services.getGroupReplyFallback = () => async () => {
		recoveryCalls++;
		return "Hola.";
	};
	expect(
		await processConversation(
			ctx,
			"¿Qué opinan?",
			"Ana",
			{ groupAutoReply: true },
			services,
		),
	).toBe(false);
	expect(recoveryCalls).toBe(0);
});

test("a group retry passes the replied-to bot photo caption to task interpretation", async () => {
	const services = dependencies();
	services.prepareImage = async () => {
		throw new Error("Reference image is irrelevant to task execution");
	};
	let received = false;
	services.commitments = async (input) => {
		expect(input.text).toBe("Inténtalo otra vez");
		expect(input.replyContext).toEqual({
			messageId: 77,
			text: "El reporte falló durante la revisión.",
			isBot: true,
		});
		received = true;
		return "";
	};
	const { ctx } = makeMockContext({
		chatId: ++chatId,
		chatType: "supergroup",
		text: "Inténtalo otra vez",
		replyToMessage: {
			message_id: 77,
			from: { id: 42 },
			caption: "El reporte falló durante la revisión.",
			photo: [{ file_id: "report", width: 100, height: 100 }],
		},
	});
	await processConversation(ctx, "Inténtalo otra vez", "Ada", {}, services);
	expect(received).toBe(true);
});

test("bot photo replies expose a read-only layout reference without recording a user photo", async () => {
	const id = ++chatId;
	const { ctx } = makeMockContext({
		chatId: id,
		messageId: 9,
		text: "Ese diseño, por favor",
		replyToMessage: {
			message_id: 8,
			from: { id: 42, is_bot: true },
			photo: [{ file_id: "bot-report", width: 720, height: 1080 }],
		},
	});
	const services = dependencies();
	services.commitments = async (input, _deps, execution) => {
		expect(input.referenceImage?.size).toBe("720×1080 px (2:3)");
		expect(execution?.describeReference).toBeFunction();
		return "";
	};
	const send = spyOn(services, "send");
	await processConversation(ctx, "Ese diseño, por favor", "Ana", {}, services);
	expect(send.mock.calls[0]?.[0].userImagePath).toBeUndefined();
	expect((await loadSensory(id)).messages[0]?.image).toBeUndefined();
});

test("group continuation routing interprets an authorized report retry and uses image-only delivery", async () => {
	const services = dependencies();
	const text = "Inténtalo de nuevo";
	const { ctx, spies } = makeMockContext({
		chatId: ++chatId,
		chatType: "supergroup",
		text,
	});
	let interpreted = false;
	services.commitments = async (input, _services, execution) => {
		expect(input.text).toBe(text);
		interpreted = true;
		if (!execution) throw Error("Missing execution");
		await execution.run({ id: "saved-report" } as never);
		return "";
	};
	services.scheduled = async () => ({
		text: "Yesterday results, standings, and today's fixtures",
		image: Buffer.from("report"),
		delivery: "image_only",
	});
	services.generate = async () => {
		throw Error("Retry bypassed saved report");
	};
	let photos = 0;
	ctx.replyWithPhoto = async (_photo, options) => {
		photos++;
		expect(options?.caption).toBeUndefined();
		return {} as never;
	};
	await processConversation(
		ctx,
		text,
		"Ada",
		{ groupContinuation: true },
		services,
	);
	expect(interpreted).toBe(true);
	expect(photos).toBe(1);
	expect(spies.replies).toHaveLength(0);
});

test("a correction that could not be applied is answered in words and not recorded as a report", async () => {
	const { ctx, spies } = makeMockContext({ chatId: ++chatId });
	const services = dependencies();
	services.commitments = async (_input, _services, execution) => {
		await execution?.run(
			{ id: "saved-report" } as never,
			async () => {
				throw Error("No photo was delivered");
			},
			"Verde va de segundo",
		);
		return "";
	};
	services.scheduled = async (_task, correction) => {
		expect(correction).toBe("Verde va de segundo");
		return { text: "Lo dejé igual: falta confirmarlo.", explanation: true };
	};
	await processConversation(ctx, "Corrige la tabla", "Ada", {}, services);
	expect(spies.replies.map(({ text }) => text)).toEqual([
		"Lo dejé igual: falta confirmarlo.",
	]);
	const last = (await loadSensory(chatId)).messages.at(-1);
	expect(last?.content).toBe("Lo dejé igual: falta confirmarlo.");
	expect(last?.reportTaskId).toBeUndefined();
});

test("chat replies are told when they cannot deliver a requested image", async () => {
	for (const allowed of [false, true]) {
		const { ctx } = makeMockContext({ chatId: ++chatId });
		const services = dependencies();
		services.prepareTurn = async (...args) => ({
			...(await prepareTurn(...args)),
			allowPhotoRequest: allowed,
		});
		let system = "";
		services.generate = async (prompt) => {
			system = prompt;
			return "Entiendo.";
		};
		await processConversation(ctx, "La hiciste igual", "Ada", {}, services);
		expect(system.includes("cannot create, edit, correct or resend")).toBe(
			!allowed,
		);
	}
});

test("unthreaded bilingual retries recover the saved image-only report before a lookup or generic photo", async () => {
	for (const [i, text] of ["¿Lo mandas de nuevo?", "Demo. Again."].entries()) {
		const { ctx, spies } = makeMockContext({
			chatId: ++chatId,
			chatType: "supergroup",
			text,
		});
		const buf = await loadSensory(chatId);
		buf.allowPhotoRequest = true;
		buf.messages.push({
			role: "model",
			content: "Resultados de la jornada.",
			timestamp: Date.now() - 36 * 60000,
			reportTaskId: "saved-report",
		});
		await saveSensory(buf);
		const services = dependencies();
		const proposal =
			i === 0
				? '[WEB_SEARCH]{"query":"liga marcadores","notice":"Voy a revisar."}[/WEB_SEARCH]'
				: "Aquí está [IMAGE: square scoreboard]";
		services.generate = async () => proposal;
		services.web = {
			isEnabled: () => i === 0,
			context: async () => "",
			refreshHeadlines: async () => {},
			search: async () => {
				throw Error("ordinary search bypassed the saved report");
			},
		};
		services.commitments = async (request, _defaults, execution) => {
			expect(request.recentConversation?.at(-1)?.reportTaskId).toBe(
				"saved-report",
			);
			execution?.onReportReview?.(async (draft) => {
				expect(draft).toContain(
					i === 0 ? "liga marcadores" : "square scoreboard",
				);
				return () => execution.run({ id: "saved-report" } as never);
			});
			return "";
		};
		services.scheduled = async () => ({
			text: "Resultados y tabla verificados",
			image: Buffer.from("prepared portrait"),
			delivery: "image_only",
		});
		let photos = 0;
		ctx.replyWithPhoto = async (_photo, options) => {
			expect(options?.caption).toBeUndefined();
			photos++;
			return { message_id: 100 } as never;
		};
		expect(await processConversation(ctx, text, "Ada", {}, services)).toBe(
			true,
		);
		expect(photos).toBe(1);
		expect(spies.replies).toHaveLength(0);
		expect((await loadSensory(chatId)).messages.at(-1)).toMatchObject({
			content: "Resultados y tabla verificados",
			reportTaskId: "saved-report",
		});
	}
});

test("an independent lookup still announces and executes when report review is available", async () => {
	const text = "¿A qué hora abre el parque?";
	const { ctx, spies } = makeMockContext({
		chatId: ++chatId,
		chatType: "group",
		text,
	});
	const services = dependencies();
	let searched = false;
	let reviews = 0;
	services.web = {
		isEnabled: () => true,
		context: async () => "",
		refreshHeadlines: async () => {},
		search: async () => {
			expect(spies.replies.map((r) => r.text)).toEqual(["Voy a verificar."]);
			searched = true;
			return "Abre a las nueve.";
		},
	};
	services.generate = async () =>
		searched
			? "Abre a las nueve."
			: '[WEB_SEARCH]{"query":"horario parque","notice":"Voy a verificar."}[/WEB_SEARCH]';
	services.commitments = async (_r, _s, e) => {
		e?.onReportReview?.(async () => {
			reviews++;
			return undefined;
		});
		return "";
	};
	services.scheduled = async () => {
		throw Error("Unrelated lookup ran a task");
	};
	await processConversation(ctx, text, "Ada", {}, services);
	expect(reviews).toBe(1);
	expect(spies.replies.map((r) => r.text)).toEqual([
		"Voy a verificar.",
		"Abre a las nueve.",
	]);
});

test("a spontaneous group reply cannot interpret or execute agenda actions", async () => {
	const text = "Inténtalo de nuevo";
	const { ctx, spies } = makeMockContext({
		chatId: ++chatId,
		chatType: "supergroup",
		text,
	});
	const services = dependencies();
	let interpreted = false;
	services.commitments = async () => {
		interpreted = true;
		return "";
	};

	await processConversation(
		ctx,
		text,
		"Ada",
		{ groupAutoReply: true },
		services,
	);

	expect(interpreted).toBe(false);
	expect(spies.replies.map((reply) => reply.text)).toEqual(["Hola, Ana"]);
});

test("a group selfie stays in character through the principle check, delivery and follow-up", async () => {
	const room = ++chatId;
	const buffer = await loadSensory(room);
	buffer.allowPhotoRequest = true;
	await saveSensory(buffer);
	const services = dependencies();
	services.assemble = defaultConversationDependencies.assemble;
	services.getGroupReplyFallback = undefined;
	const weather = spyOn(weatherCurrent, "render").mockReturnValue(null);
	const background = spyOn(ai, "generateBackgroundResponse").mockResolvedValue(
		'{"actions":[]}',
	);
	const chat = spyOn(services, "generate")
		.mockResolvedValueOnce(
			"¡Con bufanda! [IMAGE_SELF: skating on a frozen lake]",
		)
		.mockResolvedValueOnce("¡Esa soy yo!");
	services.send = (options) =>
		sendResponse(options, {
			...defaultResponseDependencies,
			baseImage: () => "character.jpg",
			generateImage: async () => Buffer.from("photo"),
		});
	const previous = {
		ALLOWED_GROUP_ID: process.env.ALLOWED_GROUP_ID,
		ENABLE_COMMITMENTS: process.env.ENABLE_COMMITMENTS,
		IMAGE_PROVIDER: process.env.IMAGE_PROVIDER,
	};
	process.env.ALLOWED_GROUP_ID = String(room);
	process.env.ENABLE_COMMITMENTS = "true";
	process.env.IMAGE_PROVIDER = "openai";
	try {
		const turns = [
			[1, "¿Nos enseñas cómo te verías patinando sobre el lago?"],
			[3, "Entonces la de los patines eres tú, ¿verdad?"],
		] as const;
		for (const [messageId, text] of turns) {
			const { ctx } = makeMockContext({
				chatType: "group",
				chatId: room,
				messageId,
				text,
			});
			if (messageId === 1)
				ctx.replyWithPhoto = async () =>
					({
						message_id: 2,
						date: 12345,
						photo: [{ file_id: "skating" }],
					}) as never;
			await processConversation(
				ctx,
				text,
				"Ada",
				{ mentionType: "name" },
				services,
			);
			expect((await loadSensory(room)).allowPhotoRequest).toBe(false);
		}
		expect(background).toHaveBeenCalledTimes(2);
		for (const [system] of background.mock.calls) {
			expect(system).toContain(
				"Never use principleRefusal to dispute a fictional setting",
			);
			expect(system).toContain(
				"Being a bot without a physical body is no reason to refuse a portrait",
			);
		}
		expect(chat.mock.calls[0]?.[0]).toContain("[IMAGE_SELF:");
		const [system, history] = chat.mock.calls[1] ?? [];
		expect(system).toContain("without disclaimers, apologies or retractions");
		expect(system).toContain("after that selfie");
		expect(system).not.toContain("[IMAGE_SELF:");
		expect(history?.at(-2)?.content).toContain(
			"[Selfie sent: skating on a frozen lake]",
		);
	} finally {
		weather.mockRestore();
		background.mockRestore();
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("queued reminders are compared with the delivered request before chat generation", async () => {
	const id = ++chatId;
	const buffer = await loadSensory(id);
	buffer.allowPhotoRequest = true;
	await saveSensory(buffer);
	const services = dependencies();
	const pendingPhoto = Promise.withResolvers<void>();
	const delivered = Promise.withResolvers<void>();
	const errors: unknown[] = [];
	const queue = new ChatUpdateQueue(2, 10, async (error) => {
		errors.push(error);
	});
	const original = "¿Te sacas una selfie?";
	const first = makeMockContext({ chatId: id, messageId: 10, text: original });
	let generations = 0;
	services.generate = async () => "Aquí va [IMAGE_SELF: balcony portrait]";
	services.send = (options) =>
		sendResponse(options, {
			...defaultResponseDependencies,
			baseImage: () => "character.jpg",
			generateImage: async () => {
				generations++;
				return Buffer.from("image");
			},
		});
	first.ctx.replyWithPhoto = async () => {
		pendingPhoto.resolve();
		await delivered.promise;
		return {
			message_id: 14,
			date: 12345,
			photo: [{ file_id: "selfie-fixture" }],
		} as never;
	};
	await queue.enqueue(String(id), async () => {
		await processConversation(first.ctx, original, "Ada", {}, services);
	});
	await pendingPhoto.promise;
	const reminders = [
		"Dale, que seguimos esperando",
		"Cuando puedas, enséñamela",
	];
	const classified: string[] = [];
	services.repeatedSelfie = async (state) => {
		expect(state.originalRequest).toBe("¿Te sacas una selfie?");
		expect(state.sameSpeaker).toBe(true);
		classified.push(state.currentMessage);
		return true;
	};
	services.generate = async () => {
		throw Error("Unexpected second generation");
	};
	for (const [i, text] of reminders.entries()) {
		const { ctx, spies } = makeMockContext({
			chatId: id,
			messageId: 11 + i,
			text,
		});
		await queue.enqueue(String(id), async () => {
			expect(await processConversation(ctx, text, "Ada", {}, services)).toBe(
				false,
			);
			expect(spies.replies).toBeEmpty();
		});
	}
	delivered.resolve();
	await queue.drain();
	expect(errors).toBeEmpty();
	expect(generations).toBe(1);
	expect(classified).toEqual(reminders);
	const text = "La que acabas de mandar no cargó. ¿Me la pasas?";
	const { ctx } = makeMockContext({ chatId: id, messageId: 15, text });
	services.generate = async (prompt) => {
		expect(prompt).toContain("after that selfie");
		expect(prompt).toContain("[SELFIE_RESEND]");
		return "[SELFIE_RESEND]";
	};
	const photos: unknown[] = [];
	ctx.replyWithPhoto = async (photo) => {
		photos.push(photo);
		return {
			message_id: 16,
			date: 12345,
			photo: [{ file_id: "selfie-fixture" }],
		} as never;
	};
	expect(await processConversation(ctx, text, "Ada", {}, services)).toBe(true);
	expect(photos).toEqual(["selfie-fixture"]);
	expect(classified).toEqual(reminders);
});

test("OpenAI reactions use the latest image and chat context, then suppress even repeated model markers", async () => {
	const id = ++chatId;
	const settings = {
		OPENAI_API_KEY: "test-offline",
		IMAGE_PROVIDER: "openai",
		OPENAI_IMAGE_MODEL: "gpt-image-2.6-sunburst",
	};
	const original = Object.keys(settings).map(
		(key) => [key, process.env[key]] as const,
	);
	Object.assign(process.env, settings);
	const when = "Una broma visual a tu costa";
	const style = "Humor seco, dibujo a tinta";
	const base = spyOn(appearance, "getBaseImagePath").mockReturnValue(
		"base.png",
	);
	const rules = spyOn(botRules, "loadBotRules").mockReturnValue({
		imageReactions: {
			enabled: true,
			format: "gif",
			cooldownMinutes: 20,
			style,
			when,
			useCharacter: "auto",
		},
	});
	const services = dependencies();
	const prompts: string[] = [];
	const turns = [
		"Mira esto",
		"Así quedaste después de tu predicción",
		"Va otro",
	];
	let calls = 0;
	let deliveries = 0;
	services.generate = async (system, messages) => {
		prompts.push(system);
		if (prompts.length === 2) {
			expect(messages.at(-1)?.mediaAttachment?.data).toBe("YQ==");
			expect(messages.some((m) => m.content.includes("Mira esto"))).toBe(true);
		}
		return prompts.length === 1
			? "A ver."
			: prompts.length === 2
				? "[IMAGE_REACTION_SELF: theatrical bow] Todo un éxito."
				: "[IMAGE_REACTION: melting trophy] Todo un éxito.";
	};
	services.send = (options) =>
		sendResponse(options, {
			...defaultResponseDependencies,
			generateImageReaction: async (format, scene, renderStyle, reference) => {
				expect(reference).toBe("base.png");
				calls++;
				expect([format, scene, renderStyle]).toEqual([
					"gif",
					"theatrical bow",
					style,
				]);
				return Buffer.from("fixture");
			},
		});
	try {
		for (const [i, text] of turns.entries()) {
			const { ctx, spies } = makeMockContext({
				chatId: id,
				chatType: "group",
				messageId: 10 + i * 2,
				caption: text,
				photo: [{ file_id: "synthetic", width: 200, height: 200 }],
			});
			ctx.replyWithAnimation = async (_, options) => {
				expect(options?.reply_parameters?.message_id).toBe(12);
				deliveries++;
				return { message_id: 13, date: 100 } as never;
			};
			await processConversation(
				ctx,
				text,
				"Ada",
				{
					mentionType: "reply",
					mediaAttachment: { data: "YQ==", mimeType: "image/png" },
				},
				services,
			);
			if (i === 1) expect(spies.replies).toHaveLength(0);
			if (i === 2)
				expect(spies.replies.map((r) => r.text)).toEqual(["Todo un éxito."]);
		}
		expect(prompts[1]).toContain(when);
		expect(prompts[1]).toContain(style);
		expect(prompts[1]).toContain("[IMAGE_REACTION_SELF:");
		expect(prompts[1]).toContain("[IMAGE_REACTION:");
		expect(prompts[2]).not.toContain("IMAGE_REACTION");
		expect([calls, deliveries]).toEqual([1, 1]);
		const saved = await loadSensory(id);
		expect(saved.messages.find((m) => m.messageId === 13)?.content).toContain(
			"theatrical bow",
		);
		expect(JSON.stringify(saved)).not.toContain("IMAGE_REACTION");
	} finally {
		base.mockRestore();
		rules.mockRestore();
		for (const [key, value] of original)
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
	}
});

test("an active report permits independent visual banter but gets priority when requested", async () => {
	const key = process.env.OPENAI_API_KEY;
	const provider = process.env.IMAGE_PROVIDER;
	process.env.OPENAI_API_KEY = "test-offline";
	process.env.IMAGE_PROVIDER = "openai";
	const rules = spyOn(botRules, "loadBotRules").mockReturnValue({
		imageReactions: {
			enabled: true,
			format: "image",
			cooldownMinutes: 30,
			useCharacter: "auto",
			when: "Una broma sobre tu equipo",
			style: "Caricatura",
		},
	});
	try {
		for (const report of [false, true]) {
			const caption = report
				? "Reenvíame el informe de ayer"
				: "Lola, mira lo que le hicieron a tu equipo";
			const { ctx, spies } = makeMockContext({
				chatType: "group",
				chatId: ++chatId,
				caption,
				photo: [{ file_id: "fixture", width: 256, height: 256 }],
			});
			const services = dependencies();
			const reviewed: string[] = [];
			const delivered: string[] = [];
			const visual: unknown[] = [];
			let searches = 0;
			services.web = {
				isEnabled: () => true,
				context: async () => "",
				refreshHeadlines: async () => {},
				search: async () => {
					searches++;
					return "";
				},
			};
			services.ongoingEvents = new OngoingEvents(
				async (state) => {
					visual.push(state.latestVisual);
					return {
						answers: {
							event: { type: "choice", choice: "identify", confidence: 1 },
						},
					};
				},
				async () => JSON.stringify({ kind: "ordinary" }),
			);
			services.commitments = async (_r, _s, execution) => {
				execution?.onReportReview?.(async (brief) => {
					reviewed.push(brief);
					if (report) return async () => execution.reply("Informe solicitado");
				});
				return "";
			};
			services.generate = async (system) => {
				expect(system).toContain("Una broma sobre tu equipo");
				return "[IMAGE_REACTION: a flying broom] ¡A volar!";
			};
			services.send = (options) =>
				sendResponse(options, {
					...defaultResponseDependencies,
					generateImageReaction: async (format, scene) => {
						delivered.push(format, scene);
						return Buffer.from("fixture");
					},
				});
			ctx.replyWithPhoto = async () => {
				delivered.push("photo");
				return {
					message_id: 2,
					date: 100,
					photo: [{ file_id: "reaction" }],
				} as never;
			};
			const imageDescription = "Dibujo de los Rojos barriendo a los Azules";
			await processConversation(
				ctx,
				`[Image] ${imageDescription}\n${caption}`,
				"Ada",
				{ mentionType: "name", imageDescription },
				services,
			);
			expect(visual).toEqual([{ speakerText: caption }]);
			expect(searches).toBe(0);
			expect(reviewed).toEqual(["a flying broom"]);
			expect(delivered).toEqual(
				report ? [] : ["image", "a flying broom", "photo"],
			);
			expect(spies.replies.map((r) => r.text)).toEqual(
				report ? ["Informe solicitado"] : [],
			);
			expect(!!(await loadSensory(chatId)).lastImageReactionAt).toBe(!report);
		}
	} finally {
		rules.mockRestore();
		if (key === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = key;
		if (provider === undefined) delete process.env.IMAGE_PROVIDER;
		else process.env.IMAGE_PROVIDER = provider;
	}
});
