import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	generateScheduledDelivery,
	observeScheduledEvent,
	scheduledGenerationServices,
} from "../src/commitments/runner.ts";
import { taskSchema } from "../src/commitments/schema.ts";
import { CommitmentStore } from "../src/commitments/store.ts";
import { OngoingEvents } from "../src/ongoing-events.ts";
import { requestPlugin } from "../src/plugins/http.ts";
import { loadPlugins } from "../src/plugins/loader.ts";
import { buildMessages } from "../src/prompt/history.ts";
import {
	type BotTool,
	ToolExecutor,
	ToolRegistry,
} from "../src/tools/registry.ts";
import { selectPublicTool } from "../src/tools/selection.ts";
import { generateWithWebSearch } from "../src/web-conversation.ts";

const manifest = {
	id: "transit",
	name: "Transit board",
	version: "1.0.0",
	enabled: true,
	type: "http",
	baseUrl: "https://transit.example.org",
	authentication: {
		type: "header",
		name: "X-API-Key",
		env: "PLUGIN_TRANSIT_KEY",
	},
	chats: ["group"],
	modes: ["conversation", "scheduled", "event_watch"],
	instructions: "./instructions.md",
	staleField: "stale",
	updatedAtField: "updated",
	tools: [
		{
			name: "departures",
			description: "Public departures",
			method: "GET",
			path: "/v1/services",
			parameters: {
				date: { type: "string", format: "date" },
				station: { type: "string" },
			},
		},
	],
};
const policy = {
	groupId: -21,
	directChatId: 5,
	isGroup: (id: number) => id === -21,
};
const secret = "synthetic-secret-0123";
const original = process.env.PLUGIN_TRANSIT_KEY;
const call = (args: unknown = {}, name = "departures") =>
	`[TOOL_CALL]${JSON.stringify({ tool: name, arguments: args, notice: "Un momento." })}[/TOOL_CALL]`;
const response = { stale: false, status: "Train A departed at 10:00" };
let root: string;
let tools: BotTool[];
let requests: URL[];
let reply: () => Response;
async function save(data: unknown = manifest) {
	await Bun.write(join(root, "transit/plugin.json"), JSON.stringify(data));
}
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "tool-tests-"));
	process.env.PLUGIN_TRANSIT_KEY = secret;
	await save();
	await Bun.write(
		join(root, "transit/instructions.md"),
		"Provide station times.",
	);
	requests = [];
	reply = () => Response.json(response);
	tools = loadPlugins(root, async (url, headers, signal) => {
		expect(signal.aborted).toBe(false);
		expect(headers["X-API-Key"]).toBe(secret);
		requests.push(url);
		return reply();
	})(-21, "conversation", policy);
});
afterEach(async () => {
	if (original === undefined) delete process.env.PLUGIN_TRANSIT_KEY;
	else process.env.PLUGIN_TRANSIT_KEY = original;
	await rm(root, { recursive: true, force: true });
});
function prepare(text = call()) {
	const result = new ToolExecutor(new ToolRegistry(tools)).prepare(text);
	if (result.error !== undefined) throw new Error(result.error);
	return result;
}
test("manifests are scoped, validated atomically and cannot bind other secrets", async () => {
	await save({ ...manifest, modes: ["scheduled"] });
	const available = loadPlugins(root);
	expect(available(-21, "scheduled", policy)).toHaveLength(1);
	expect(available(5, "scheduled", policy)).toEqual([]);
	expect(available(-22, "scheduled", policy)).toEqual([]);
	expect(available(-21, "conversation", policy)).toEqual([]);
	for (const override of [
		{ enabled: false },
		{ baseUrl: "http://example.org" },
		{ baseUrl: "https://user@example.org" },
		{ authentication: { ...manifest.authentication, env: "OPENAI_API_KEY" } },
		{ tools: [...manifest.tools, ...manifest.tools] },
		{ tools: [{ ...manifest.tools[0], path: "//private.example.org/secret" }] },
		{ tools: [{ ...manifest.tools[0], method: "POST" }] },
		{ instructions: "../instructions.md" },
	]) {
		await save({ ...manifest, ...override });
		expect(loadPlugins(root)(-21, "scheduled", policy)).toEqual([]);
	}
	await save();
	delete process.env.PLUGIN_TRANSIT_KEY;
	expect(loadPlugins(root)(-21, "scheduled", policy)).toEqual([]);
	process.env.PLUGIN_TRANSIT_KEY = secret;
	const path = join(root, "transit/instructions.md");
	await rm(path);
	await symlink(join(root, "transit/plugin.json"), path);
	expect(loadPlugins(root)(-21, "scheduled", policy)).toEqual([]);
});
test("strict calls reject private, malformed, duplicate and unregistered arguments before I/O", async () => {
	const registry = new ToolRegistry(tools);
	expect(() => new ToolRegistry([...tools, ...tools])).toThrow();
	const executor = new ToolExecutor(registry);
	for (const text of [
		call({ date: "2026-02-31" }),
		call({ station: "user@example.org" }),
		call({ station: secret }),
		call({ path: "/other" }),
		call({}, "WEB_READ"),
		call({}, "unknown"),
		call() + call(),
		`text${call()}`,
		"[TOOL_CALL]{bad",
	]) {
		expect(executor.prepare(text).error).toBeDefined();
	}
	expect(requests).toHaveLength(0);
	const valid = executor.prepare(
		call({ station: "A & B", date: "2026-12-16" }),
	);
	if (valid.error !== undefined) throw new Error(valid.error);
	const result = await valid.execute(1000);
	expect(result.content).not.toContain(secret);
	expect(requests[0]?.href).toBe(
		"https://transit.example.org/v1/services?date=2026-12-16&station=A+%26+B",
	);
	expect(
		executor.prepare(call({ date: "2026-12-16", station: "A & B" })).error,
	).toContain("identical");
	expect(requests).toHaveLength(1);
});
test("public transport rejects private destinations and unsafe responses", async () => {
	await expect(
		requestPlugin(
			new URL("https://127.0.0.1/"),
			{},
			new AbortController().signal,
		),
	).rejects.toThrow();
	for (const bad of [
		Response.redirect("https://example.org/"),
		new Response("unauthorized", { status: 401 }),
		new Response("text"),
		Response.json({ echo: secret }),
		Response.json({ large: "x".repeat(65536) }),
		new Response("{", { headers: { "Content-Type": "application/json" } }),
	]) {
		reply = () => bad;
		await expect(prepare().execute(1000)).rejects.toThrow();
	}
	for (const stale of [true, undefined, "false"]) {
		reply = () =>
			Response.json({ ...response, stale, updated: "2026-12-16T10:00:00Z" });
		const result = await prepare().execute(1000);
		expect(result.source).toBeUndefined();
		expect(result.content).not.toContain("Train A");
		expect(result.content).toContain("2026-12-16T10:00:00Z");
	}
});
test("deadline aborts a plugin that ignores cancellation", async () => {
	let signal: AbortSignal | undefined;
	tools = loadPlugins(root, async (_url, _headers, s) => {
		signal = s;
		return new Promise<Response>(() => {});
	})(-21, "conversation", policy);
	await expect(prepare().execute(15)).rejects.toThrow("timed out");
	expect(signal?.aborted).toBe(true);
});
const web = {
	isEnabled: () => false,
	context: async () => "",
	refreshHeadlines: async () => {},
	search: async () => {
		throw new Error("Unexpected search");
	},
};
const chat = {
	web,
	chatId: -21,
	systemPrompt: "Persona",
	messages: [{ role: "user" as const, content: "¿Y el de las diez?" }],
	announce: async () => {
		throw new Error("Unexpected notice");
	},
};
test("model can chain plugin and weather without search, with one notice and no prompt secrets", async () => {
	const notices: string[] = [];
	let step = 0;
	const answer = await generateWithWebSearch({
		...chat,
		plugins: tools,
		weather: {
			isEnabled: () => true,
			instructions: () => "weather",
			lookup: async () => "sunny",
		},
		announce: async (text) => {
			notices.push(text);
		},
		generate: async (system, messages) => {
			expect(system).toContain("Provide station times.");
			expect(system).toContain("departures");
			expect(system + JSON.stringify(messages)).not.toContain(secret);
			if (++step === 1) return call();
			if (step === 2) {
				expect(messages.at(-1)?.content).toContain("Train A departed");
				return '[WEATHER_LOOKUP]{"notice":"Miro","location":"Paris"}[/WEATHER_LOOKUP]';
			}
			expect(messages.at(-1)?.content).toContain("sunny");
			return "Salió a las diez.";
		},
	});
	expect(answer).toBe("Salió a las diez.");
	expect(notices).toEqual(["Un momento."]);
	expect(requests).toHaveLength(1);
});
test("live event review checks fresh structured fields with search disabled", async () => {
	const ongoingEvents = new OngoingEvents(
		async () => ({
			answers: { event: { type: "choice", choice: "identify", confidence: 1 } },
		}),
		async (_system, messages, operation) => {
			if (operation === "ongoing-event-identification")
				return JSON.stringify({ kind: "new", query: "Train A departure" });
			expect(JSON.parse(messages[0]?.content ?? "").sources[0].data).toEqual(
				response,
			);
			return JSON.stringify({
				status: "ended",
				quote: [{ source: 0, path: ["status"], value: response.status }],
				supported: true,
			});
		},
	);
	const run = () =>
		generateWithWebSearch({
			...chat,
			plugins: tools,
			ongoingEvents,
			selectTool: (list, query) =>
				selectPublicTool(list, query, async () => call()),
			generate: async () => "Verificado.",
		});
	expect(await run()).toBe("Verificado.");
	reply = () => Response.json({ ...response, stale: true });
	expect(await run()).not.toBe("Verificado.");
	expect(requests).toHaveLength(2);
});
test("live roundups verify individual records without reproducing a whole JSON response", async () => {
	const services = ["North", "East", "West"].map((line, index) => ({
		line,
		status: "running",
		delay: index,
		details: "x".repeat(210),
	}));
	reply = () => Response.json({ stale: false, services });
	const records = services.map(({ status }, index) => ({
		source: 0,
		path: ["services", index, "status"],
		value: status,
	}));
	const delay = { source: 0, path: ["services", 0, "delay"], value: 0 };
	const draft = "The three lines are running. North is on time.";
	const run = async (
		quote: unknown,
		supported = true,
		omitLines?: string[],
		answer = draft,
	) =>
		generateWithWebSearch({
			...chat,
			plugins: tools,
			ongoingEvents: new OngoingEvents(
				async () => ({
					answers: {
						event: { type: "choice", choice: "identify", confidence: 1 },
					},
				}),
				async (_system, messages, operation) => {
					if (operation === "ongoing-event-identification")
						return JSON.stringify({
							kind: "new",
							query: "Current train service",
						});
					const review = JSON.parse(messages[0]?.content ?? "");
					expect(review.sources[0].data.services).toEqual(services);
					expect(review.pluginContext).toHaveLength(1);
					expect(review.pluginContext[0]).toContain("Provide station times.");
					expect(JSON.stringify(review)).not.toContain(secret);
					expect(review.sources[0].text).toBeUndefined();
					return JSON.stringify({
						status: "live",
						supported,
						quote,
						omitLines,
					});
				},
			),
			selectTool: (list, query) =>
				selectPublicTool(list, query, async () => call()),
			generate: async () => answer,
		});
	expect(await run([...records, delay])).toBe(draft);
	const aside = "That must be a record!";
	const annotated = [draft, aside].join("\n");
	expect(await run(records, true, [aside], annotated)).toBe(draft);
	for (const answer of [
		await run(records, false, [aside], annotated),
		await run(records, true, ["a record!"], annotated),
		await run(records, true, [aside], [annotated, aside].join("\n")),
		await run(records, true, [draft]),
		await run(records, true, [aside], `[REACT:👍]\n${annotated}`),
	])
		expect(answer).toBe("No pude confirmar la última actualización.");
	const fromWrapper = { ...delay, path: ["data", ...delay.path] };
	expect(await run([...records, fromWrapper])).toBe(draft);
	for (const invalid of [
		{ ...fromWrapper, value: 1 },
		{ ...delay, path: ["data", "data", ...delay.path] },
		{ ...delay, value: "0" },
		{ ...delay, value: 2 },
		{ ...delay, source: 1 },
		{ ...delay, path: ["services", 3, "delay"] },
		{ ...delay, path: ["services", "length"], value: 3 },
		{ ...delay, path: ["services", 0, "line", "length"], value: 5 },
	])
		expect(await run([...records, invalid])).not.toBe(draft);
	expect(await run([])).not.toBe(draft);
	expect(await run("running")).not.toBe(draft);
	expect(await run(records, false)).not.toBe(draft);
	reply = () =>
		Response.json({
			stale: false,
			services,
			data: { services: [{ delay: 4 }] },
		});
	expect(await run([fromWrapper])).not.toBe(draft);
	expect(await run([{ ...fromWrapper, value: 4 }])).toBe(draft);
});

const now = Date.parse("2026-12-16T14:30:00Z");
const task = taskSchema.parse({
	id: "test-task",
	chatId: -21,
	creatorId: 5,
	creatorName: "Example",
	createdAt: now - 86400000,
	updatedAt: now - 86400000,
	sourceMessageId: 1,
	evidence: "Daily report",
	instruction: "Private instructions",
	kind: "research",
	searchQuery: "Train A departure",
	reportImage: null,
	schedule: {
		frequency: "daily",
		time: "10:30",
		startDate: "2026-12-15",
		weekdays: [0, 1, 2, 3, 4, 5, 6],
	},
	timezone: "America/Santo_Domingo",
	expiresAt: now + 86400000,
	status: "active",
	behaviors: [
		{
			id: "condition",
			createdAt: now - 86400000,
			condition: "Train A departs",
			instruction: "Celebrate",
			output: "text",
		},
	],
});
function scheduled() {
	return {
		...scheduledGenerationServices,
		web,
		store: new CommitmentStore(join(root, "tasks.json")),
		now: () => now,
		pluginTools: () => tools,
		selectTool: (list: BotTool[], query: string) =>
			selectPublicTool(list, query, async (_system, messages) => {
				expect(JSON.stringify(messages)).not.toContain("Private instructions");
				return call();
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
		assemble: async () => "Example persona",
		review: async () => undefined,
		generate: async () => "Report draft.",
	};
}
test("scheduled reports and private watches use tool evidence alone, without web search", async () => {
	const services = scheduled();
	const report = await generateScheduledDelivery(task, services);
	const watch = await observeScheduledEvent(
		{ ...task, kind: "event_watch" },
		services,
	);
	for (const observation of [report.observation, watch]) {
		expect(observation?.evidence).toHaveLength(1);
		expect(observation?.evidence[0]).toContain(response.status);
		expect(observation?.evidence[0]).not.toContain("Report draft");
	}
	reply = () => Response.json({ stale: true });
	expect(
		(await observeScheduledEvent({ ...task, kind: "event_watch" }, services))
			.evidence,
	).toEqual([]);
});
test("scheduled sources retain explicit domains and fall back when selection fails", async () => {
	const searches: string[] = [];
	const services = {
		...scheduled(),
		web: {
			...web,
			isEnabled: () => true,
			search: async (_id: number, r: { query: string }) => {
				searches.push(r.query);
				return "Web result";
			},
		},
	};
	await generateScheduledDelivery(
		{ ...task, domains: ["example.org"] },
		services,
	);
	expect(searches[0]).toContain("site:example.org");
	searches.length = 0;
	await observeScheduledEvent(
		{ ...task, kind: "event_watch" },
		{ ...services, selectTool: async () => undefined },
	);
	expect(searches).toEqual(["Train A departure"]);
});

test("a stale automatic lookup can fall back to verified web evidence", async () => {
	reply = () => Response.json({ stale: true, status: "old result" });
	const ongoingEvents = new OngoingEvents(
		async () => ({
			answers: { event: { type: "choice", choice: "identify", confidence: 1 } },
		}),
		async (_system, messages, operation) => {
			if (operation === "ongoing-event-identification")
				return JSON.stringify({ kind: "new", query: "Train A departure" });
			const review = JSON.parse(messages[0]?.content ?? "");
			expect(review.sources).toHaveLength(1);
			expect(review.sources[0].text).toBe("fresh bulletin");
			expect(review.pluginContext).toBeUndefined();
			return JSON.stringify({
				status: "ended",
				quote: "fresh bulletin",
				supported: true,
			});
		},
	);
	const answer = await generateWithWebSearch({
		...chat,
		plugins: tools,
		ongoingEvents,
		web: {
			...web,
			isEnabled: () => true,
			search: async () =>
				JSON.stringify({
					sources: [
						{ url: "https://example.org/train", text: "fresh bulletin" },
					],
				}),
		},
		selectTool: (list, query) =>
			selectPublicTool(list, query, async () => call()),
		generate: async () => "Confirmed.",
	});
	expect(answer).toBe("Confirmed.");
	expect(requests).toHaveLength(1);
});
test("a disabled plugin never reaches a transport or leaks a control block", async () => {
	await expect(
		generateWithWebSearch({
			...chat,
			plugins: [],
			generate: async () => call(),
		}),
	).rejects.toThrow();
	expect(requests).toEqual([]);
});

test("a private follow-up retains the original date and resolves local vocabulary with a scoped tool", async () => {
	await save({ ...manifest, chats: ["group", "direct"] });
	const available = loadPlugins(root, async (url) => {
		requests.push(url);
		return Response.json({ stale: false, departures: [] });
	});
	expect(available(6, "conversation", policy)).toEqual([]);
	const question = "¿A qué hora salió ayer?";
	const turns = [
		question,
		"¿A qué evento te refieres?",
		"Al tren de la capital.",
		"¿Cuál servicio?",
		"El tren de la capital.",
		"¿De cuál hablas?",
		"Del tren de la capital.",
		"No pude verificarlo.",
		"Me refiero al tren de la capital.",
	];
	const now = Date.parse("2026-12-18T14:00:00Z");
	for (const [count, kind] of [
		[3, "ordinary"],
		[7, "unclear"],
		[9, "ordinary"],
	] as const) {
		const messages = buildMessages({
			chatId: 5,
			lastActivity: now,
			messageCountSincePromotion: count,
			messages: turns.slice(0, count).map((content, i) => ({
				role: i % 2 ? "model" : "user",
				content,
				timestamp: now - (count - i) * 1000 - (i < 6 ? 28 * 60_000 : 0),
			})),
		});
		expect(messages[0]?.content).toBe(question);
		let context: Record<string, unknown> = {};
		const ongoingEvents = new OngoingEvents(
			async () => ({
				answers: {
					event: { type: "choice", choice: "identify", confidence: 1 },
				},
			}),
			async (_system, history) => {
				context = JSON.parse(history[0]?.content ?? "{}");
				return JSON.stringify({ kind });
			},
			() => now,
		);
		let attempts = 0;
		const answer = await generateWithWebSearch({
			...chat,
			chatId: 5,
			messages,
			ongoingEvents,
			plugins: available(5, "conversation", policy),
			announce: async () => {},
			generate: async (system, history) => {
				expect(system).toContain("Provide station times.");
				if (++attempts === 1) {
					expect(history).toEqual(messages);
					return call({ date: "2026-12-17" });
				}
				expect(history.at(-1)?.content).toContain("departures");
				return "Ayer no hubo salidas.";
			},
		});
		expect(context.conversation).toEqual(messages);
		expect(context.pluginContext).toContain("Provide station times.");
		expect(JSON.stringify(context)).not.toContain(secret);
		expect(answer).toBe("Ayer no hubo salidas.");
	}
	expect(requests.map((url) => url.search)).toEqual([
		"?date=2026-12-17",
		"?date=2026-12-17",
		"?date=2026-12-17",
	]);
});

test("plugin context never authorizes an unsafe live query", async () => {
	const ongoingEvents = new OngoingEvents(
		async () => ({
			answers: { event: { type: "choice", choice: "identify", confidence: 1 } },
		}),
		async () => JSON.stringify({ kind: "new", query: "private@example.org" }),
	);
	const answer = await generateWithWebSearch({
		...chat,
		plugins: tools,
		ongoingEvents,
		generate: async () => {
			throw new Error("Private query reached planner");
		},
	});
	expect(answer).toBe("¿A qué evento te refieres?");
	expect(requests).toEqual([]);
});

test.each([true, false])(
	"a rejected structured result can be redrafted once with the same evidence and must pass review (%s)",
	async (acceptRepair) => {
		const clean = "Train A departed.";
		const drafts = ["Train A departed ahead of schedule.", clean];
		const reviewed: string[] = [];
		const ongoingEvents = new OngoingEvents(
			async () => ({
				answers: {
					event: { type: "choice", choice: "identify", confidence: 1 },
				},
			}),
			async (_system, messages, operation) => {
				if (operation === "ongoing-event-identification")
					return JSON.stringify({ kind: "new", query: "Train A departure" });
				const data = JSON.parse(messages[0]?.content ?? "");
				reviewed.push(data.draft);
				return JSON.stringify({
					status: "ended",
					quote: [{ source: 0, path: ["status"], value: response.status }],
					supported: acceptRepair && data.draft === clean,
				});
			},
		);
		const answer = await generateWithWebSearch({
			...chat,
			plugins: tools,
			ongoingEvents,
			selectTool: (list, query) =>
				selectPublicTool(list, query, async () => call()),
			generate: async () => drafts.shift() ?? "",
		});
		expect(reviewed).toEqual(["Train A departed ahead of schedule.", clean]);
		expect(requests).toHaveLength(1);
		expect(answer).toBe(
			acceptRepair ? clean : "No pude confirmar la última actualización.",
		);
	},
);
