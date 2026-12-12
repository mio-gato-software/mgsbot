import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../src/ai/core.ts";
import { localTime } from "../src/commitments/calendar.ts";
import {
	type RunnerServices,
	runScheduledTasks,
} from "../src/commitments/runner.ts";
import { interpretationSchema } from "../src/commitments/schema.ts";
import { CommitmentStore } from "../src/commitments/store.ts";
import { deliverScheduledMessage } from "./helpers/telegram-delivery.ts";

let root: string;
let now: number;
let store: CommitmentStore;
let services: RunnerServices;
let delivered: string[];
let alerts: string[];
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "agenda-"));
	now = localTime("2026-10-22", "06:00");
	store = new CommitmentStore(join(root, "state.json"), () => now);
	await store.apply(
		{
			chatId: -99,
			userId: 7,
			userName: "Ejemplo",
			messageId: 1,
			text: "todos los días a las 7",
		},
		interpretationSchema.parse({
			actions: [
				{
					type: "schedule",
					evidence: "todos los días a las 7",
					task: {
						instruction: "Resultados de ayer",
						kind: "research",
						searchQuery: "LIDOM resultados ayer",
						schedule: {
							frequency: "daily",
							time: "07:00",
							startDate: "2026-10-22",
							weekdays: [0, 1, 2, 3, 4, 5, 6],
						},
					},
				},
			],
		}),
	);
	delivered = [];
	alerts = [];
	services = {
		store,
		now: () => now,
		generate: async () => ({ text: "Ya están los resultados de anoche." }),
		deliver: async (_chat, text) => {
			delivered.push(text.text);
		},
		record: async () => {},
		alert: async (text) => {
			alerts.push(text);
		},
		isOff: () => false,
		isSleeping: () => false,
		isAllowed: () => true,
	};
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("due delivery happens once across concurrent ticks and restart", async () => {
	now = localTime("2026-10-22", "07:00");
	await Promise.all([runScheduledTasks(services), runScheduledTasks(services)]);
	await runScheduledTasks({
		...services,
		store: new CommitmentStore(store.path, () => now),
	});
	expect(delivered).toHaveLength(1);
	const task = (await store.read()).tasks[0];
	expect(task?.lastOccurrence?.status).toBe("sent");
	expect(task?.nextRunAt).toBe(localTime("2026-10-23", "07:00"));
});

test("photo plus long report persists send intent before either send and never replays a partial delivery", async () => {
	now = localTime("2026-10-22", "07:00");
	let photos = 0;
	let texts = 0;
	const api = {
		sendPhoto: async () => {
			const persisted = JSON.parse(await Bun.file(store.path).text());
			expect(persisted.data.tasks[0].lastOccurrence.status).toBe("sending");
			photos++;
			return {} as never;
		},
		sendMessage: async () => {
			texts++;
			throw new Error("Outcome uncertain after photo sent");
		},
	};
	const run = {
		...services,
		generate: async () => ({
			text: "x".repeat(1200),
			image: Buffer.from("photo"),
		}),
		deliver: (
			chatId: number,
			message: Parameters<typeof deliverScheduledMessage>[2],
		) => deliverScheduledMessage(api, chatId, message),
	};
	await runScheduledTasks(run);
	await runScheduledTasks({
		...run,
		store: new CommitmentStore(store.path, () => now),
	});
	expect(photos).toBe(1);
	expect(texts).toBe(1);
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("unknown");
	expect(alerts).toHaveLength(1);
});

test("an unfinished image at eleven minutes stays claimed and its completed delivery is recorded as text", async () => {
	now = localTime("2026-10-22", "07:00");
	await runScheduledTasks({
		...services,
		generate: async () => {
			now += 11 * 60000;
			await runScheduledTasks(services);
			expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe(
				"preparing",
			);
			return { text: "Tabla de hoy", image: Buffer.from("photo") };
		},
		deliver: async (_chatId, message) => {
			expect(message.image).toEqual(Buffer.from("photo"));
			delivered.push(message.text);
		},
	});
	expect(delivered).toEqual(["Tabla de hoy"]);
	expect((await store.read()).tasks[0]?.lastMessage).toBe("Tabla de hoy");
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("sent");
	expect(alerts).toHaveLength(0);
});

test("long image-only report content survives validation, persistence and restart", async () => {
	now = localTime("2026-10-22", "07:00");
	const text = "Verified report section. ".repeat(300);
	let sends = 0;
	const run: RunnerServices = {
		...services,
		generate: async () => ({
			text,
			image: Buffer.from("complete table"),
			delivery: "image_only",
		}),
		deliver: (chatId, message) =>
			deliverScheduledMessage(
				{
					sendPhoto: async (_chat, _photo, options) => {
						const persisted = JSON.parse(await Bun.file(store.path).text());
						expect(persisted.data.tasks[0].lastOccurrence.status).toBe(
							"sending",
						);
						expect(options?.caption).toBeUndefined();
						sends++;
						return {} as never;
					},
					sendMessage: async () => {
						throw new Error("Unexpected text or failure notice");
					},
				},
				chatId,
				message,
			),
	};
	await runScheduledTasks(run);
	const reopened = new CommitmentStore(store.path, () => now);
	expect((await reopened.read()).tasks[0]).toMatchObject({
		lastMessage: text,
		lastOccurrence: { status: "sent" },
	});
	await runScheduledTasks({ ...run, store: reopened });
	expect(sends).toBe(1);
	expect(alerts).toHaveLength(0);
});

test("a failed later text chunk never replays a partially delivered report", async () => {
	now = localTime("2026-10-22", "07:00");
	let attempts = 0;
	const deliveredChunks: string[] = [];
	const run: RunnerServices = {
		...services,
		generate: async () => ({ text: "x".repeat(9500) }),
		deliver: (chatId, message) =>
			deliverScheduledMessage(
				{
					sendPhoto: async () => {
						throw new Error("Unexpected photo");
					},
					sendMessage: async (_chat, chunk) => {
						attempts++;
						if (attempts === 2) throw new Error("Network outcome uncertain");
						deliveredChunks.push(chunk);
						return {} as never;
					},
				},
				chatId,
				message,
			),
	};
	await runScheduledTasks(run);
	await runScheduledTasks({
		...run,
		store: new CommitmentStore(store.path, () => now),
	});
	expect(attempts).toBe(2);
	expect(deliveredChunks).toEqual(["x".repeat(4000)]);
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("unknown");
	expect(alerts).toHaveLength(1);
});

test("conditional action failure leaves an already delivered report successful", async () => {
	now = localTime("2026-10-22", "07:00");
	await runScheduledTasks({
		...services,
		generate: async () => ({
			text: "Reporte normal",
			observation: { evidence: ["Final"], persona: "Persona", checkedAt: now },
		}),
		behaviors: async () => {
			expect(delivered).toEqual(["Reporte normal"]);
			throw new Error("Conditional image failed");
		},
	});
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("sent");
	expect(alerts).toHaveLength(1);
});

test("outage skips stale runs instead of flooding, expiry prevents any delivery", async () => {
	now = localTime("2026-10-25", "15:00");
	await runScheduledTasks(services);
	expect(delivered).toHaveLength(0);
	expect((await store.read()).tasks[0]?.nextRunAt).toBe(
		localTime("2026-10-26", "07:00"),
	);
	now = localTime("2026-11-25", "07:00");
	await runScheduledTasks(services);
	expect(delivered).toHaveLength(0);
	expect((await store.read()).tasks[0]?.status).toBe("expired");
});

test("off, sleep and revoked access suppress sending; rechecked after generation", async () => {
	now = localTime("2026-10-22", "07:00");
	await runScheduledTasks({ ...services, isOff: () => true });
	await runScheduledTasks({ ...services, isSleeping: () => true });
	await runScheduledTasks({ ...services, isAllowed: () => false });
	expect(delivered).toHaveLength(0);
	let off = false;
	await runScheduledTasks({
		...services,
		isOff: () => off,
		generate: async () => {
			off = true;
			return { text: "Hola" };
		},
	});
	expect(delivered).toHaveLength(0);
});

test("cancelling during generation prevents sending", async () => {
	now = localTime("2026-10-22", "07:00");
	await runScheduledTasks({
		...services,
		generate: async (task) => {
			await store.apply(
				{
					chatId: -99,
					userId: 7,
					userName: "Ejemplo",
					messageId: 2,
					text: "cancela",
				},
				interpretationSchema.parse({
					actions: [{ type: "cancel", ids: [task.id], evidence: "cancela" }],
				}),
			);
			return { text: "Hola" };
		},
	});
	expect(delivered).toHaveLength(0);
});

test("ambiguous Telegram outcome is recorded and never retried; subsequent occurrence still runs", async () => {
	now = localTime("2026-10-22", "07:00");
	let attempts = 0;
	const fail = {
		...services,
		deliver: async () => {
			attempts++;
			throw new Error("timeout after sending");
		},
	};
	await runScheduledTasks(fail);
	await runScheduledTasks(fail);
	expect(attempts).toBe(1);
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("unknown");
	expect(alerts).toHaveLength(1);
	now = localTime("2026-10-23", "07:00");
	await runScheduledTasks(services);
	expect(delivered).toHaveLength(1);
});

test("generation failure and post-send history failure cannot cause duplicate delivery", async () => {
	now = localTime("2026-10-22", "07:00");
	await runScheduledTasks({
		...services,
		generate: async () => {
			throw new Error("model down");
		},
	});
	expect(delivered).toHaveLength(1);
	expect(delivered[0]).toContain("Falló la preparación");
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("failed");
	expect((await store.read()).tasks[0]?.lastMessage).toBeUndefined();
	delivered = [];
	expect(alerts).toHaveLength(1);
	now = localTime("2026-10-23", "07:00");
	await runScheduledTasks({
		...services,
		record: async () => {
			throw new Error("disk");
		},
	});
	await runScheduledTasks(services);
	expect(delivered).toHaveLength(1);
});

test("scheduled research uses fresh public terms and task sources, then renders with personality", async () => {
	const { generateScheduledMessage, scheduledGenerationServices } =
		await import("../src/commitments/runner.ts");
	const { WorldContextService } = await import("../src/world-context.ts");
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Expected task");
	task.instruction =
		"Dile a Ejemplo los resultados de ayer, como acordaron en privado";
	task.domains = ["bengaleses.com"];
	const queries: string[] = [];
	const web = new WorldContextService({
		directory: join(root, "web"),
		enabled: () => true,
		now: () => now,
		search: async (request) => {
			queries.push(request.query);
			return [
				{
					title: "Resultados",
					url: "https://bengaleses.com/resultados",
					text: "Verified baseball result",
				},
			];
		},
	});
	const message = await generateScheduledMessage(task, {
		...scheduledGenerationServices,
		review: async (_task, _draft, trace) => {
			expect(trace.every((m) => m.role === "user")).toBe(true);
			expect(trace[0]?.content).toContain("Verified baseball result");
			expect(JSON.stringify(trace)).not.toContain("Mira cómo quedó");
			expect(JSON.stringify(trace)).not.toContain("Dile a Ejemplo");
			return undefined;
		},
		store,
		web,
		now: () => now,
		retrieve: async () => ({
			relevantEpisodes: [],
			relevantFacts: [],
			permanentFacts: [],
			relationshipMemory: null,
			recentChapters: [],
			activeNames: [],
			mentionedNames: [],
		}),
		assemble: async () => "DemoBot has her own warm Dominican personality.",
		generate: async (system, messages) => {
			expect(system).toContain("warm Dominican personality");
			expect(system).toContain("not a request to create or renew");
			expect(messages[0]?.content).toContain("Verified baseball result");
			return "[TTS]Mira cómo quedó la pelota anoche.[/TTS]";
		},
	});
	expect(message).toBe("Mira cómo quedó la pelota anoche.");
	expect(queries).toHaveLength(2);
	expect(queries[0]).toContain("site:bengaleses.com");
	expect(
		queries.every((q) => !q.includes("Ejemplo") && !q.includes("privado")),
	).toBe(true);
});

test("restart after persisted send intent reports uncertainty without replay", async () => {
	const due = localTime("2026-10-22", "07:00");
	await store.transaction((state) => {
		const task = state.tasks[0];
		if (!task) throw new Error("Missing task");
		task.lastOccurrence = { dueAt: due, claimedAt: due, status: "sending" };
		task.nextRunAt = localTime("2026-10-23", "07:00");
	});
	now = due + 16 * 60000;
	await runScheduledTasks(services);
	await runScheduledTasks(services);
	expect(delivered).toHaveLength(0);
	expect(alerts).toHaveLength(1);
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("unknown");
});

test("editing during generation discards the old response and next run uses the saved correction", async () => {
	now = localTime("2026-10-22", "07:00");
	await runScheduledTasks({
		...services,
		generate: async (task) => {
			await store.apply(
				{
					chatId: -99,
					userId: 7,
					userName: "Ejemplo",
					messageId: 2,
					text: "Omite fuentes",
				},
				interpretationSchema.parse({
					actions: [
						{
							type: "update",
							id: task.id,
							instruction: "Resultados de ayer sin enlaces",
							evidence: "Omite fuentes",
						},
					],
				}),
			);
			return { text: "Old response with links" };
		},
	});
	expect(delivered).toHaveLength(0);
	expect((await store.read()).tasks[0]?.lastOccurrence?.status).toBe("failed");
	now = localTime("2026-10-23", "07:00");
	await runScheduledTasks({
		...services,
		generate: async (task) => {
			expect(task.instruction).toBe("Resultados de ayer sin enlaces");
			return { text: "Updated report" };
		},
	});
	expect(delivered).toEqual(["Updated report"]);
});

test("recurring tasks with no remaining occurrences retain their renewal window until expiry", async () => {
	const expiresAt = localTime("2026-11-22", "11:33");
	await store.transaction((state) => {
		const task = state.tasks[0];
		if (!task) throw new Error("Missing task");
		task.nextRunAt = undefined;
		task.expiresAt = expiresAt;
		task.renewalReminderDays = 2;
	});
	now = localTime("2026-11-20", "07:00");
	await runScheduledTasks(services);
	expect((await store.read()).tasks[0]?.status).toBe("active");
	now = expiresAt + 1;
	await runScheduledTasks(services);
	expect((await store.read()).tasks[0]?.status).toBe("expired");
});

test("scheduled research chains three venue forecasts without leaking controls or changing the task", async () => {
	const { generateScheduledMessage, scheduledGenerationServices } =
		await import("../src/commitments/runner.ts");
	const { WorldContextService } = await import("../src/world-context.ts");
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing task");
	task.instruction =
		"Reporta los juegos y lluvia a la hora de cada juego, sin fuentes.";
	const before = structuredClone(task);
	const cities = ["Santo Domingo", "Santiago", "San Pedro de Macorís"];
	const hours = [16, 18, 19];
	const requests: unknown[] = [];
	let calls = 0;
	const web = new WorldContextService({
		directory: join(root, "weather-web"),
		enabled: () => true,
		now: () => now,
		search: async () => [
			{
				title: "Cartelera",
				url: "https://example.com/fixtures",
				text: "Hoy: Santo Domingo 16:00; Santiago 18:00; San Pedro de Macorís 19:30, zona America/Santo_Domingo.",
			},
		],
	});
	const result = await generateScheduledMessage(task, {
		...scheduledGenerationServices,
		review: async () => undefined,
		store,
		web,
		now: () => now,
		retrieve: async () => ({
			relevantEpisodes: [],
			relevantFacts: [],
			permanentFacts: [],
			relationshipMemory: null,
			recentChapters: [],
			activeNames: [],
			mentionedNames: [],
		}),
		assemble: async () => "Responde en español.",
		weather: {
			isEnabled: () => true,
			instructions: () => "Weather lookup available.",
			lookup: async (request) => {
				requests.push(request);
				return `${request.location}: hora ${request.hour ?? 19}:00, lluvia 40%; hora ${(request.hour ?? 19) + 1}:00, lluvia 50%.`;
			},
		},
		generate: async (system, messages) => {
			expect(system).toContain("SCHEDULED DELIVERY OVERRIDE");
			if (calls < 3) {
				const i = calls++;
				return `[WEATHER_LOOKUP]${JSON.stringify({ location: cities[i], countryCode: "DO", date: "2026-10-22", ...(i === 2 ? { period: "evening" } : { hour: hours[i] }) })}[/WEATHER_LOOKUP]`;
			}
			expect(messages.map((m) => m.content).join("\n")).toContain(
				"San Pedro de Macorís: hora 19:00",
			);
			return "Santo Domingo 16:00: 40%; Santiago 18:00: 40%. San Pedro 19:30: 40% a las 19:00 y 50% a las 20:00. Es pronóstico de lluvia, sin suspensión confirmada.";
		},
	});
	expect(requests).toHaveLength(3);
	expect(result).toContain("19:30");
	expect(result).not.toContain("WEATHER_LOOKUP");
	expect(task).toEqual(before);
});

test("scheduled forecasts reject implicit installation location and recover from unavailable weather", async () => {
	const { generateScheduledMessage, scheduledGenerationServices } =
		await import("../src/commitments/runner.ts");
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing task");
	let calls = 0;
	let lookups = 0;
	const result = await generateScheduledMessage(task, {
		...scheduledGenerationServices,
		review: async () => undefined,
		store,
		web: new (await import("../src/world-context.ts")).WorldContextService({
			directory: join(root, "disabled"),
			enabled: () => false,
		}),
		retrieve: async () => ({
			relevantEpisodes: [],
			relevantFacts: [],
			permanentFacts: [],
			relationshipMemory: null,
			recentChapters: [],
			activeNames: [],
			mentionedNames: [],
		}),
		assemble: async () => "Español.",
		weather: {
			isEnabled: () => true,
			instructions: () => "Weather tool.",
			lookup: async () => {
				lookups++;
				throw new Error("Forecast unavailable");
			},
		},
		generate: async (_system, messages) => {
			calls++;
			if (calls === 1)
				return '[WEATHER_LOOKUP]{"hour":19,"notice":"Reviso."}[/WEATHER_LOOKUP]';
			if (calls === 2) {
				expect(messages.at(-1)?.content).toContain(
					"explicit verified location",
				);
				return '[WEATHER_LOOKUP]{"location":"Santiago","countryCode":"DO","hour":19,"notice":"Reviso."}[/WEATHER_LOOKUP]';
			}
			return "No pude confirmar el pronóstico para la hora del juego.";
		},
	});
	expect(lookups).toBe(1);
	expect(result).toContain("No pude confirmar");
});

test("personal reminders never invoke research or weather tools", async () => {
	const { generateScheduledMessage, scheduledGenerationServices } =
		await import("../src/commitments/runner.ts");
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing task");
	task.kind = "reminder";
	let calls = 0;
	const result = await generateScheduledMessage(task, {
		...scheduledGenerationServices,
		review: async () => undefined,
		store,
		retrieve: async () => ({
			relevantEpisodes: [],
			relevantFacts: [],
			permanentFacts: [],
			relationshipMemory: null,
			recentChapters: [],
			activeNames: [],
			mentionedNames: [],
		}),
		assemble: async () => "Español.",
		weather: {
			isEnabled: () => {
				throw new Error("Unexpected weather access");
			},
			instructions: () => "",
			lookup: async () => {
				throw new Error("Unexpected lookup");
			},
		},
		generate: async () => {
			calls++;
			return "Es hora de salir.";
		},
	});
	expect(calls).toBe(1);
	expect(result).toBe("Es hora de salir.");
});

test("scheduled research repairs image markers on primary and timeout recovery before factual review", async () => {
	const { generateScheduledMessage, scheduledGenerationServices } =
		await import("../src/commitments/runner.ts");
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing task");
	task.instruction =
		"Solo una imagen de resultados y juegos de hoy, sin texto.";
	for (const recover of [false, true]) {
		let primaryCalls = 0;
		let fallbackCalls = 0;
		let reviews = 0;
		const report = "Azul 3–2 Verde; hoy Verde–Rojo en Estadio Ejemplo.";
		const result = await generateScheduledMessage(task, {
			...scheduledGenerationServices,
			store,
			now: () => now,
			retrieve: async () => ({
				relevantEpisodes: [],
				relevantFacts: [],
				permanentFacts: [],
				relationshipMemory: null,
				recentChapters: [],
				activeNames: [],
				mentionedNames: [],
			}),
			assemble: async () => "Persona",
			web: {
				isEnabled: () => true,
				context: async () => "",
				refreshHeadlines: async () => {},
				search: async () => report,
			},
			weather: {
				isEnabled: () => false,
				instructions: () => "",
				lookup: async () => {
					throw new Error("Unexpected weather lookup");
				},
			},
			generate: async () => {
				primaryCalls++;
				if (recover) throw new Error("primary request timed out");
				return primaryCalls === 1 ? "[IMAGE: Layout and results]" : report;
			},
			fallback: async (_system, messages) => {
				fallbackCalls++;
				expect(messages[0]?.content).toContain(report);
				return fallbackCalls === 1 ? "[IMAGE: Layout and results]" : report;
			},
			review: async (_task, draft, trace) => {
				reviews++;
				expect(draft).toBe(report);
				expect(JSON.stringify(trace)).toContain(report);
				expect(JSON.stringify(trace)).not.toContain("Layout and results");
				return undefined;
			},
		});
		expect(result).toBe(report);
		expect(primaryCalls).toBe(recover ? 1 : 2);
		expect(fallbackCalls).toBe(recover ? 2 : 0);
		expect(reviews).toBe(1);
	}
});

test("scheduled review repairs malformed model output once without executing embedded tools", async () => {
	const { reviewScheduledReport } = await import(
		"../src/commitments/runner.ts"
	);
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing task");
	let calls = 0;
	const result = await reviewScheduledReport(
		task,
		"Falta el clima.",
		[],
		async (_system, messages) => {
			calls++;
			if (calls === 1)
				return '[WEATHER_LOOKUP]{"location":"Santiago"}[/WEATHER_LOOKUP]';
			expect(messages.at(-1)?.content).toContain("format validation failed");
			return '{"checks":[{"kind":"facts","detail":"Consultar el pronóstico de Santiago."},{"kind":"image_delivery","detail":"Falta adjuntar imagen"}]}';
		},
	);
	expect(calls).toBe(2);
	expect(result).toBe("Consultar el pronóstico de Santiago.");
	let invalidCalls = 0;
	await expect(
		reviewScheduledReport(task, "Reporte.", [], async () => {
			invalidCalls++;
			return "invalid";
		}),
	).rejects.toThrow();
	expect(invalidCalls).toBe(2);
});

test("factual review keeps late source corrections and labels the primary analysis", async () => {
	const { reviewScheduledReport } = await import(
		"../src/commitments/runner.ts"
	);
	const task = (await store.read()).tasks[0];
	if (!task) throw Error("Missing task");
	const evidence = `${"Earlier source content. ".repeat(400)}Dated correction: today's fixture was rescheduled.`;
	let invoked = false;
	await reviewScheduledReport(
		task,
		"Current report.",
		[{ role: "user", content: evidence }],
		async (_system, messages, operation) => {
			invoked = true;
			expect(operation).toBe("scheduled-report-review");
			expect(JSON.parse(messages[0]?.content ?? "{}").trace[0].content).toBe(
				evidence,
			);
			expect(JSON.parse(messages[0]?.content ?? "{}").executedAt).toBeString();
			return '{"checks":[]}';
		},
	);
	expect(invoked).toBe(true);
});

test("factual review and repair use the selected main model rather than background generation", async () => {
	const { reviewScheduledReport, repairScheduledReport } = await import(
		"../src/commitments/runner.ts"
	);
	const task = (await store.read()).tasks[0];
	if (!task) throw Error("Missing task");
	const main = spyOn(core, "generateResponse")
		.mockResolvedValueOnce('{"checks":[]}')
		.mockResolvedValueOnce("Corrected complete report");
	const background = spyOn(
		core,
		"generateBackgroundResponse",
	).mockRejectedValue(
		new Error("Background model must not decide factual correctness"),
	);
	try {
		expect(
			await reviewScheduledReport(task, "Complete report", []),
		).toBeUndefined();
		expect(
			await repairScheduledReport(task, "Old report", "Update facts", [
				"Verified facts",
			]),
		).toBe("Corrected complete report");
		expect(main).toHaveBeenCalledTimes(2);
		expect(background).not.toHaveBeenCalled();
	} finally {
		main.mockRestore();
		background.mockRestore();
	}
});

test("a failed image-only occurrence alerts the owner without sending text to the task chat", async () => {
	now = localTime("2026-10-22", "07:00");
	await store.transaction((state) => {
		const task = state.tasks[0];
		if (!task) throw new Error("missing task");
		task.reportImage = {
			delivery: "image_only",
			canvas: "mobile",
			description: "Standings",
		};
	});
	await runScheduledTasks({
		...services,
		generate: async () => {
			throw new Error("image unavailable");
		},
	});
	expect(delivered).toEqual([]);
	expect(alerts).toHaveLength(1);
	const [task] = (await store.read()).tasks;
	expect(task?.lastOccurrence?.status).toBe("failed");
	expect(task?.nextRunAt).toBe(localTime("2026-10-23", "07:00"));
});

test("a blocked report leaves later work unclaimed and an independent reminder can complete", async () => {
	now = localTime("2026-10-22", "07:00");
	await store.transaction((state) => {
		const first = state.tasks[0];
		if (!first) throw new Error("missing report");
		state.tasks.push(
			{ ...first, id: "waiting" },
			{
				...first,
				id: "other",
				kind: "reminder",
				chatId: 88,
				searchQuery: undefined,
			},
		);
	});
	const gate = Promise.withResolvers<void>();
	const other = Promise.withResolvers<void>();
	const started: string[] = [];
	const active = runScheduledTasks({
		...services,
		generate: async (task) => {
			started.push(task.id);
			if (task.chatId === -99) await gate.promise;
			return { text: task.id };
		},
		record: async (task) => {
			if (task.id === "other") other.resolve();
		},
	});
	try {
		await other.promise;
		await runScheduledTasks(services);
		const tasks = (await store.read()).tasks;
		expect(tasks[1]?.lastOccurrence).toBeUndefined();
		expect(tasks[1]?.nextRunAt).toBe(now);
		expect(tasks[2]?.lastOccurrence?.status).toBe("sent");
		expect(delivered).toEqual(["other"]);
		now += 61 * 60_000;
	} finally {
		gate.resolve();
		await active;
	}
	expect(started).toHaveLength(2);
	expect((await store.read()).tasks[1]?.lastOccurrence?.status).toBe("failed");
});

test("a Telegram send allows concurrent agenda changes and preserves cancellation and photo receipts", async () => {
	now = localTime("2026-10-22", "07:00");
	await runScheduledTasks({
		...services,
		generate: async () => ({ text: "Report", image: Buffer.from("image") }),
		deliver: async () => {
			await store.transaction((state) => {
				const task = state.tasks[0];
				if (!task) throw new Error("Missing task");
				expect(task.lastOccurrence?.status).toBe("sending");
				task.status = "cancelled";
				task.instruction = "Edited while sending";
			});
			return 1234;
		},
	});
	const task = (await store.read()).tasks[0];
	expect(task?.status).toBe("cancelled");
	expect(task?.instruction).toBe("Edited while sending");
	expect(task?.lastOccurrence?.status).toBe("sent");
	expect(task?.reportPhotoIds).toContain(1234);
});
