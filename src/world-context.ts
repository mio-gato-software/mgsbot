import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { readPublicPage } from "./browser-reader.ts";
import { log } from "./logger.ts";
import { readStore, writeStore } from "./memory/storage.ts";
import { currentOperationSignal } from "./operation-deadline.ts";
import { memoryPath } from "./runtime-paths.ts";
import { fetchPublicWebPage } from "./web-content.ts";
import { hasPrivateQueryData, isPublicLookupUrl } from "./web-privacy.ts";
import {
	isWebSearchEnabled,
	searchBrave,
	type WebSearchRequest,
	webSourceSchema,
} from "./web-search.ts";

type CacheMode = "default" | "no-store";
const HOUR = 60 * 60 * 1000;
export const WORLD_CONTEXT_TTL_MS = 48 * HOUR;
const entrySchema = z.object({
	query: z.string().max(400),
	freshness: z.enum(["pd", "pw", "pm"]).optional(),
	fetchedAt: z.number().finite().nonnegative(),
	expiresAt: z.number().finite().nonnegative(),
	sources: z.array(webSourceSchema).max(5),
});
const cacheSchema = z.object({
	lastAttemptAt: z.number().finite().nonnegative().default(0),
	entries: z.array(entrySchema).max(5),
});
const budgetSchema = z.object({
	day: z.string(),
	attempts: z.number().int().nonnegative(),
});
const pageCacheSchema = z
	.array(
		z.object({
			key: z.string(),
			at: z.number(),
			evidence: z.string().max(150000),
		}),
	)
	.max(20);
type Entry = z.infer<typeof entrySchema>;

export interface WorldContextOptions {
	directory?: string;
	search?: typeof searchBrave;
	now?: () => number;
	enabled?: () => boolean;
	headlinesEnabled?: () => boolean;
	newsQuery?: () => string;
	dailyLimit?: () => number;
	read?: typeof readPublicPage;
	readEnabled?: () => boolean;
}

/** Bounded, expiring reference data. Never passed to semantic-memory promotion. */
export class WorldContextService {
	private readonly directory: string;
	private readonly searchProvider: typeof searchBrave;
	private readonly now: () => number;
	private tail: Promise<unknown> = Promise.resolve();
	private readonly inFlight = new Map<string, Promise<string>>();

	constructor(private readonly options: WorldContextOptions = {}) {
		this.directory = options.directory ?? memoryPath("world-context");
		this.searchProvider = options.search ?? searchBrave;
		this.now = options.now ?? Date.now;
	}

	isEnabled(): boolean {
		return (this.options.enabled ?? isWebSearchEnabled)();
	}

	isReadEnabled(): boolean {
		return (
			this.options.readEnabled?.() ?? process.env.ENABLE_WEB_READING !== "false"
		);
	}

	/** Public page evidence stays transient and separate from personal memory. */
	async read(
		chatId: number,
		url: string,
		source: "lookup" | "shared-link" = "lookup",
		cacheMode: CacheMode = "default",
	): Promise<string> {
		if (!this.isReadEnabled())
			return "Page reading is disabled. No page was opened.";
		if (!isPublicLookupUrl(url))
			return "Page reading was blocked because the URL may contain private data. Do not repeat the URL.";
		const key = createHash("sha256")
			.update(JSON.stringify([chatId, source, url]))
			.digest("hex");
		const path = join(this.directory, "pages.json");
		const load = async () =>
			(await readStore(path, pageCacheSchema, () => [])).filter(
				(entry) => this.now() - entry.at < 5 * 60000,
			);
		const sharedKey = cacheMode === "no-store" ? undefined : key;
		return this.sharedLookup(sharedKey, async () => {
			try {
				const cached =
					cacheMode === "default" &&
					(await load()).find((entry) => entry.key === key);
				if (cached)
					return `Recent page snapshot reused; no new visit.\n${cached.evidence}`;
				const configured = Number(process.env.WEB_READ_DAILY_LIMIT ?? 60);
				if (!(await this.reserveDaily("read-budget.json", configured)))
					return "Daily page-reading limit reached. No new page was opened.";
				currentOperationSignal()?.throwIfAborted();
				const read =
					this.options.read ??
					(source === "shared-link" ? fetchPublicWebPage : readPublicPage);
				const evidence = JSON.stringify(await read(url));
				if (cacheMode === "no-store") return evidence;
				await this.serialized(async () => {
					const entries = (await load()).filter((entry) => entry.key !== key);
					await writeStore(
						path,
						[{ key, at: this.now(), evidence }, ...entries].slice(0, 20),
						pageCacheSchema,
						true,
					);
				});
				return evidence;
			} catch {
				currentOperationSignal()?.throwIfAborted();
				return "Could not read this page. Do not claim it was opened or infer that JavaScript, a paywall or any specific cause is responsible.";
			}
		});
	}

	private async sharedLookup(
		key: string | undefined,
		work: () => Promise<string>,
	): Promise<string> {
		if (key === undefined) return work();
		const existing = this.inFlight.get(key);
		if (existing) return existing;
		const lookup = work();
		this.inFlight.set(key, lookup);
		try {
			return await lookup;
		} finally {
			this.inFlight.delete(key);
		}
	}

	private async serialized<T>(work: () => Promise<T>): Promise<T> {
		const next = this.tail.then(work, work);
		this.tail = next.catch(() => {});
		return next;
	}

	private async load(file: string) {
		const path = join(this.directory, file);
		const cache = await readStore(path, cacheSchema, () => ({
			lastAttemptAt: 0,
			entries: [],
		}));
		const live = cache.entries.filter(
			(entry) =>
				entry.expiresAt > this.now() && !hasPrivateQueryData(entry.query),
		);
		if (live.length !== cache.entries.length) {
			cache.entries = live;
			await writeStore(path, cache, cacheSchema, true);
		}
		return cache;
	}

	private async reserveDaily(
		file: string,
		configured: number,
	): Promise<boolean> {
		const path = join(this.directory, file);
		return this.serialized(async () => {
			currentOperationSignal()?.throwIfAborted();
			const day = new Date(this.now()).toISOString().slice(0, 10);
			const saved = await readStore(path, budgetSchema, () => ({
				day,
				attempts: 0,
			}));
			const attempts = saved.day === day ? saved.attempts : 0;
			const limit =
				Number.isFinite(configured) && configured >= 0
					? Math.floor(configured)
					: 60;
			if (attempts >= limit) return false;
			// Count attempts before calling the provider, including failures.
			currentOperationSignal()?.throwIfAborted();
			await writeStore(
				path,
				{ day, attempts: attempts + 1 },
				budgetSchema,
				true,
			);
			return true;
		});
	}

	private async request(request: WebSearchRequest) {
		if (hasPrivateQueryData(request.query))
			throw new Error("Search terms may contain private data");
		const configured =
			this.options.dailyLimit?.() ??
			Number(process.env.WEB_SEARCH_DAILY_LIMIT ?? 60);
		if (!(await this.reserveDaily("budget.json", configured)))
			throw new Error("Daily web search limit reached");
		currentOperationSignal()?.throwIfAborted();
		return this.searchProvider(request);
	}

	/** Group research shares the global search budget and returns typed evidence. */
	async researchNews(query: string) {
		if (!this.isEnabled()) return [];
		return this.request({
			query: query.trim().slice(0, 400),
			news: true,
			freshness: "pd",
		});
	}

	async refreshHeadlines(): Promise<void> {
		if (
			!this.isEnabled() ||
			!(
				this.options.headlinesEnabled?.() ??
				process.env.ENABLE_NEWS_CONTEXT !== "false"
			)
		)
			return;
		try {
			const file = "headlines.json";
			const path = join(this.directory, file);
			const attempted = await this.serialized(async () => {
				currentOperationSignal()?.throwIfAborted();
				const cache = await this.load(file);
				// The attempt is saved before network work, including failed refreshes.
				if (cache.lastAttemptAt && this.now() - cache.lastAttemptAt < 24 * HOUR)
					return false;
				cache.lastAttemptAt = this.now();
				await writeStore(path, cache, cacheSchema, true);
				return true;
			});
			if (!attempted) return;
			const query = (
				this.options.newsQuery?.() ??
				process.env.NEWS_CONTEXT_QUERY ??
				"noticias actualidad República Dominicana mundo"
			)
				.trim()
				.slice(0, 400);
			const sources = await this.request({
				query,
				news: true,
				freshness: "pd",
			});
			if (!sources.length) return;
			await this.serialized(async () => {
				const cache = await this.load(file);
				const fetchedAt = this.now();
				cache.entries = [
					{
						query,
						sources,
						fetchedAt,
						expiresAt: fetchedAt + WORLD_CONTEXT_TTL_MS,
					},
				];
				await writeStore(path, cache, cacheSchema, true);
			});
		} catch {
			currentOperationSignal()?.throwIfAborted();
			log.warn(
				"[web-context] Could not refresh headlines; conversation continues without new headlines.",
			);
		}
	}

	async context(chatId: number): Promise<string> {
		if (!this.isEnabled()) return "";
		return this.serialized(async () => {
			try {
				const chats = await this.load(`chats/${chatId}.json`);
				const headlines =
					(this.options.headlinesEnabled?.() ??
					process.env.ENABLE_NEWS_CONTEXT !== "false")
						? (await this.load("headlines.json")).entries
						: [];
				// Keep complete records/URLs and reserve room for ambient headlines.
				// Do not let five previously searched topics crowd the daily context out.
				return [
					this.formatContext(chats.entries, headlines.length ? 3500 : 6000),
					this.formatContext(headlines, chats.entries.length ? 2498 : 6000),
				]
					.filter(Boolean)
					.join("\n\n");
			} catch {
				log.warn(
					"[web-context] Could not read temporary context; original files preserved.",
				);
				return "";
			}
		});
	}

	async search(
		chatId: number,
		request: WebSearchRequest,
		cacheMode: CacheMode = "default",
	): Promise<string> {
		if (!this.isEnabled())
			return "Web search is disabled. No search was performed.";
		if (hasPrivateQueryData(request.query))
			return "Web search was blocked because the query may contain private data. Do not repeat the query.";
		const file = `chats/${chatId}.json`;
		const query = request.query.trim().slice(0, 400);
		const key = JSON.stringify([
			chatId,
			query.toLocaleLowerCase(),
			request.freshness,
		]);
		const sharedKey = cacheMode === "no-store" ? undefined : key;
		return this.sharedLookup(sharedKey, async () => {
			try {
				const hit =
					cacheMode === "default" &&
					(await this.serialized(() => this.load(file))).entries.find(
						(entry) =>
							entry.query.toLocaleLowerCase() === query.toLocaleLowerCase() &&
							entry.freshness === request.freshness &&
							this.now() - entry.fetchedAt < HOUR,
					);
				if (hit)
					return `Reused a recent search; no new request was made.\n${this.format(hit)}`;
				const sources = await this.request({
					query,
					freshness: request.freshness,
				});
				if (!sources.length)
					return "Search completed but returned no usable sources. Do not claim the event was confirmed or disproved.";
				const entry: Entry = {
					query,
					freshness: request.freshness,
					sources,
					fetchedAt: this.now(),
					expiresAt: this.now() + WORLD_CONTEXT_TTL_MS,
				};
				if (cacheMode === "no-store") return this.format(entry);
				try {
					await this.serialized(async () => {
						const latest = await this.load(file);
						latest.entries = [
							entry,
							...latest.entries.filter(
								(old) =>
									old.query.toLocaleLowerCase() !== query.toLocaleLowerCase(),
							),
						].slice(0, 5);
						await writeStore(
							join(this.directory, file),
							latest,
							cacheSchema,
							true,
						);
					});
				} catch {
					log.warn(
						"[web-context] Search succeeded but temporary context could not be saved.",
					);
				}
				return this.format(entry);
			} catch (error) {
				currentOperationSignal()?.throwIfAborted();
				log.error("[web-context] Search failed:", error);
				return "Web search could not be completed (service unavailable or daily limit reached). Say you could not verify it; do not invent results or claim to have read sources.";
			}
		});
	}

	private formatContext(entries: Entry[], budget: number): string {
		const sections: string[] = [];
		for (const entry of entries) {
			const remaining =
				budget - sections.join("\n\n").length - (sections.length ? 2 : 0);
			const sources = [...entry.sources];
			// If source URLs are unusually long, omit whole sources rather than
			// clipping the JSON or producing a misleading partial citation.
			while (sources.length) {
				const text = this.format({ ...entry, sources }, true);
				if (text.length <= remaining) {
					sections.push(text);
					break;
				}
				sources.pop();
			}
		}
		return sections.join("\n\n");
	}

	private format(entry: Entry, compact = false): string {
		return JSON.stringify({
			query: entry.query,
			checkedAt: new Date(entry.fetchedAt).toISOString(),
			expiresAt: new Date(entry.expiresAt).toISOString(),
			sources: entry.sources.map((source) => ({
				...source,
				text: source.text.slice(0, compact ? 180 : 1200),
			})),
		});
	}
}

export const worldContext = new WorldContextService();
