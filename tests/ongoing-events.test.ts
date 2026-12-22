import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { OngoingEvents } from "../src/ongoing-events.ts";
import { memoryPath } from "../src/runtime-paths.ts";
import { generateWithWebSearch } from "../src/web-conversation.ts";
import { WorldContextService } from "../src/world-context.ts";

const query = "Azules vs Rojos 13 diciembre 2026 marcador en vivo";
const url = "https://example.org/score";
const live = "En la sexta entrada, Azules 3-2 Rojos";
const ended = "Final, Azules 3-4 Rojos";
const unavailable = "No pude confirmar la última actualización.";

function choice(value: string, confidence = 1) {
	return { answers: { event: { type: "choice", choice: value, confidence } } };
}

function fixture() {
	const calls: string[] = [];
	const contexts: Record<string, unknown>[] = [];
	let now = Date.parse("2026-12-13T18:00:00-04:00");
	const f = {
		advance: (minutes: number) => {
			now += 60_000 * minutes;
		},
		calls,
		contexts,
		decision: choice("identify") as unknown,
		action: JSON.stringify({ kind: "new", query }),
		result: live,
		verdict: JSON.stringify({ status: "live", quote: live, supported: true }),
		draft: "Con ese 3-2 todavía falta mucho.",
	};
	const ongoingEvents = new OngoingEvents(
		async (state) => {
			contexts.push(state);
			return f.decision;
		},
		async (_prompt, messages, operation) => {
			calls.push(operation ?? "");
			if (operation === "ongoing-event-identification") return f.action;
			const review = JSON.parse(messages[0]?.content ?? "");
			expect(review.draft).toBe(f.draft);
			expect(review.sources[0].text).toBe(f.result);
			return f.verdict;
		},
		() => now,
	);
	const input = {
		systemPrompt: "Persona",
		chatId: 30,
		ongoingEvents,
		messages: [
			{
				role: "user" as const,
				content: "Los Azules están jugando con los Rojos, ¿cómo lo ves?",
			},
		],
		web: {
			isEnabled: () => true,
			refreshHeadlines: async () => {},
			context: async () => {
				calls.push("cache");
				return "old";
			},
			search: async () => {
				calls.push("search");
				return JSON.stringify({ sources: [{ url, text: f.result }] });
			},
		},
		announce: async () => {
			calls.push("notice");
		},
		generate: async () => {
			calls.push("draft");
			return f.draft;
		},
	};
	return {
		f,
		input,
		ask: (content: string, chatId = 30) =>
			generateWithWebSearch({
				...input,
				chatId,
				messages: [{ role: "user", content }],
			}),
	};
}

test("verify before an opinion, recheck indirect follow-ups, and retire on a verified final", async () => {
	const { f, input, ask } = fixture();
	expect(await generateWithWebSearch(input)).toBe(f.draft);
	expect(f.calls).toEqual([
		"ongoing-event-identification",
		"search",
		"draft",
		"ongoing-event-verification",
	]);
	f.calls.length = 0;
	f.decision = choice("ordinary");
	f.draft = "De nada";
	await ask("Gracias, ya cené.", 31);
	await ask("Cambiando de tema, ¿cómo estás?");
	expect(f.contexts[1]?.activeEvent).toBeUndefined();
	expect(f.contexts[2]?.activeEvent).toBe(query);
	expect(f.calls).toEqual(["cache", "draft", "cache", "draft"]);
	f.calls.length = 0;
	f.decision = choice("same");
	f.result = ended;
	f.verdict = JSON.stringify({
		status: "ended",
		quote: ended,
		supported: true,
	});
	f.draft = "Lo remontaron los Rojos, 4-3.";
	expect(await ask("¿Y ahora, les dio tiempo de remontar?")).toBe(f.draft);
	expect(f.contexts.at(-1)?.activeEvent).toBe(query);
	expect(f.calls).toEqual(["search", "draft", "ongoing-event-verification"]);
	f.decision = choice("ordinary");
	await ask("¡Qué final!");
	expect(f.contexts.at(-1)?.activeEvent).toBeUndefined();
});

test("the non-sliding deadline expires even after a successful refresh", async () => {
	const old = process.env.ONGOING_EVENT_TIMEOUT_MINUTES;
	try {
		process.env.ONGOING_EVENT_TIMEOUT_MINUTES = "10";
		const { f, ask } = fixture();
		await ask("¿Por dónde va el juego de Azules y Rojos?");
		f.advance(9);
		f.decision = choice("same");
		await ask("¿Los ves con chance todavía?");
		expect(f.contexts.at(-1)?.activeEvent).toBe(query);
		f.advance(1);
		f.decision = choice("ordinary");
		await ask("¿Estás ahí?");
		expect(f.contexts.at(-1)?.activeEvent).toBeUndefined();
	} finally {
		if (old === undefined) delete process.env.ONGOING_EVENT_TIMEOUT_MINUTES;
		else process.env.ONGOING_EVENT_TIMEOUT_MINUTES = old;
	}
});

test("a non-sports clarification uses recent context and can chain silent lookups", async () => {
	const { f, input } = fixture();
	f.decision = choice("ordinary", 0.4);
	f.action = JSON.stringify({
		kind: "new",
		query: "Ceremonia Premios del Río diciembre 2026 directo",
	});
	f.result = "Ceremonia en curso, entregando el premio de fotografía";
	f.verdict = JSON.stringify({
		status: "live",
		quote: f.result,
		supported: true,
	});
	f.draft = "Están entregando el de fotografía.";
	let drafts = 0;
	const reply = await generateWithWebSearch({
		...input,
		messages: [
			{ role: "user", content: "Estoy viendo los Premios del Río." },
			{ role: "user", content: "¿Ya anunciaron fotografía?" },
		],
		generate: async (system, history) => {
			expect(system).toContain("ONGOING PUBLIC EVENT");
			expect(history.at(-1)?.content).toContain(f.result);
			return ++drafts === 1
				? '[WEB_SEARCH]{"query":"Premios del Río galardonados"}[/WEB_SEARCH]'
				: f.draft;
		},
	});
	expect(reply).toBe(f.draft);
	expect(f.contexts[0]?.conversation).toHaveLength(2);
	expect(f.calls).toEqual([
		"ongoing-event-identification",
		"search",
		"search",
		"ongoing-event-verification",
	]);
});

test("no search, classifier or silent mode for disabled search and scheduled delivery", async () => {
	const { f, input } = fixture();
	f.draft = "Hola";
	await generateWithWebSearch({
		...input,
		web: { ...input.web, isEnabled: () => false },
	});
	await generateWithWebSearch({ ...input, delivery: "scheduled" });
	expect(f.contexts).toHaveLength(0);
	expect(f.calls).toEqual(["draft", "cache", "draft"]);
});

test("a vague or unsafe event never sends private data to a search engine", async () => {
	for (const action of [
		{ kind: "unclear" },
		{ kind: "new", query: "person@example.com" },
		{ kind: "standings", query: "person@example.com" },
	]) {
		const { f, input } = fixture();
		f.action = JSON.stringify(action);
		expect(await generateWithWebSearch(input)).toBe(
			"¿A qué evento te refieres?",
		);
		expect(f.calls).toEqual(["ongoing-event-identification"]);
	}
});

test("a bad verdict, unsupported opinion, stale or unquoted evidence cannot release a draft", async () => {
	for (const verdict of [
		"invalid",
		JSON.stringify({ status: "unknown", quote: live, supported: true }),
		JSON.stringify({ status: "live", quote: ended, supported: true }),
		JSON.stringify({ status: "live", quote: live, supported: false }),
	]) {
		const { f, input } = fixture();
		f.verdict = verdict;
		f.draft = "¡Con ese 9-1 ya ganaron!";
		expect(await generateWithWebSearch({ ...input, maxLookups: 1 })).toBe(
			unavailable,
		);
		expect(f.calls).not.toContain("notice");
	}
});

test("a failed refresh cannot confirm a user score or end an active event", async () => {
	const { f, input, ask } = fixture();
	await generateWithWebSearch(input);
	f.decision = choice("same");
	for (const result of [
		"Unavailable",
		JSON.stringify({ sources: [] }),
		"Reused a recent search; no new request was made.\n" +
			JSON.stringify({ sources: [{ url, text: live }] }),
	]) {
		f.calls.length = 0;
		input.web.search = async () => result;
		expect(await ask("¿Entonces ganaron 9-1?")).toBe(unavailable);
		expect(f.calls).toEqual(["draft"]);
		expect(f.contexts.at(-1)?.activeEvent).toBe(query);
	}
});

test("live turns bypass seeded page and search caches, keep existing limits and do not cache scores", async () => {
	const { f, input } = fixture();
	let searches = 0;
	let reads = 0;
	const web = new WorldContextService({
		directory: await mkdtemp(memoryPath("event-test-")),
		enabled: () => true,
		readEnabled: () => true,
		dailyLimit: () => 3,
		search: async (request) => {
			expect(request).toEqual({ query, freshness: "pd" });
			searches++;
			return [{ url, title: "Marcador", text: f.result }];
		},
		read: async (url) => {
			reads++;
			return {
				url,
				content: f.result,
				checkedAt: new Date().toISOString(),
				method: "static page text",
				limitation: "",
			};
		},
	});
	f.result = "old";
	await web.search(30, { query, freshness: "pd" });
	await web.read(30, url);
	f.result = live;
	const run = () =>
		generateWithWebSearch({
			...input,
			web,
			generate: async (_system, messages) => {
				const evidence = messages.at(-1)?.content;
				expect(evidence).not.toContain("old");
				if (
					searches === reads &&
					searches <= 3 &&
					evidence?.includes("Page reading results")
				)
					expect(evidence).toContain(live);
				return f.draft;
			},
		});
	expect(await run()).toBe(f.draft);
	f.decision = choice("same");
	expect(await run()).toBe(f.draft);
	expect(await run()).toBe(unavailable);
	expect(searches).toBe(3);
	expect(reads).toBe(3);
	expect(await web.context(30)).not.toContain(live);
	expect(await web.read(30, url)).toContain("old");
});

test("the same teams can be a visual joke or a request to verify live progress", async () => {
	const { f, input } = fixture();
	await generateWithWebSearch(input);
	f.calls.length = 0;
	const picture = (speakerText: string) =>
		generateWithWebSearch({
			...input,
			messages: [
				{ role: "assistant", content: "Yo siempre voy por los Azules." },
				{
					role: "user",
					content:
						"[Image] Un dibujo de los Rojos barriendo a los Azules. " +
						speakerText,
					mediaAttachment: { data: "test-bytes", mimeType: "image/jpeg" },
				},
			],
			latestVisual: { speakerText },
		});
	f.decision = choice("same");
	f.action = JSON.stringify({ kind: "ordinary" });
	f.draft = "¡Esa escoba es de utilería!";
	expect(await picture("¿Dónde te metiste, fanática?")).toBe(f.draft);
	expect(f.calls).toEqual(["ongoing-event-identification", "cache", "draft"]);
	expect(JSON.stringify(f.contexts)).not.toContain("test-bytes");

	f.calls.length = 0;
	f.action = JSON.stringify({ kind: "same" });
	f.draft = "Los Azules siguen arriba 3-2.";
	expect(await picture("Jajaja, pero ¿cuánto van de verdad?")).toBe(f.draft);
	expect(f.contexts.at(-1)?.activeEvent).toBe(query);
	expect(f.calls).toEqual([
		"ongoing-event-identification",
		"search",
		"draft",
		"ongoing-event-verification",
	]);
});

test("a retry compares approved reports in the same chat without refreshing or accepting user numbers", async () => {
	const before = "16:00 Centro 12, Norte 7";
	const after = "16:15 Centro 12, Norte 11";
	const reply = "Norte sumó cuatro entre los dos reportes.";
	let current = choice("identify");
	let now = Date.now();
	const evidence = {
		earlier: { index: 0, line: 0 },
		later: { index: 1, line: 0 },
		reply,
	};
	let approved = true;
	const events = new OngoingEvents(
		async () => current,
		async (_system, messages, operation) => {
			const data = JSON.parse(messages[0]?.content ?? "");
			if (operation === "ongoing-event-identification") {
				if (data.preliminary?.choice === "compare")
					return JSON.stringify({ kind: "compare" });
				return JSON.stringify({ kind: "new", query });
			}
			if (operation === "ongoing-event-comparison") {
				expect(data.reports).toEqual([[before], [after]]);
				return JSON.stringify(evidence);
			}
			return JSON.stringify({
				status: "live",
				supported: approved,
				quote: data.sources[0].text,
			});
		},
		() => now,
	);
	const report = async (text: string) => {
		const turn = await events.prepare(10, [
			{ role: "user", content: "¿Cómo van?" },
		]);
		if (!turn || !("review" in turn)) throw Error("Expected live lookup");
		turn.addSource(JSON.stringify({ sources: [{ url, text }] }));
		return turn.review(text);
	};
	expect(await report(before)).toBe(before);
	current = choice("same");
	approved = false;
	expect(await report("Norte 98")).toBe(unavailable);
	approved = true;
	expect(await report(after)).toBe(after);
	current = choice("compare");
	const compare = (id = 10) =>
		events.prepare(id, [
			{ role: "user", content: "¿Subieron cinco entre los dos reportes?" },
			{ role: "assistant", content: unavailable },
			{ role: "user", content: "[Audio]: Prueba otra vez." },
		]);
	expect(await compare()).toEqual({ reply });
	current = choice("compare", 0.72);
	expect(await compare()).toEqual({ reply });
	current = choice("compare");
	const missing = { reply: "¿Cuáles dos reportes quieres que compare?" };
	expect(await compare(11)).toEqual(missing);
	evidence.later.line = 98;
	expect(await compare()).toEqual(missing);
	evidence.later = { index: 0, line: 0 };
	expect(await compare()).toEqual(missing);
	evidence.later = { index: 1, line: 0 };
	evidence.reply = "[TOOL_CALL]{}[/TOOL_CALL]";
	expect(await compare()).toEqual(missing);
	evidence.reply = reply;
	now += 25 * 60 * 60 * 1000;
	expect(await compare()).toEqual(missing);
});

test("the outcome of a particular event gets a focused query and retires live tracking", async () => {
	const { f, input, ask } = fixture();
	await generateWithWebSearch(input);
	f.decision = choice("outcome");
	const finalQuery = "Azules vs Rojos, 13 diciembre de 2026 resultado final";
	f.action = JSON.stringify({ kind: "outcome", query: finalQuery });
	f.result = ended;
	f.verdict = JSON.stringify({
		status: "ended",
		quote: ended,
		supported: true,
	});
	f.draft = "Final, Azules 3-4 Rojos";
	let lookedUp = "";
	const answer = await generateWithWebSearch({
		...input,
		messages: [{ role: "user", content: "¿Y en qué terminó?" }],
		web: {
			...input.web,
			search: async (_id, request) => {
				lookedUp = request.query;
				return input.web.search();
			},
		},
	});
	expect(lookedUp).toBe(finalQuery);
	expect(answer).toBe(f.draft);
	f.decision = choice("ordinary");
	await ask("Gracias");
	expect(f.contexts.at(-1)?.activeEvent).toBeUndefined();
});

const standingsQuery =
	"Liga del Río 2026 posiciones clasificación semifinal 13 diciembre";
const table = "Liga del Río, 13 diciembre 2026: Azules 27-19, Rojos 26-20.";
const positions =
	"Al 13 de diciembre, Azules va primero y Rojos segundo. No pude confirmar quién aseguró el pase.";

test("standings and retries use fresh rankings without replacing the active game", async () => {
	const { f, input, ask } = fixture();
	await generateWithWebSearch(input);
	f.action = JSON.stringify({ kind: "standings", query: standingsQuery });
	f.result = table;
	f.draft = positions;
	f.verdict = JSON.stringify({
		status: "standings",
		supported: true,
		quote: table,
	});
	const messages = [
		{
			role: "assistant" as const,
			content: "[Foto] Reporte de la Liga del Río.",
		},
		{ role: "user" as const, content: "¿Cómo van para el todos contra todos?" },
	];
	for (const followUp of [
		"",
		"¿Puedes volver a intentarlo?",
		"Me refería a quiénes están en posición de pasar a semifinales.",
	]) {
		if (followUp)
			messages.push(
				{ role: "assistant", content: unavailable },
				{ role: "user", content: followUp },
			);
		f.calls.length = 0;
		const answer = await generateWithWebSearch({
			...input,
			messages,
			web: {
				...input.web,
				search: async (_id, request, mode) => {
					expect(mode).toBe("no-store");
					expect(request.query).toBe(standingsQuery);
					return input.web.search();
				},
			},
			generate: async (system, history) => {
				expect(system).toContain("CURRENT STANDINGS");
				expect(system).not.toContain("ONGOING PUBLIC EVENT");
				expect(history.at(-1)?.content).toContain(table);
				return positions;
			},
		});
		expect(answer).toBe(positions);
		expect(f.contexts.at(-1)?.conversation).toEqual(messages);
		expect(f.calls).toEqual([
			"ongoing-event-identification",
			"search",
			"ongoing-event-verification",
		]);
	}
	f.decision = choice("ordinary");
	await ask("Gracias");
	expect(f.contexts.at(-1)?.activeEvent).toBe(query);
	expect(f.contexts.at(-1)?.priorReports).toEqual([
		"Con ese 3-2 todavía falta mucho.",
	]);
});

test("a rank is not proof of qualification and a standings verdict cannot verify a live score", async () => {
	const { f, input } = fixture();
	f.action = JSON.stringify({ kind: "standings", query: standingsQuery });
	f.result = table;
	for (const verdict of [
		{ status: "live", quote: table, supported: true },
		{ status: "standings", quote: "Pase confirmado", supported: true },
		{ status: "standings", quote: table, supported: false },
	]) {
		f.verdict = JSON.stringify(verdict);
		f.draft = "Los Azules ya clasificaron.";
		expect(await generateWithWebSearch(input)).toBe(
			"No pude verificar la tabla de posiciones actual.",
		);
	}
	f.action = JSON.stringify({ kind: "new", query });
	f.verdict = JSON.stringify({
		status: "standings",
		quote: table,
		supported: true,
	});
	expect(await generateWithWebSearch(input)).toBe(unavailable);
});

test("a standings answer can drop an unsupported qualification claim after a single review", async () => {
	const { f, input } = fixture();
	f.action = JSON.stringify({ kind: "standings", query: standingsQuery });
	f.result = table;
	let drafts = 0;
	const answer = await generateWithWebSearch({
		...input,
		messages: [
			{
				role: "user",
				content: "¿Cómo pinta el panorama para la próxima ronda?",
			},
		],
		generate: async (_system, history) => {
			expect(history.some((message) => message.content.includes(table))).toBe(
				true,
			);
			drafts++;
			f.draft = drafts === 1 ? "Los Azules ya tienen su boleto." : positions;
			f.verdict = JSON.stringify({
				status: "standings",
				quote: table,
				supported: drafts === 2,
			});
			return f.draft;
		},
	});
	expect(answer).toBe(positions);
	expect(drafts).toBe(2);
	expect(f.calls).toEqual([
		"ongoing-event-identification",
		"search",
		"ongoing-event-verification",
		"ongoing-event-verification",
	]);
});

test("a corrected standings answer with a Markdown source must pass a second review", async () => {
	const { f, input } = fixture();
	const update = "La liga confirmó el pase de Azules y Rojos.";
	const updateUrl = "https://example.org/news";
	const correction = "No article establishes the starting date.";
	const clean = `Ya clasificaron Azules y Rojos. [Liga](${updateUrl})`;
	const original = "Clasificaron Azules y Rojos. Arrancan el domingo.";
	f.action = JSON.stringify({ kind: "standings", query: standingsQuery });
	f.result = table;
	const drafts: string[] = [];
	const reply = await generateWithWebSearch({
		...input,
		messages: [
			{ role: "user", content: "¿Y cómo va eso para las semifinales?" },
		],
		web: {
			...input.web,
			search: async () =>
				JSON.stringify({
					sources: [
						{ url, text: table },
						{ url: updateUrl, text: update },
					],
				}),
		},
		generate: async (_system, messages) => {
			if (drafts.length) {
				expect(messages.at(-2)?.content).toBe(original);
				expect(JSON.parse(messages.at(-1)?.content ?? "")).toEqual({
					rejectedDraftReview: correction,
				});
				expect(messages.at(-3)?.content).toContain(update);
			}
			f.draft = drafts.length ? clean : original;
			drafts.push(f.draft);
			f.verdict = JSON.stringify({
				status: "standings",
				quote: update,
				supported: f.draft === clean,
				issues: f.draft === clean ? [] : correction,
			});
			return f.draft;
		},
	});
	expect(reply).toBe(clean);
	expect(drafts).toEqual([original, clean]);
	expect(f.calls).toEqual([
		"ongoing-event-identification",
		"ongoing-event-verification",
		"ongoing-event-verification",
	]);
});

test("revised standings cannot introduce control blocks, invented links or unchecked claims", async () => {
	for (const [revised, reviews] of [
		[`[REACT:👍](${url})`, 1],
		[`[IMAGE: team](${url})`, 1],
		[`[QUOTE_REPLY](${url})`, 1],
		["[Tabla](https://example.org/unknown)", 1],
		[`[Tabla](${url}) [SELFIE_RESEND]`, 1],
		[`Clasificaron los Rojos. [Tabla](${url})`, 2],
	] as const) {
		const { f, input } = fixture();
		f.action = JSON.stringify({ kind: "standings", query: standingsQuery });
		f.result = table;
		f.verdict = JSON.stringify({
			status: "standings",
			quote: table,
			supported: false,
		});
		let drafts = 0;
		const reply = await generateWithWebSearch({
			...input,
			generate: async () => {
				f.draft = ++drafts === 1 ? "Clasificaron los Azules." : revised;
				return f.draft;
			},
		});
		expect(reply).toBe("No pude verificar la tabla de posiciones actual.");
		expect(drafts).toBe(2);
		expect(
			f.calls.filter((op) => op === "ongoing-event-verification"),
		).toHaveLength(reviews);
	}
});

test("a standings verdict tolerates empty review notes but still requires complete, cited support", async () => {
	const { f, input } = fixture();
	f.action = JSON.stringify({ kind: "standings", query: standingsQuery });
	f.result = table;
	f.draft = positions;
	const base = { status: "standings", quote: table, supported: true };
	for (const extra of [
		{ issues: [], omitLines: [], source: 0 },
		{ issues: null, omitLines: null },
		{ issues: "", source: url },
	]) {
		f.verdict = JSON.stringify({ ...base, ...extra });
		expect(await generateWithWebSearch(input)).toBe(positions);
	}
	for (const extra of [
		{ supported: "true" },
		{ quote: "invented", source: url },
		{ omitLines: ["Only after dropping this claim"] },
		{ issues: ["The records are incorrect."] },
	]) {
		f.verdict = JSON.stringify({ ...base, ...extra });
		expect(await generateWithWebSearch(input)).toBe(
			"No pude verificar la tabla de posiciones actual.",
		);
	}
});

test("a delayed retry can recover only independently verified standings after two rejected drafts", async () => {
	const summary = "Azules y Rojos clasificaron a la semifinal.";
	const secondUrl = "https://example.org/qualification";
	const news =
		"La Liga del Río confirmó a Azules y Rojos como semifinalistas el 13 de diciembre.";
	const unavailableTable = "No pude verificar la tabla de posiciones actual.";
	const messages = [
		{
			role: "user" as const,
			content: "¿Cómo están para pasar de ronda en la Liga del Río?",
		},
		{ role: "assistant" as const, content: unavailableTable },
		{
			role: "user" as const,
			content: "[~2 hours passed with no chat activity]",
		},
		{ role: "user" as const, content: "Dale otra oportunidad, Alba." },
	];
	for (const [candidate, approved, citation, expectedChecks, expected] of [
		[summary, true, news, 1, `${summary}\n\n${secondUrl}`],
		[summary, false, news, 1, unavailableTable],
		[summary, true, table, 1, unavailableTable],
		[summary, true, "", 1, unavailableTable],
		["[REACT:👍]", true, news, 0, unavailableTable],
		["https://example.org/fabricated", true, news, 0, unavailableTable],
		[undefined, true, news, 0, unavailableTable],
	] as const) {
		const { input } = fixture();
		const checks: Record<string, unknown>[] = [];
		let reviews = 0;
		const events = new OngoingEvents(
			async () => choice("identify"),
			async (instructions, history, operation) => {
				const data = JSON.parse(history[0]?.content ?? "");
				if (operation === "ongoing-event-identification") {
					expect(data.conversation).toEqual(messages);
					return JSON.stringify({ kind: "standings", query: standingsQuery });
				}
				if (operation === "standings-summary-verification") {
					checks.push(data);
					return JSON.stringify({ supported: approved, quote: citation });
				}
				reviews++;
				expect(instructions.includes('"summary"')).toBe(reviews === 2);
				return JSON.stringify({
					status: "standings",
					supported: false,
					quote: news,
					issues: "Unverified prize",
					summary: candidate,
				});
			},
		);
		let drafts = 0;
		const reply = await generateWithWebSearch({
			...input,
			messages,
			ongoingEvents: events,
			web: {
				...input.web,
				search: async () =>
					JSON.stringify({
						sources: [
							{ url, text: table },
							{ url: secondUrl, text: news },
						],
					}),
			},
			generate: async () =>
				++drafts === 1
					? "Azules y Rojos ganaron un premio."
					: "Azules y Rojos recibirán un trofeo.",
		});
		expect(reply).toBe(expected);
		expect(drafts).toBe(2);
		expect(reviews).toBe(2);
		expect(checks).toHaveLength(expectedChecks);
		if (expectedChecks) {
			expect(checks[0]).toMatchObject({ sourceIndex: 1, summary });
			expect(checks[0]).not.toHaveProperty("draft");
			expect(JSON.stringify(checks)).not.toContain("Unverified prize");
		}
	}
});
