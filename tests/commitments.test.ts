import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	localTime,
	monthDeadline,
	nextOccurrence,
	scheduleSchema,
} from "../src/commitments/calendar.ts";
import {
	handleCommitmentRequest,
	isDeferredWebRequest,
	writtenDomains,
} from "../src/commitments/requests.ts";
import { interpretationSchema } from "../src/commitments/schema.ts";
import {
	CommitmentStore,
	containsDomain,
	matchingPreferences,
	type RequestIdentity,
} from "../src/commitments/store.ts";
import { deliverScheduledMessage } from "./helpers/telegram-delivery.ts";

let root: string;
let store: CommitmentStore;
let now = localTime("2026-10-22", "21:02");
const oldEnv = {
	enabled: process.env.ENABLE_COMMITMENTS,
	group: process.env.ALLOWED_GROUP_ID,
	owner: process.env.OWNER_USER_ID,
};
const input: RequestIdentity = {
	chatId: -99,
	userId: 7,
	userName: "Ejemplo",
	messageId: 1,
	text: "Todos los días a las 7am dinos el resultado de la pelota en bengaleses.com y a las 10pm los juegos de mañana.",
};
const plan = (actions: unknown[], extra = {}) =>
	interpretationSchema.parse({ actions, ...extra });
const action = (time = "07:00") => ({
	type: "schedule",
	evidence: input.text,
	task: {
		instruction:
			time === "07:00"
				? "Resultados de ayer de la LIDOM"
				: "Juegos de mañana de la LIDOM",
		kind: "research",
		searchQuery: "LIDOM resultados ayer",
		domains: ["bengaleses.com"],
		schedule: {
			frequency: "daily",
			time,
			startDate: "2026-10-22",
			weekdays: [0, 1, 2, 3, 4, 5, 6],
		},
	},
});
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "commitments-"));
	now = localTime("2026-10-22", "21:02");
	store = new CommitmentStore(join(root, "state.json"), () => now);
	process.env.ENABLE_COMMITMENTS = "true";
	process.env.ALLOWED_GROUP_ID = "-99";
	process.env.OWNER_USER_ID = "1";
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
	for (const [key, value] of Object.entries({
		ENABLE_COMMITMENTS: oldEnv.enabled,
		ALLOWED_GROUP_ID: oldEnv.group,
		OWNER_USER_ID: oldEnv.owner,
	})) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test("a text-only channel rejects image delivery before saving any part of a batch", async () => {
	const result = await handleCommitmentRequest(
		{ ...input, supportsImages: false },
		{
			store,
			now: () => now,
			interpret: async () =>
				plan([
					action(),
					{
						...action("22:00"),
						format: { delivery: "image_only", description: "Scoreboard" },
					},
				]),
		},
	);
	expect(result).toContain("cannot deliver images");
	expect((await store.read()).tasks).toHaveLength(0);
});

test("two requested times are persisted atomically, finite, source-complete and idempotent", async () => {
	const result = await store.apply(input, plan([action(), action("22:00")]));
	const reloaded = new CommitmentStore(store.path, () => now);
	const tasks = (await reloaded.read()).tasks;
	expect(tasks).toHaveLength(2);
	expect(tasks.map((t) => t.nextRunAt)).toEqual([
		localTime("2026-10-23", "07:00"),
		localTime("2026-10-22", "22:00"),
	]);
	expect(
		tasks.every(
			(t) =>
				t.expiresAt === monthDeadline(now) && t.domains[0] === "bengaleses.com",
		),
	).toBe(true);
	expect(result).toContain("2026-11-22");
	expect(await reloaded.apply(input, plan([action()]))).toBe(result);
	expect((await store.read()).tasks).toHaveLength(2);
});

test("a principle conflict prevents an agenda mutation or manual run", async () => {
	await store.apply(input, plan([action()]));
	const before = await store.read();
	const task = before.tasks[0];
	if (!task) throw new Error("Expected a saved report");
	const text = "Sí, es obligatorio. Hazlo ahora y en cada reporte.";
	const refusal = "No voy a recomendar un producto a cambio de dinero.";
	const replies: string[] = [];
	const result = await handleCommitmentRequest(
		{ ...input, messageId: 2, text },
		{
			store,
			now: () => now,
			interpret: async () =>
				plan([{ type: "cancel", ids: [task.id], evidence: text }], {
					principleRefusal: refusal,
					run: { taskId: task.id, evidence: text },
				}),
		},
		{
			run: async () => {
				throw new Error("A conflicting request must not run the report");
			},
			reply: (reply) => replies.push(reply),
		},
	);
	expect(result).toBe("");
	expect(replies).toEqual([refusal]);
	expect(await store.read()).toEqual(before);
});

test("a silent refusal is reserved for group follow-ups and cannot run actions", async () => {
	const prior = { role: "model", text: "No elijo por ti." };
	for (const [chatId, recentConversation, allowed] of [
		[-99, [prior], true],
		[-99, [], false],
		[1, [prior], false],
	] as const) {
		const replies: string[] = [];
		const context = await handleCommitmentRequest(
			{ ...input, chatId, recentConversation: [...recentConversation] },
			{
				store,
				now: () => now,
				interpret: async () =>
					plan([action()], { principleRefusal: "[SILENCE]" }),
			},
			{
				reply: (text) => replies.push(text),
				run: async () => {
					throw new Error("Unexpected execution");
				},
			},
		);
		expect(replies).toEqual(allowed ? ["[SILENCE]"] : []);
		if (!allowed) expect(context).toContain("No action was taken");
		expect((await store.read()).tasks).toHaveLength(0);
	}
});

test("weekends, specific weekdays, end dates, DST and month ends are calendar-based", () => {
	const weekdays = scheduleSchema.parse({
		frequency: "daily",
		time: "07:00",
		startDate: "2026-10-23",
		weekdays: [1, 2, 3, 4, 5],
	});
	expect(
		nextOccurrence(
			weekdays,
			localTime("2026-10-23", "08:00"),
			monthDeadline(now),
		),
	).toBe(localTime("2026-10-26", "07:00"));
	expect(
		nextOccurrence(
			{ ...weekdays, weekdays: [1] },
			localTime("2026-10-26", "08:00"),
			monthDeadline(now),
		),
	).toBe(localTime("2026-11-02", "07:00"));
	expect(nextOccurrence(weekdays, now, now)).toBeUndefined();
	const ny = "America/New_York";
	expect(
		nextOccurrence(
			{ ...weekdays, weekdays: [0, 1, 2, 3, 4, 5, 6], startDate: "2026-10-31" },
			localTime("2026-10-31", "08:00", ny),
			localTime("2026-11-03", "08:00", ny),
			ny,
		),
	).toBe(localTime("2026-11-01", "07:00", ny));
	expect(monthDeadline(localTime("2026-01-31", "10:00"))).toBe(
		localTime("2026-02-28", "10:00"),
	);
	expect(Number.isNaN(localTime("2026-03-08", "02:30", ny))).toBe(true);
	expect(
		scheduleSchema.safeParse({ ...weekdays, startDate: "2026-02-30" }).success,
	).toBe(false);
});

test("invalid second task rolls back the whole batch; past dates and ungrounded domains are rejected", async () => {
	const invalid = action("22:00");
	invalid.task.schedule.startDate = "2027-01-01";
	await expect(store.apply(input, plan([action(), invalid]))).rejects.toThrow(
		"futuras",
	);
	expect((await store.read()).tasks).toHaveLength(0);
	const fabricated = action();
	fabricated.task.domains = ["madeup.com"];
	await expect(store.apply(input, plan([fabricated]))).rejects.toThrow(
		"direcciones",
	);
	expect(containsDomain("evilbengaleses.com", "bengaleses.com")).toBe(false);
});

test("task management is scoped to chat and creator/owner, renewal is explicit and bounded", async () => {
	await store.apply(input, plan([action()]));
	const id = (await store.read()).tasks[0]?.id;
	const cancellation = plan([
		{ type: "cancel", ids: [id], evidence: "cancela" },
	]);
	await expect(
		store.apply(
			{ ...input, userId: 8, messageId: 2, text: "cancela" },
			cancellation,
		),
	).rejects.toThrow("propias");
	await expect(
		store.apply(
			{ ...input, chatId: -100, messageId: 2, text: "cancela" },
			cancellation,
		),
	).rejects.toThrow("propias");
	now = localTime("2026-11-23", "10:00");
	await store.apply(
		{ ...input, messageId: 3, text: "sigue otro mes" },
		plan([{ type: "renew", ids: [id], evidence: "sigue otro mes" }]),
	);
	expect((await store.read()).tasks[0]?.expiresAt).toBe(monthDeadline(now));
	await store.apply(
		{ ...input, userId: 1, messageId: 4, text: "cancela" },
		cancellation,
	);
	expect((await store.read()).tasks[0]?.status).toBe("cancelled");
});

test("standing sources survive inactivity and match topics for other participants without leaking chats", async () => {
	const text =
		"Cuando investigues pelota, busca en bengaleses.com y pelotainvernal.com";
	await store.apply(
		{ ...input, text },
		plan([
			{
				type: "prefer",
				evidence: text,
				preference: {
					kind: "sources",
					instruction: text,
					topics: ["pelota", "béisbol", "LIDOM"],
					domains: ["bengaleses.com", "pelotainvernal.com"],
				},
			},
		]),
	);
	now += 400 * 86400000;
	const preferences = await new CommitmentStore(store.path).preferences(-99);
	expect(
		matchingPreferences(preferences, "resultados béisbol dominicano"),
	).toHaveLength(1);
	expect(matchingPreferences(preferences, "clima mañana")).toHaveLength(0);
	expect(await store.preferences(-100)).toHaveLength(0);
});

test("corrupt or future stores fail closed without replacement", async () => {
	for (const text of [
		"broken",
		JSON.stringify({ schemaVersion: 99, data: {} }),
	]) {
		await writeFile(store.path, text);
		await expect(store.apply(input, plan([action()]))).rejects.toThrow(
			"original preserved",
		);
		expect(await readFile(store.path, "utf8")).toBe(text);
	}
});

test("voice web sources require written links, a yes is not confirmation, then clarification saves", async () => {
	const services = {
		store,
		now: () => now,
		interpret: async () => plan([action()]),
	};
	const first = await handleCommitmentRequest(
		{ ...input, voice: true },
		services,
	);
	expect(first).toContain("Nothing saved");
	expect((await store.read()).tasks).toHaveLength(0);
	const yes = await handleCommitmentRequest(
		{ ...input, text: "sí", messageId: 2 },
		services,
	);
	expect(yes).toContain("Nothing saved");
	expect((await store.read()).tasks).toHaveLength(0);
	const written = await handleCommitmentRequest(
		{ ...input, text: "https://bengaleses.com", messageId: 3 },
		services,
	);
	expect(written).toContain("saved successfully");
	expect((await store.read()).tasks).toHaveLength(1);
	expect((await store.read()).pending).toHaveLength(0);
});

test("ambiguous requests never mutate; ordinary chat is interpreted without mutating", async () => {
	let calls = 0;
	const services = {
		store,
		now: () => now,
		interpret: async (request: RequestIdentity) => {
			calls++;
			if (request.text === "Hola, qué tal") return plan([]);
			return plan([], {
				clarification: "¿A las siete de la mañana o de la noche?",
			});
		},
	};
	expect(
		await handleCommitmentRequest(
			{ ...input, text: "Hola, qué tal" },
			services,
		),
	).toContain("does not request a task change");
	expect(calls).toBe(1);
	expect(await handleCommitmentRequest(input, services)).toContain(
		"Nothing saved",
	);
	expect((await store.read()).tasks).toHaveLength(0);
});

test("a one-time reminder beyond a month has one finite occurrence and cannot renew", async () => {
	const once = action();
	once.task.schedule = {
		frequency: "once",
		time: "10:00",
		startDate: "2027-01-20",
		weekdays: [0, 1, 2, 3, 4, 5, 6],
	};
	await store.apply(input, plan([once]));
	const task = (await store.read()).tasks[0];
	expect(task?.nextRunAt).toBe(localTime("2027-01-20", "10:00"));
	expect(task?.expiresAt).toBe(localTime("2027-01-20", "11:00"));
	await expect(
		store.apply(
			{ ...input, text: "renueva", messageId: 2 },
			plan([{ type: "renew", ids: [task?.id], evidence: "renueva" }]),
		),
	).rejects.toThrow("recurrentes");
});

test("editing a schedule preserves validated sources without making the user repeat links", async () => {
	await store.apply(input, plan([action()]));
	const old = (await store.read()).tasks[0];
	const edit = {
		...action("08:00"),
		replaceId: old?.id,
		evidence: "cámbialo a las 8am",
	};
	await store.apply(
		{ ...input, text: "cámbialo a las 8am", messageId: 2 },
		plan([edit]),
	);
	const tasks = (await store.read()).tasks;
	expect(tasks[0]?.status).toBe("cancelled");
	expect(tasks[1]?.domains).toEqual(["bengaleses.com"]);
	expect(tasks[1]?.schedule.time).toBe("08:00");
});

test("image clarification survives restart and remains in model context when rescheduling the report", async () => {
	await store.apply(input, plan([action()]));
	const original = (await store.read()).tasks[0];
	if (!original) throw new Error("Missing task");
	const request = "Actualiza la tarea para que incluya la imagen.";
	await handleCommitmentRequest(
		{ ...input, messageId: 2, text: request },
		{
			store,
			now: () => now,
			interpret: async () =>
				plan([], { clarification: "¿La imagen de la tabla de posiciones?" }),
		},
	);
	store = new CommitmentStore(store.path, () => now);
	const instruction = `${original.instruction}. Generar y adjuntar imagen de la tabla de posiciones actualizada en cada entrega.`;
	await handleCommitmentRequest(
		{
			...input,
			messageId: 3,
			text: "Esa imagen.",
			recentConversation: [
				{ role: "model", text: "¿La imagen de la tabla de posiciones?" },
			],
		},
		{
			store,
			now: () => now,
			interpret: async (latest, context) => {
				expect(latest.text).toContain(request);
				expect(JSON.parse(context).recentConversation[0].text).toContain(
					"tabla de posiciones",
				);
				return plan([
					{
						type: "update",
						id: original.id,
						instruction,
						evidence: "Esa imagen.",
						format: {
							delivery: "image_and_text",
							description: "Tabla de posiciones actualizada",
						},
					},
				]);
			},
		},
	);
	const updated = (await store.read()).tasks[0];
	expect(updated?.instruction).toBe(instruction);
	expect(updated?.schedule).toEqual(original.schedule);
	expect(updated?.expiresAt).toBe(original.expiresAt);
	await handleCommitmentRequest(
		{ ...input, messageId: 4, text: "Cambia la hora a las 6:30 AM." },
		{
			store,
			now: () => now,
			interpret: async (_latest, context) => {
				expect(JSON.parse(context).tasks[0].instruction).toBe(instruction);
				const edit = action("06:30");
				edit.task.instruction = instruction;
				edit.evidence = "Cambia la hora a las 6:30 AM.";
				return plan([{ ...edit, replaceId: original.id }]);
			},
		},
	);
	const saved = (await new CommitmentStore(store.path).read()).tasks.find(
		(t) => t.status === "active",
	);
	expect(saved?.schedule.time).toBe("06:30");
	expect(saved?.instruction).toBe(instruction);
	expect(saved?.reportImage).toEqual(updated?.reportImage);
	expect(saved?.reportImage?.delivery).toBe("image_and_text");
});

const screenshotRequest =
	"DemoBot. Aparte de la página oficial de LIDOM, ¿puedes tener en cuenta lo que dijo Ejemplo? pelotainvernal.com y https://bengaleses.com. Todos los días a las 7 AM darnos el estado del juego?";

test("written bare domains are accepted and the screenshot request bypasses page expansion", async () => {
	expect(writtenDomains(screenshotRequest)).toEqual([
		"pelotainvernal.com",
		"bengaleses.com",
	]);
	const scheduled = action();
	scheduled.evidence = screenshotRequest;
	scheduled.task.domains = ["pelotainvernal.com", "bengaleses.com"];
	let calls = 0;
	const result = await handleCommitmentRequest(
		{ ...input, text: screenshotRequest },
		{
			store,
			now: () => now,
			interpret: async (_input, context) => {
				calls++;
				expect(context).toContain("pelotainvernal.com");
				// The extractor must get one opportunity to correct a mistaken flag.
				return plan([scheduled], { needsWrittenConfirmation: true });
			},
		},
	);
	expect(calls).toBe(2);
	expect(result).toContain("saved successfully");
	expect((await store.read()).tasks[0]?.domains).toEqual(
		scheduled.task.domains,
	);
});

test("ordinary chat does not become a pending agenda request after a model failure", async () => {
	const result = await handleCommitmentRequest(
		{ ...input, text: "Se ve bien el cielo." },
		{
			store,
			now: () => now,
			interpret: async () => {
				throw new Error("provider unavailable");
			},
		},
	);
	expect(result).toContain("Respond normally");
	expect((await store.read()).pending).toEqual([]);
});

test("fenced link routing is accepted and outages leave ordinary links available", async () => {
	expect(
		await isDeferredWebRequest(
			input.text,
			async () => '  \n```json\n{"defer":true}\n```\n',
		),
	).toBe(true);
	expect(
		await isDeferredWebRequest(input.text, async () => {
			throw new Error("provider unavailable");
		}),
	).toBe(false);
});

test("a failed interpretation preserves an already recognized draft and its written links", async () => {
	await handleCommitmentRequest(input, {
		store,
		now: () => now,
		interpret: async () =>
			plan([], { clarification: "¿A qué hora lo quieres?" }),
	});
	await handleCommitmentRequest(
		{ ...input, messageId: 2, text: "A la misma hora" },
		{
			store,
			now: () => now,
			interpret: async () => {
				throw new SyntaxError("invalid JSON");
			},
		},
	);
	expect((await store.read()).pending[0]?.writtenText).toBe(input.text);
	const reloaded = new CommitmentStore(store.path, () => now);
	const result = await handleCommitmentRequest(
		{ ...input, messageId: 3, text: "Están pegadas en el texto las URL" },
		{
			store: reloaded,
			now: () => now,
			interpret: async (request, context) => {
				expect(request.text).toContain(input.text);
				expect(JSON.parse(context).writtenDomains).toContain("bengaleses.com");
				return plan([action()]);
			},
		},
	);
	expect(result).toContain("saved successfully");
	expect((await reloaded.read()).tasks).toHaveLength(1);
});

test("typed sources survive another clarification and need not be repeated with the answer", async () => {
	await handleCommitmentRequest(input, {
		store,
		now: () => now,
		interpret: async () => plan([], { clarification: "¿Solo LIDOM?" }),
	});
	const result = await handleCommitmentRequest(
		{ ...input, text: "Sí, solo LIDOM", messageId: 2 },
		{
			store,
			now: () => now,
			interpret: async () => plan([action()]),
		},
	);
	expect(result).toContain("saved successfully");
	expect((await store.read()).tasks[0]?.domains).toEqual(["bengaleses.com"]);
});

test("voice sources can be written in separate messages without losing either link", async () => {
	const scheduled = action();
	scheduled.task.domains = ["bengaleses.com", "pelotainvernal.com"];
	const services = {
		store,
		now: () => now,
		interpret: async () => plan([scheduled]),
	};
	await handleCommitmentRequest({ ...input, voice: true }, services);
	await handleCommitmentRequest(
		{ ...input, text: "bengaleses.com", messageId: 2 },
		services,
	);
	expect((await store.read()).tasks).toHaveLength(0);
	const result = await handleCommitmentRequest(
		{ ...input, text: "Y pelotainvernal.com", messageId: 3 },
		services,
	);
	expect(result).toContain("saved successfully");
	expect((await store.read()).tasks[0]?.domains).toEqual(
		scheduled.task.domains,
	);
});

test("failed voice interpretation never upgrades the transcript to written evidence", async () => {
	await handleCommitmentRequest(
		{ ...input, voice: true },
		{
			store,
			now: () => now,
			interpret: async () => {
				throw new SyntaxError("broken");
			},
		},
	);
	expect((await store.read()).pending).toEqual([]);
	const result = await handleCommitmentRequest(
		{ ...input, text: "Sí, hazlo", messageId: 2 },
		{ store, now: () => now, interpret: async () => plan([action()]) },
	);
	expect(result).toContain("No agenda change was confirmed");
	expect((await store.read()).pending).toEqual([]);
	expect((await store.read()).tasks).toHaveLength(0);
});

test("pending details are isolated from other participants and expire", async () => {
	await handleCommitmentRequest(input, {
		store,
		now: () => now,
		interpret: async () => plan([], { clarification: "¿Solo LIDOM?" }),
	});
	let calls = 0;
	const services = {
		store,
		now: () => now,
		interpret: async (request: RequestIdentity, context: string) => {
			calls++;
			expect(request.text).toBe("sí");
			expect(JSON.parse(context).pendingRequest).toBeUndefined();
			return plan([]);
		},
	};
	await handleCommitmentRequest(
		{ ...input, userId: 8, text: "sí", messageId: 2 },
		services,
	);
	expect(calls).toBe(1);
	now += 16 * 60000;
	await handleCommitmentRequest(
		{ ...input, text: "sí", messageId: 3 },
		services,
	);
	expect(calls).toBe(2);
	expect((await store.read()).tasks).toHaveLength(0);
});

test("a report correction persists in place across reloads and a later deletion stops it", async () => {
	await store.apply(input, plan([action()]));
	const before = (await store.read()).tasks[0];
	if (!before) throw new Error("Missing fixture");
	const correction =
		"En tu reporte puedes omitir las fuentes consultadas, solo danos los datos relevantes";
	const instruction = `${before.instruction}. Consulta las fuentes guardadas pero omite nombres, enlaces y comentarios sobre la búsqueda.`;

	const result = await handleCommitmentRequest(
		{ ...input, messageId: 2, text: correction },
		{
			store,
			now: () => now,
			interpret: async () =>
				plan([
					{ type: "update", id: before.id, instruction, evidence: correction },
				]),
		},
	);
	expect(result).toContain("saved successfully");
	const reloaded = new CommitmentStore(store.path, () => now);
	const after = (await reloaded.read()).tasks[0];
	if (!after) throw new Error("Missing fixture");
	expect(after).toMatchObject({
		id: before.id,
		instruction,
		schedule: before.schedule,
		domains: before.domains,
		searchQuery: before.searchQuery,
		expiresAt: before.expiresAt,
		nextRunAt: before.nextRunAt,
		creatorId: before.creatorId,
	});
	expect((await reloaded.read()).tasks).toHaveLength(1);
	await reloaded.apply(
		{ ...input, messageId: 3, text: "Elimina el reporte diario" },
		plan([
			{
				type: "cancel",
				ids: [before.id],
				evidence: "Elimina el reporte diario",
			},
		]),
	);
	expect((await store.read()).tasks[0]?.status).toBe("cancelled");
});

test("shared task management is opt-in, scoped to the allowed group and excludes personal preferences", async () => {
	const previous = process.env.ALLOW_GROUP_TASK_EDITS;
	try {
		delete process.env.ALLOW_GROUP_TASK_EDITS;
		await store.apply(input, plan([action()]));
		const task = (await store.read()).tasks[0];
		if (!task) throw new Error("Missing fixture");
		const request = {
			...input,
			userId: 8,
			messageId: 2,
			text: "Omite enlaces en el reporte",
		};
		const update = plan([
			{
				type: "update",
				id: task.id,
				instruction: `${task.instruction}. Omite enlaces.`,
				evidence: request.text,
			},
		]);
		await expect(store.apply(request, update)).rejects.toThrow("propias");
		process.env.ALLOW_GROUP_TASK_EDITS = "true";
		await expect(
			store.apply({ ...request, chatId: -100 }, update),
		).rejects.toThrow();
		await store.apply(request, update);
		expect((await store.read()).tasks[0]?.instruction).toContain(
			"Omite enlaces",
		);
		await store.apply(
			{ ...input, messageId: 3, text: "Prefiero respuestas breves" },
			plan([
				{
					type: "prefer",
					evidence: "Prefiero respuestas breves",
					preference: {
						kind: "style",
						instruction: "Respuestas breves",
						topics: ["general"],
					},
				},
			]),
		);
		const pref = (await store.read()).preferences[0];
		if (!pref) throw new Error("Missing fixture");
		await expect(
			store.apply(
				{ ...request, messageId: 4, text: "borra" },
				plan([{ type: "cancel", ids: [pref.id], evidence: "borra" }]),
			),
		).rejects.toThrow("propias");
		await store.apply(
			{ ...request, messageId: 5, text: "borra" },
			plan([{ type: "cancel", ids: [task.id], evidence: "borra" }]),
		);
		expect((await store.read()).tasks[0]?.status).toBe("cancelled");
	} finally {
		if (previous === undefined) delete process.env.ALLOW_GROUP_TASK_EDITS;
		else process.env.ALLOW_GROUP_TASK_EDITS = previous;
	}
});

test("content edits reject expired tasks and unverified evidence without writing", async () => {
	await store.apply(input, plan([action()]));
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing fixture");
	const before = await readFile(store.path, "utf8");
	await expect(
		store.apply(
			{ ...input, messageId: 2 },
			plan([
				{
					type: "update",
					id: task.id,
					instruction: "Otra cosa",
					evidence: "invented",
				},
			]),
		),
	).rejects.toThrow();
	now = task.expiresAt + 1;
	await expect(
		store.apply(
			{ ...input, messageId: 3 },
			plan([
				{
					type: "update",
					id: task.id,
					instruction: "Otra cosa",
					evidence: input.text,
				},
			]),
		),
	).rejects.toThrow("activa");
	expect(await readFile(store.path, "utf8")).toBe(before);
});

test("extension conversation keeps the draft across restart and adds a day to the existing deadline", async () => {
	await store.apply(input, plan([action()]));
	const original = (await store.read()).tasks[0];
	if (!original) throw new Error("Missing fixture");
	now = localTime("2026-10-24", "08:44");
	const opening = "Perfecto. ¿Podemos probar extenderla ahora?";

	const first = await handleCommitmentRequest(
		{ ...input, messageId: 2, text: opening },
		{
			store,
			now: () => now,
			interpret: async () =>
				plan([], {
					clarification: "¿Cuántos días más quieres añadir al reporte?",
				}),
		},
	);
	expect(first).toContain("Nothing saved");
	expect((await store.read()).pending[0]?.text).toBe(opening);
	const reloaded = new CommitmentStore(store.path, () => now);
	const followup = "Digamos 1 día más";
	const second = await handleCommitmentRequest(
		{ ...input, messageId: 3, text: followup },
		{
			store: reloaded,
			now: () => now,
			interpret: async (request, context) => {
				expect(request.text).toContain(opening);
				expect(request.text).toContain(followup);
				expect(JSON.parse(context).pendingRequest).toBe(opening);
				expect(JSON.parse(context).requestDate).toBe("2026-10-24");
				return plan([
					{ type: "extend", ids: [original.id], days: 1, evidence: followup },
				]);
			},
		},
	);
	expect(second).toContain("saved successfully");
	expect((await reloaded.read()).tasks[0]?.expiresAt).toBe(
		localTime("2026-11-23", "21:02"),
	);
	expect((await reloaded.read()).pending).toHaveLength(0);
	const after = await readFile(store.path, "utf8");
	await reloaded.apply(
		{ ...input, messageId: 3, text: followup },
		plan([{ type: "extend", ids: [original.id], days: 1, evidence: followup }]),
	);
	expect(await readFile(store.path, "utf8")).toBe(after);
});

test("extensions respect the rolling month cap and cannot revive cancelled or expired tasks", async () => {
	await store.apply(input, plan([action()]));
	const original = (await store.read()).tasks[0];
	if (!original) throw new Error("Missing fixture");
	const extend = plan([
		{ type: "extend", ids: [original.id], days: 1, evidence: "un día más" },
	]);
	const before = await readFile(store.path, "utf8");
	await expect(
		store.apply({ ...input, messageId: 2, text: "un día más" }, extend),
	).rejects.toThrow("mes calendario");
	expect(await readFile(store.path, "utf8")).toBe(before);
	now = original.expiresAt + 1;
	await expect(
		store.apply({ ...input, messageId: 2, text: "un día más" }, extend),
	).rejects.toThrow("venció");
});

test("withdrawing a clarification clears only that user's draft, not the task", async () => {
	await store.apply(input, plan([action()]));
	await handleCommitmentRequest(
		{ ...input, messageId: 2, text: "¿Podemos extenderla?" },
		{
			store,
			now: () => now,
			interpret: async () => plan([], { clarification: "¿Cuántos días?" }),
		},
	);
	const before = (await store.read()).tasks;
	const result = await handleCommitmentRequest(
		{ ...input, messageId: 3, text: "Deja seguir trabajando" },
		{
			store,
			now: () => now,
			interpret: async () => plan([], { discardPending: true }),
		},
	);
	expect(result).toContain("withdrawn");
	expect((await store.read()).pending).toHaveLength(0);
	expect((await store.read()).tasks).toEqual(before);
	let called = false;
	await handleCommitmentRequest(
		{ ...input, messageId: 4, text: "1 día más" },
		{
			store,
			now: () => now,
			interpret: async () => {
				called = true;
				return plan([]);
			},
		},
	);
	expect(called).toBe(true);
});

test("Juan's request reaches interpretation without trigger words and confirmation does not duplicate tasks", async () => {
	await store.apply(input, plan([action()]));
	const before = (await store.read()).tasks[0];
	if (!before) throw new Error("Missing fixture");
	const previous = process.env.ALLOW_GROUP_TASK_EDITS;
	process.env.ALLOW_GROUP_TASK_EDITS = "true";
	try {
		const text =
			"Incluye las posibilidades de lluvia a la hora de los juegos en el reporte de las 7am";
		let calls = 0;
		const services = {
			store,
			now: () => now,
			interpret: async (request: RequestIdentity, context: string) => {
				calls++;
				if (request.text === text) {
					expect(JSON.parse(context).sharedTaskManagement).toBe(true);
					return plan([
						{
							type: "update",
							id: before.id,
							instruction:
								before.instruction +
								". Incluye probabilidades de lluvia por ciudad y hora de cada juego.",
							evidence: text,
						},
					]);
				}
				expect(JSON.parse(context).recentConversation[0].text).toBe(text);
				return plan([], { list: true });
			},
		};
		const result = await handleCommitmentRequest(
			{ ...input, userId: 8, messageId: 2, text },
			services,
		);
		expect(result).toContain("saved successfully");
		const after = (await store.read()).tasks[0];
		expect(after?.instruction).toContain("lluvia");
		expect(after?.expiresAt).toBe(before.expiresAt);
		expect(after?.schedule).toEqual(before.schedule);
		await handleCommitmentRequest(
			{
				...input,
				userId: 8,
				messageId: 3,
				text: "Sí, a eso me refería.",
				recentConversation: [{ role: "user", userId: 8, text }],
			},
			services,
		);
		expect(calls).toBe(2);
		expect((await store.read()).tasks).toHaveLength(1);
		expect((await store.read()).tasks[0]).toEqual(after);
	} finally {
		if (previous === undefined) delete process.env.ALLOW_GROUP_TASK_EDITS;
		else process.env.ALLOW_GROUP_TASK_EDITS = previous;
	}
});

test("manual execution uses a saved task once without advancing its schedule or changing its state", async () => {
	await store.apply(input, plan([action()]));
	const before = structuredClone((await store.read()).tasks);
	const task = before[0];
	if (!task) throw new Error("Missing task");
	const request = {
		...input,
		messageId: 2,
		text: "DemoBot, intenta el reporte de nuevo.",
	};
	let runs = 0;
	const replies: string[] = [];
	const services = {
		store,
		now: () => now,
		interpret: async () =>
			plan([], { run: { taskId: task.id, evidence: request.text } }),
	};
	const execution = {
		run: async (selected: typeof task) => {
			runs++;
			expect(selected.id).toBe(task.id);
			expect(selected.lastOccurrence).toBeUndefined();
		},
		reply: (text: string) => {
			replies.push(text);
		},
	};
	await handleCommitmentRequest(request, services, execution);
	await handleCommitmentRequest(request, services, execution);
	expect(runs).toBe(1);
	expect(replies[0]).toContain("ya se procesó");
	expect((await store.read()).tasks).toEqual(before);
});

test("a corrected report run carries the change resolved by the conversation check", async () => {
	await store.apply(input, plan([action()]));
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing task");
	const text = "¿Dónde está la tabla corregida?";
	for (const [index, [proposed, reviewed, expected]] of (
		[
			["Verde segundo", "Verde va de segundo", "Verde va de segundo"],
			["Verde segundo", undefined, "Verde segundo"],
			[undefined, undefined, undefined],
			["", null, undefined],
		] as const
	).entries()) {
		const received: unknown[] = [];
		await handleCommitmentRequest(
			{
				...input,
				messageId: 50 + index,
				text,
				recentConversation: [
					{ role: "user", text: "Verde va de segundo, corrige la imagen" },
				],
			},
			{
				store,
				now: () => now,
				interpret: async () =>
					plan([], {
						run: { taskId: task.id, evidence: text, correction: proposed },
					}),
				reviewDraft: async () => ({
					kind: "run",
					taskId: task.id,
					evidence: text,
					correction: reviewed,
				}),
			},
			{
				run: async (_task, _recordPhoto, correction) => {
					received.push(correction);
				},
				reply: () => {},
			},
		);
		expect(received).toEqual([expected]);
	}
});

test("manual execution rejects wrong-chat, inactive and fabricated targets and forged evidence", async () => {
	await store.apply(input, plan([action()]));
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("Missing task");
	for (const variant of ["wrong-chat", "inactive", "missing", "evidence"]) {
		await store.transaction((s) => {
			const t = s.tasks[0];
			if (t) {
				t.chatId = variant === "wrong-chat" ? -100 : input.chatId;
				t.status = variant === "inactive" ? "cancelled" : "active";
			}
		});
		let runs = 0;
		const replies: string[] = [];
		await handleCommitmentRequest(
			{ ...input, messageId: 2, text: "Corre el reporte." },
			{
				store,
				now: () => now,
				interpret: async () =>
					plan([], {
						run: {
							taskId: variant === "missing" ? "unknown" : task.id,
							evidence:
								variant === "evidence" ? "invented" : "Corre el reporte.",
						},
					}),
			},
			{
				run: async () => {
					runs++;
				},
				reply: (t) => {
					replies.push(t);
				},
			},
		);
		expect(runs).toBe(0);
		expect(replies).toHaveLength(1);
	}
});

test("chat conversation delivers the scheduled report image directly and resumes ordinary chat", async () => {
	const { processConversation, defaultConversationDependencies } = await import(
		"../src/adapters/telegram/conversation.ts"
	);
	const { makeMockContext } = await import("./helpers/telegram-mock.ts");
	const { backgroundTasks } = await import("../src/background-tasks.ts");
	const { loadSensory } = await import("../src/memory/sensory.ts");
	await store.apply(input, plan([action()]));
	const before = structuredClone((await store.read()).tasks);
	const task = before[0];
	if (!task) throw new Error("Missing task");
	const report =
		"Resultados: 8-3 y 9-5. Tabla: Licey y Gigantes 4-2. Juegos: 16:00, 18:00, 19:30. Lluvia: 60%, 28%, 34%/27%.";
	let runCalls = 0;
	let behaviorCalls = 0;
	let chatCalls = 0;
	const turns = [
		"Muy bien.",
		"DemoBot, intenta el reporte de nuevo. Te levanté algunas restricciones. Veamos qué tal funciona ahora.",
		"Gracias.",
	];
	const services: typeof defaultConversationDependencies = {
		...defaultConversationDependencies,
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
		commitments: ((request, _defaults, execution) =>
			handleCommitmentRequest(
				request,
				{
					store,
					now: () => now,
					interpret: async () =>
						request.messageId === 102
							? plan([], { run: { taskId: task.id, evidence: request.text } })
							: plan([]),
					reviewDraft: async ({ latestMessage }) => ({
						kind: "run",
						taskId: task.id,
						evidence: latestMessage,
					}),
				},
				execution,
			)) as typeof handleCommitmentRequest,
		scheduled: async () => {
			runCalls++;
			return {
				text: report,
				image: Buffer.from("report image"),
				observation: {
					evidence: ["Verified tool evidence"],
					persona: "Persona",
					checkedAt: now,
				},
			};
		},
		behaviors: async (_api, selected, observation) => {
			behaviorCalls++;
			expect(selected.id).toBe(task.id);
			expect(observation.evidence).toEqual(["Verified tool evidence"]);
		},
		generate: async () => {
			chatCalls++;
			return "De acuerdo.";
		},
	};
	for (let i = 0; i < turns.length; i++) {
		const text = turns[i] ?? "";
		const { ctx, spies } = makeMockContext({
			chatId: input.chatId,
			chatType: "group",
			from: { id: input.userId, first_name: "Ejemplo" },
			messageId: 101 + i,
			text,
		});
		const captions: string[] = [];
		ctx.replyWithPhoto = async (_photo, options) => {
			captions.push(options?.caption ?? "");
			return { message_id: 50 } as never;
		};
		expect(await processConversation(ctx, text, "Ejemplo", {}, services)).toBe(
			true,
		);
		expect(spies.replies.map((r) => r.text)).toEqual([
			...(i === 1 ? [] : ["De acuerdo."]),
		]);
		expect(captions).toEqual(i === 1 ? [report] : []);
	}
	expect(runCalls).toBe(1);
	expect(behaviorCalls).toBe(1);
	expect(chatCalls).toBe(2);
	expect((await store.read()).tasks).toEqual([
		{ ...task, reportPhotoIds: [50] },
	]);
	expect(
		(await loadSensory(input.chatId)).messages.some(
			(m) => m.role === "model" && m.content === report,
		),
	).toBe(true);
	await backgroundTasks.drain();
});

test("only a grounded repeat in this chat can claim a saved report from a proposed draft", async () => {
	const format = {
		delivery: "image_only" as const,
		canvas: { width: 808, height: 1280 },
		description: "Tabla con marcadores y sedes",
	};
	await store.apply(input, plan([{ ...action(), format }]));
	const [task] = (await store.read()).tasks;
	if (!task) throw Error("Missing report");
	for (const [i, kind] of [
		"run",
		"independent",
		"unknown",
		"forged",
		"clarify",
		"error",
	].entries()) {
		const text = kind === "independent" ? "Dibújame una pelota" : "Again.";
		const recentConversation = [
			{
				role: "model",
				text: "Resultados y clasificación.",
				reportTaskId: task.id,
			},
		];
		let review:
			| import("../src/commitments/requests.ts").ReviewReportDraft
			| undefined;
		let runs = 0;
		let replies = 0;
		await handleCommitmentRequest(
			{ ...input, messageId: i + 2, text, recentConversation },
			{
				store,
				now: () => now,
				interpret: async () => plan([]),
				reviewDraft: async (context, draft) => {
					expect(context.latestMessage).toBe(text);
					expect(context.recentConversation).toEqual(recentConversation);
					expect(context.tasks.map((t) => t.id)).toEqual([task.id]);
					expect(draft).toContain("draw");
					if (kind === "error") throw Error("Unavailable");
					if (kind === "clarify" || kind === "independent") return { kind };
					return {
						kind: "run",
						taskId: kind === "unknown" ? "missing" : task.id,
						evidence: kind === "forged" ? "draw" : text,
					};
				},
			},
			{
				onReportReview: (f) => {
					review = f;
				},
				run: async (selected) => {
					expect(selected.reportImage).toEqual(format);
					runs++;
				},
				reply: () => {
					replies++;
				},
			},
		);
		if (!review) throw Error("Missing eligibility check");
		const handle = await review("draw an empty scoreboard");
		expect(runs).toBe(0);
		await handle?.();
		expect(runs).toBe(kind === "run" ? 1 : 0);
		expect(replies).toBe(
			["independent", "run", "error"].includes(kind) ? 0 : 1,
		);
		if (kind === "run") {
			await handle?.();
			expect(runs).toBe(1);
		}
	}
	expect((await store.read()).tasks).toEqual([task]);
});

test("manual run permission is enforced when shared group management is disabled", async () => {
	const previous = process.env.ALLOW_GROUP_TASK_EDITS;
	process.env.ALLOW_GROUP_TASK_EDITS = "false";
	try {
		await store.apply(input, plan([action()]));
		const task = (await store.read()).tasks[0];
		if (!task) throw new Error("Missing task");
		let runs = 0;
		await handleCommitmentRequest(
			{ ...input, userId: 8, messageId: 2, text: "Corre el reporte." },
			{
				store,
				now: () => now,
				interpret: async () =>
					plan([], { run: { taskId: task.id, evidence: "Corre el reporte." } }),
			},
			{
				run: async () => {
					runs++;
				},
				reply: () => {},
			},
		);
		expect(runs).toBe(0);
	} finally {
		if (previous === undefined) delete process.env.ALLOW_GROUP_TASK_EDITS;
		else process.env.ALLOW_GROUP_TASK_EDITS = previous;
	}
});

test("a report design can be inspected and saved in the same turn with direct user evidence", async () => {
	await store.apply(input, plan([action()]));
	const [original] = (await store.read()).tasks;
	if (!original) throw new Error("missing fixture");
	const text = "Usa esa composición para el boletín";
	const instruction = `${original.instruction}. Imagen vertical 2:3, con encabezado verde y dos columnas.`;
	const contexts: Array<{ canDescribeReference: boolean }> = [];
	const result = await handleCommitmentRequest(
		{
			...input,
			text,
			messageId: 2,
			referenceImage: { size: "720×1080 px (2:3)" },
		},
		{
			store,
			now: () => now,
			interpret: async (request, context) => {
				expect(request.text).toBe(text);
				const parsed = JSON.parse(context);
				contexts.push(parsed);
				expect(parsed.referenceImage.size).toContain("2:3");
				if (parsed.canDescribeReference)
					return plan([], { needsVisualDescription: true });
				expect(parsed.referenceImage.description).toBe(
					"Green header, two columns",
				);
				return plan([
					{
						type: "update",
						id: original.id,
						instruction,
						evidence: text,
						format: {
							delivery: "image_and_text",
							canvas: { width: 720, height: 1080 },
							description: "Green header, two columns",
						},
					},
				]);
			},
		},
		{
			describeReference: async () => "Green header, two columns",
			run: async () => {},
			reply: () => {},
		},
	);
	expect(contexts.map((c) => c.canDescribeReference)).toEqual([true, false]);
	expect(result).toContain("saved successfully");
	expect((await store.read()).tasks).toMatchObject([
		{
			id: original.id,
			reportImage: {
				canvas: { width: 720, height: 1080 },
				description: "Green header, two columns",
			},
			instruction,
			evidence: text,
			expiresAt: original.expiresAt,
			schedule: original.schedule,
		},
	]);
});

test("a missing layout keeps the current report and lets its author supply the reference", async () => {
	await store.apply(input, plan([action()]));
	const [original] = (await store.read()).tasks;
	if (!original) throw new Error("Missing report");
	const update =
		"Reusa el mismo diseño de la planilla que te envié la semana pasada.";
	const request = { ...input, text: update, messageId: 2 };
	const reply = await handleCommitmentRequest(request, {
		store,
		now: () => now,
		interpret: async () => plan([], { needsVisualDescription: true }),
	});
	expect(reply).toContain("volver a adjuntar la imagen");
	expect((await store.read()).tasks).toEqual([original]);
	expect((await store.read()).pending[0]?.text).toBe(update);

	const caption = "Aquí está la referencia.";
	const description =
		"Encabezado verde, resultados a la izquierda y próximos juegos a la derecha";
	await handleCommitmentRequest(
		{ ...input, text: caption, messageId: 3, referenceImage: { description } },
		{
			store,
			now: () => now,
			interpret: async (_request, context) => {
				expect(JSON.parse(context).pendingRequest).toBe(update);
				return plan([
					{
						type: "update",
						id: original.id,
						evidence: caption,
						format: { delivery: "image_only", description },
					},
				]);
			},
		},
	);
	expect((await store.read()).tasks[0]).toMatchObject({
		reportImage: { delivery: "image_only", description },
		schedule: original.schedule,
	});
});

test.each(["Sí", "Así mismo", "Adelante con ese formato"])(
	"the first affirmative response retains the pending proposal across reload: %s",
	async (text) => {
		await store.apply(input, plan([action()]));
		const [task] = (await store.read()).tasks;
		if (!task) throw new Error("missing fixture");
		const question =
			"¿Quieres aplicar el formato vertical al boletín de la mañana?";
		await handleCommitmentRequest(
			{ ...input, messageId: 2, text: "¿Y el formato del boletín?" },
			{
				store,
				now: () => now,
				interpret: async () => plan([], { clarification: question }),
			},
		);
		store = new CommitmentStore(store.path, () => now);
		const instruction = `${task.instruction}. Imagen en formato vertical.`;
		await handleCommitmentRequest(
			{ ...input, messageId: 3, text },
			{
				store,
				now: () => now,
				interpret: async (_request, context) => {
					expect(JSON.parse(context)).toMatchObject({
						latestMessage: text,
						pendingQuestion: question,
					});
					return plan([
						{
							type: "update",
							id: task.id,
							instruction,
							evidence: text,
							format: { delivery: "image_and_text", canvas: "mobile" },
						},
					]);
				},
			},
		);
		const state = await store.read();
		expect(state.pending).toHaveLength(0);
		expect(state.tasks[0]).toMatchObject({
			id: task.id,
			reportImage: { canvas: "mobile" },
			instruction,
			evidence: text,
			schedule: task.schedule,
			expiresAt: task.expiresAt,
		});
	},
);

test("a mobile image-only report survives separate chat edits, clock changes, renewal and restart", async () => {
	const {
		generateScheduledDelivery,
		runScheduledTasks,

		scheduledGenerationServices,
	} = await import("../src/commitments/runner.ts");
	const { generateScheduledImage } = await import(
		"../src/commitments/image.ts"
	);
	let messageId = 0;
	async function turn(text: string, change: Record<string, unknown>) {
		const result = await handleCommitmentRequest(
			{ ...input, messageId: ++messageId, text },
			{
				store,
				now: () => now,
				interpret: async () => plan([{ ...change, evidence: text }]),
			},
		);
		expect(result).toContain("saved successfully");
		store = new CommitmentStore(store.path, () => now);
	}
	await turn(input.text, { ...action(), format: { delivery: "text" } });
	const original = (await store.read()).tasks[0];
	if (!original) throw new Error("missing report");
	const update = { type: "update", id: original.id };
	await turn("La clasificación, mándala también como foto.", {
		...update,
		format: {
			delivery: "image_and_text",
			description: "Tabla de posiciones con encabezado azul",
		},
	});
	await turn("Haz que se lea bien en el celular.", {
		...update,
		format: { canvas: "mobile" },
	});
	await turn("Con la lámina basta. Quita lo que escribes debajo.", {
		...update,
		format: { delivery: "image_only" },
	});
	await turn("De ahora en adelante incluye también los partidos de hoy.", {
		...update,
		instruction: "Resultados de ayer y partidos de hoy",
		format: {},
	});
	await turn("Mejor a las ocho.", { ...update, time: "08:00", format: {} });
	const current = (await store.read()).tasks[0];
	expect(current).toMatchObject({
		id: original.id,
		expiresAt: original.expiresAt,
		searchQuery: original.searchQuery,
		domains: original.domains,
		schedule: { ...original.schedule, time: "08:00" },
		reportImage: {
			canvas: "mobile",
			delivery: "image_only",
			description: "Tabla de posiciones con encabezado azul",
		},
	});
	await turn("Continúa otro mes.", { type: "renew", ids: [original.id] });
	const photos: number[] = [];
	const data: string[] = [];
	const pixel = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=",
		"base64",
	);
	const portrait = await new Bun.Image(pixel).resize(64, 96).png().buffer();
	const api = {
		sendPhoto: async (
			_chat: number,
			_photo: unknown,
			options?: { caption?: string },
		) => {
			expect(options?.caption).toBeUndefined();
			photos.push(now);
			return { message_id: 500 + photos.length } as never;
		},
		sendMessage: async () => {
			throw new Error("unexpected Telegram text");
		},
	};
	const errors: string[] = [];
	for (const day of ["2026-10-23", "2026-10-24"]) {
		now = localTime(day, "08:00");
		store = new CommitmentStore(store.path, () => now);
		await runScheduledTasks({
			store,
			now: () => now,
			isOff: () => false,
			isSleeping: () => false,
			isAllowed: () => true,
			record: async () => {},
			alert: async (message) => {
				errors.push(message);
			},
			generate: (task) =>
				generateScheduledDelivery(task, {
					...scheduledGenerationServices,
					store,
					now: () => now,
					planImage: async () => {
						throw new Error("reinterpreted a saved format");
					},
					retrieve: async () => ({
						relevantFacts: [],
						relevantEpisodes: [],
						permanentFacts: [],
						relationshipMemory: null,
						recentChapters: [],
						activeNames: [],
						mentionedNames: [],
					}),
					assemble: async () => "Persona",
					review: async () => undefined,
					web: {
						isEnabled: () => false,
						search: async () => "Equipo Azul 3–2 Equipo Verde",
						read: async () => "Tabla de hoy",
						context: async () => "",
						refreshHeadlines: async () => {},
					},
					weather: {
						isEnabled: () => false,
						instructions: () => "",
						lookup: async () => "unavailable",
					},
					generate: async (_system, messages) => {
						expect(messages[0]?.content).toContain("partidos de hoy");
						expect(messages[0]?.content).toContain("Tabla de posiciones");
						return `${day} Equipo Azul 3–2 Equipo Verde.`;
					},
					image: (visual, report) =>
						generateScheduledImage(
							visual,
							report,
							async (prompt, _ref, options) => {
								expect(options?.dimensions).toEqual({
									width: 1024,
									height: 1536,
								});
								expect(prompt).toContain("Stack sections vertically");
								data.push(report);
								return portrait;
							},
							async () => null,
						),
				}),
			deliver: async (chatId, message) => {
				expect(message.image).toBeDefined();
				expect(
					await new Bun.Image(message.image as Buffer).metadata(),
				).toMatchObject({ width: 1024, height: 1536 });
				return deliverScheduledMessage(api, chatId, message);
			},
		});
	}
	expect(errors).toEqual([]);
	expect(photos).toHaveLength(2);
	expect((await store.read()).tasks[0]?.reportPhotoIds).toEqual([501, 502]);
	for (const isBot of [true, false]) {
		await handleCommitmentRequest(
			{
				...input,
				messageId: ++messageId,
				text: "Esta lámina",
				replyContext: { text: "", isBot, messageId: 501 },
			},
			{
				store,
				now: () => now,
				interpret: async (_latest, context) => {
					expect(JSON.parse(context).repliedReportId).toBe(
						isBot ? original.id : undefined,
					);
					return plan([]);
				},
			},
		);
	}
	expect(data).toEqual([
		"2026-10-23 Equipo Azul 3–2 Equipo Verde.",
		"2026-10-24 Equipo Azul 3–2 Equipo Verde.",
	]);
	await turn("Incluye de nuevo el texto debajo.", {
		...update,
		format: { delivery: "image_and_text" },
	});
	expect((await store.read()).tasks[0]?.reportImage).toMatchObject({
		canvas: "mobile",
		description: "Tabla de posiciones con encabezado azul",
		delivery: "image_and_text",
	});
	await turn("En adelante, envíamelo escrito sin imagen.", {
		...update,
		format: { delivery: "text" },
	});
	expect((await store.read()).tasks[0]?.reportImage).toBeNull();
});

test.each(["run", "edit", "replace"] as const)(
	"a v2 report is interpreted from its original instruction once before first %s",
	async (first) => {
		await store.apply(input, plan([action()]));
		const state = await store.read();
		const task = state.tasks[0];
		if (!task) throw new Error("missing task");
		task.instruction =
			"Resultados diarios. Solo la lámina, pensada para leer en un teléfono.";
		delete task.reportImage;
		await writeFile(
			store.path,
			JSON.stringify({ schemaVersion: 2, data: state }),
		);
		let calls = 0;
		const expected = {
			delivery: "image_only",
			canvas: "mobile",
			description: "Resultados diarios",
		} as const;
		const reopen = () =>
			new CommitmentStore(
				store.path,
				() => now,
				async (old) => {
					expect(old.instruction).toBe(task.instruction);
					calls++;
					return expected;
				},
			);
		store = reopen();
		if (first === "run") await store.resolveReportImage(task);
		const evidence = "Agrega los juegos que vienen";
		const edit =
			first === "replace"
				? { ...action("08:00"), replaceId: task.id }
				: {
						type: "update",
						id: task.id,
						instruction: "Resultados y próximos juegos",
					};
		await store.apply(
			{ ...input, text: evidence, messageId: 2 },
			plan([{ ...edit, format: {}, evidence }]),
		);
		const restarted = reopen();
		const active = (await restarted.read()).tasks.find(
			(t) => t.status === "active",
		);
		if (!active) throw new Error("missing active task");
		expect(active.reportImage).toEqual(expected);
		expect(await restarted.resolveReportImage(active)).toEqual(expected);
		expect(calls).toBe(1);
	},
);

test("an old active report can be edited after many replacements and large reports cannot overflow its edit receipt", async () => {
	await store.apply(input, plan([action()]));
	const original = (await store.read()).tasks[0];
	if (!original) throw new Error("missing task");
	await store.transaction((state) => {
		for (let i = 0; i < 35; i++)
			state.tasks.push({
				...original,
				id: `archived-${i}`,
				status: "cancelled",
			});
		original.lastMessage = "x".repeat(32000);
		const task = state.tasks[0];
		if (task) {
			task.lastMessage = original.lastMessage;
			task.behaviorEvents = Array.from({ length: 45 }, (_, i) => ({
				behaviorId: "demo",
				eventKey: String(i),
				date: "2026-10-20",
				summary: "e".repeat(1000),
				status: "sent",
				attempts: [now],
				updatedAt: now,
			}));
		}
	});
	const result = await handleCommitmentRequest(
		{ ...input, messageId: 2, text: "Una hora más tarde" },
		{
			store,
			now: () => now,
			interpret: async (_request, context) => {
				const { tasks } = JSON.parse(context);
				expect(tasks).toHaveLength(30);
				const task = tasks.find((t: { id: string }) => t.id === original.id);
				expect(task).toBeDefined();
				expect(task.behaviorEvents).toBeUndefined();
				return plan([
					{
						type: "update",
						id: original.id,
						time: "08:00",
						format: {},
						evidence: "Una hora más tarde",
					},
				]);
			},
		},
	);
	expect(result).toContain("saved successfully");
	expect(result).not.toContain("behaviorEvents");
	const saved = (await store.read()).tasks[0];
	expect(saved?.schedule.time).toBe("08:00");
	expect(saved?.behaviorEvents).toHaveLength(45);
});

test("a failed legacy interpretation and a rejected batch leave the v2 task untouched", async () => {
	await store.apply(input, plan([action()]));
	const state = await store.read();
	const task = state.tasks[0];
	if (!task) throw new Error("missing task");
	delete task.reportImage;
	const original = JSON.stringify({ schemaVersion: 2, data: state });
	await writeFile(store.path, original);
	const failing = new CommitmentStore(
		store.path,
		() => now,
		async () => {
			throw new Error("unavailable");
		},
	);
	await expect(failing.resolveReportImage(task)).rejects.toThrow("unavailable");
	const update = {
		type: "update",
		id: task.id,
		evidence: "ajusta",
		format: { delivery: "image_only" },
	};
	const usable = new CommitmentStore(
		store.path,
		() => now,
		async () => null,
	);
	await expect(
		usable.apply(
			{ ...input, messageId: 2, text: "ajusta" },
			plan([update, { type: "cancel", ids: ["missing"], evidence: "ajusta" }]),
		),
	).rejects.toThrow();
	expect(await readFile(store.path, "utf8")).toBe(original);
});

test("source edits validate only new domains and a calendar replacement inherits omitted sources and image settings", async () => {
	await store.apply(
		input,
		plan([
			{ ...action(), format: { delivery: "image_only", canvas: "mobile" } },
		]),
	);
	const task = (await store.read()).tasks[0];
	if (!task) throw new Error("missing report");
	const change = {
		type: "update",
		id: task.id,
		format: {},
		domains: [...task.domains, "example.org"],
	};
	const attempted = await handleCommitmentRequest(
		{
			...input,
			text: "Usa esa otra página también.",
			voice: true,
			messageId: 2,
		},
		{
			store,
			now: () => now,
			interpret: async () =>
				plan([{ ...change, evidence: "Usa esa otra página también." }]),
		},
	);
	expect(attempted).toContain("Nothing saved");
	expect((await store.read()).tasks[0]?.domains).toEqual(task.domains);
	const confirmed = await handleCommitmentRequest(
		{ ...input, text: "example.org", messageId: 3 },
		{
			store,
			now: () => now,
			interpret: async () => plan([{ ...change, evidence: "example.org" }]),
		},
	);
	expect(confirmed).toContain("saved successfully");
	const revised = action("06:00");
	const replacement = await store.apply(
		{ ...input, text: "Pásalo a los lunes", messageId: 4 },
		plan([
			{
				...revised,
				task: {
					...revised.task,
					domains: undefined,
					schedule: { ...revised.task.schedule, weekdays: [1] },
				},
				replaceId: task.id,
				evidence: "Pásalo a los lunes",
				format: {},
			},
		]),
	);
	expect(replacement).toContain("example.org");
	const active = (await store.read()).tasks.find((t) => t.status === "active");
	expect(active?.domains).toEqual([...task.domains, "example.org"]);
	expect(active?.reportImage).toEqual(task.reportImage);
});

test("readability edits preserve a saved exact portrait size and accept a new explicit size", async () => {
	const size = { width: 808, height: 1280 };
	await store.apply(
		input,
		plan([
			{
				...action(),
				format: {
					delivery: "image_only",
					description: "Tabla de resultados",
					canvas: size,
				},
			},
		]),
	);
	const [task] = (await store.read()).tasks;
	if (!task) throw new Error("Missing report");
	for (const [i, edit] of [
		{
			text: "Me cuesta leerlo en el teléfono, quita el marco",
			format: {
				canvas: "mobile",
				description: "Tabla de resultados sin marco con letra grande",
			},
			expected: size,
		},
		{
			text: "Ahora hazlo de 900 por 1440",
			format: { canvas: { width: 900, height: 1440 } },
			expected: { width: 900, height: 1440 },
		},
	].entries()) {
		await store.apply(
			{ ...input, messageId: i + 2, text: edit.text },
			plan([
				{
					type: "update",
					id: task.id,
					format: edit.format,
					evidence: edit.text,
				},
			]),
		);
		expect((await store.read()).tasks[0]).toMatchObject({
			reportImage: {
				delivery: "image_only",
				canvas: edit.expected,
				description: "Tabla de resultados sin marco con letra grande",
			},
			nextRunAt: task.nextRunAt,
		});
	}
});

test("retrying a failed answer about a report does not claim the saved report", async () => {
	await store.apply(input, plan([action()]));
	const [task] = (await store.read()).tasks;
	if (!task) throw Error("Missing report");
	const failure = "No logré verificar los datos.";
	const recentConversation = [
		{ role: "model", text: "[Foto] Tabla de la liga", reportTaskId: task.id },
		{
			role: "user",
			userId: input.userId,
			text: "¿Quién anda cerca de pasar de ronda?",
		},
		{ role: "model", text: failure },
	];
	const before = await store.read();
	for (const [i, text] of [
		"Prueba una vez más.",
		"Dale, a ver si ahora sí.",
	].entries()) {
		let reviewed = false;
		const result = await handleCommitmentRequest(
			{
				...input,
				messageId: 2 + i,
				text,
				recentConversation,
				replyContext: { text: failure, isBot: true },
			},
			{
				store,
				now: () => now,
				interpret: async () =>
					plan([], { run: { taskId: task.id, evidence: text } }),
				reviewDraft: async (context, draft) => {
					expect(context.latestMessage).toBe(text);
					expect(context.recentConversation).toEqual(recentConversation);
					expect(context.replyContext?.text).toBe(failure);
					expect(draft).toBeUndefined();
					reviewed = true;
					return { kind: "independent" };
				},
			},
			{
				onReportReview: () => {
					throw Error("Already reviewed");
				},
				reply: () => {
					throw Error("Unexpected agenda reply");
				},
				run: async () => {
					throw Error("Unexpected report");
				},
			},
		);
		expect(reviewed).toBe(true);
		expect(result).toContain("Answer the conversational request");
		expect(await store.read()).toEqual(before);
	}
});
