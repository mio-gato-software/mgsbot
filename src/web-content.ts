import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
export interface LinkInput {
	message?: {
		text?: string;
		entities?: ReadonlyArray<{
			type: string;
			offset: number;
			length: number;
			url?: string;
		}>;
	};
}

import { z } from "zod";
import { useBrowserbaseFetch } from "./browser-config.ts";
import { log } from "./logger.ts";
import { abortable, requestSignal } from "./operation-deadline.ts";
import {
	type PublicAddress,
	requestPinnedWebPage,
	WEB_REQUEST_HEADERS,
} from "./pinned-web-request.ts";
import { isPublicLookupUrl } from "./web-privacy.ts";
import { reserveWebQuota } from "./web-quota.ts";

const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_CONTENT_CHARS = 16_000;
const REQUEST_TIMEOUT_MS = 15_000;
const WEB_URL_REGEX = /https?:\/\/[^\s<>"']+/giu;
const BROWSERBASE_FETCH_URL = "https://api.browserbase.com/v1/fetch";
const browserbasePageSchema = z.object({
	statusCode: z.number().int().min(200).max(599),
	headers: z.record(z.string(), z.string()),
	content: z.string(),
	contentType: z.string(),
	encoding: z.literal("utf-8"),
});

export function isBrowserbaseEnabled(): boolean {
	return (
		useBrowserbaseFetch() && Boolean(process.env.BROWSERBASE_API_KEY?.trim())
	);
}

export interface PublicWebLink {
	url: string;
	remainingText: string;
}

export interface PublicWebPage {
	url: string;
	title?: string;
	content: string;
}

function trimUrlPunctuation(value: string): string {
	return value.replace(/[.,!?;:)}\]]+$/u, "");
}

function parseHttpUrl(value: string): URL | null {
	try {
		const url = new URL(trimUrlPunctuation(value));
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (url.username || url.password) return null;
		return url;
	} catch {
		return null;
	}
}

export function extractPublicWebUrl(ctx: LinkInput): PublicWebLink | null {
	const text = ctx.message?.text ?? "";
	const entities = ctx.message?.entities ?? [];

	for (const entity of entities) {
		if (entity.type !== "url" && entity.type !== "text_link") continue;
		const rawUrl =
			entity.type === "text_link"
				? (entity.url ?? "")
				: text.slice(entity.offset, entity.offset + entity.length);
		const url = parseHttpUrl(rawUrl);
		if (!url) continue;

		const remainingText =
			entity.type === "text_link"
				? text.trim()
				: `${text.slice(0, entity.offset)}${text.slice(entity.offset + entity.length)}`.trim();
		return { url: url.href, remainingText };
	}

	for (const match of text.matchAll(WEB_URL_REGEX)) {
		const rawUrl = match[0];
		const url = parseHttpUrl(rawUrl);
		if (!url) continue;
		const start = match.index;
		const remainingText =
			`${text.slice(0, start)}${text.slice(start + rawUrl.length)}`.trim();
		return { url: url.href, remainingText };
	}

	return null;
}

function isPrivateIpv4(address: string): boolean {
	const parts = address.split(".").map(Number);
	const first = parts[0] ?? 0;
	const second = parts[1] ?? 0;
	const third = parts[2] ?? 0;

	return (
		first === 0 ||
		first === 10 ||
		first === 127 ||
		(first === 100 && second >= 64 && second <= 127) ||
		(first === 169 && second === 254) ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 0 && third === 0) ||
		(first === 192 && second === 0 && third === 2) ||
		(first === 192 && second === 88 && third === 99) ||
		(first === 192 && second === 168) ||
		(first === 198 && (second === 18 || second === 19)) ||
		(first === 198 && second === 51 && third === 100) ||
		(first === 203 && second === 0 && third === 113) ||
		first >= 224
	);
}

function isPrivateIpv6(address: string): boolean {
	// isIP has already checked the address grammar. Only native global unicast
	// can be used for public lookups. Compressed leading groups represent zero.
	const [firstGroup, secondGroup] = address.split(":", 2);
	const first = Number.parseInt(firstGroup || "0", 16);
	const second = Number.parseInt(secondGroup || "0", 16);
	if (address.includes("%") || (first & 0xe000) !== 0x2000) return true;

	// IANA special-purpose assignments within the global unicast block.
	return (
		(first === 0x2001 && (second < 0x0200 || second === 0x0db8)) ||
		first === 0x2002 ||
		(first === 0x3fff && second < 0x1000)
	);
}

function isPrivateIpAddress(address: string): boolean {
	const normalized = address.replace(/^\[|\]$/g, "");
	const version = isIP(normalized);
	if (version === 4) return isPrivateIpv4(address);
	if (version === 6) return isPrivateIpv6(normalized);
	return true;
}

async function resolveAddresses(hostname: string): Promise<PublicAddress[]> {
	return (await lookup(hostname, { all: true, verbatim: true })).map(
		({ address, family }) => ({ address, family: family === 6 ? 6 : 4 }),
	);
}

export async function assertPublicUrl(
	url: URL,
	resolve = resolveAddresses,
): Promise<PublicAddress[]> {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Unsupported redirect protocol");
	}
	if (url.username || url.password) {
		throw new Error("URL credentials are not allowed");
	}
	if (!isPublicLookupUrl(url.href))
		throw new Error("URL contains potentially private parameters");
	const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		!hostname ||
		hostname === "localhost" ||
		hostname.endsWith(".localhost")
	) {
		throw new Error("Local addresses are not allowed");
	}

	if (isIP(hostname)) {
		if (isPrivateIpAddress(hostname)) {
			throw new Error("Private addresses are not allowed");
		}
		return [{ address: hostname, family: isIP(hostname) === 6 ? 6 : 4 }];
	}

	const addresses = await abortable(
		resolve(hostname),
		requestSignal(REQUEST_TIMEOUT_MS),
	);
	if (
		addresses.length === 0 ||
		addresses.some(({ address }) => isPrivateIpAddress(address))
	) {
		throw new Error("URL does not resolve to a public address");
	}
	return addresses;
}

export async function readLimitedBody(response: Response): Promise<string> {
	const contentLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
		await response.body?.cancel();
		throw new Error("Web page is too large");
	}

	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		totalBytes += value.byteLength;
		if (totalBytes > MAX_RESPONSE_BYTES) {
			await reader.cancel();
			throw new Error("Web page is too large");
		}
		chunks.push(value);
	}

	const body = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(body);
}

function decodeHtmlEntities(value: string): string {
	const namedEntities: Record<string, string> = {
		amp: "&",
		apos: "'",
		gt: ">",
		lt: "<",
		nbsp: " ",
		quot: '"',
	};

	return value.replace(
		/&(#x[\da-f]+|#\d+|[a-z]+);/giu,
		(entity, code: string) => {
			const normalized = code.toLowerCase();
			if (!normalized.startsWith("#"))
				return namedEntities[normalized] ?? entity;
			const hex = normalized.startsWith("#x");
			const point = Number.parseInt(
				normalized.slice(hex ? 2 : 1),
				hex ? 16 : 10,
			);
			if (
				!Number.isFinite(point) ||
				point > 0x10ffff ||
				(point >= 0xd800 && point <= 0xdfff)
			) {
				return entity;
			}
			return String.fromCodePoint(point);
		},
	);
}

function htmlToText(html: string): string {
	return decodeHtmlEntities(
		html
			.replace(/<!--[\s\S]*?-->/gu, " ")
			.replace(
				/<(?:script|style|noscript|svg|template|form)[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|template|form)>/giu,
				" ",
			)
			.replace(/<br\s*\/?\s*>/giu, "\n")
			.replace(/<\/(?:p|div|section|article|main|li|h[1-6])>/giu, "\n")
			.replace(/<[^>]+>/gu, " "),
	)
		.replace(/[\t\f\v ]+/gu, " ")
		.replace(/ *\n */gu, "\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
}

function extractTitle(html: string): string | undefined {
	const openGraphTitle = html.match(
		/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["'][^>]*>/iu,
	)?.[1];
	const title =
		openGraphTitle ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/iu)?.[1];
	return title ? htmlToText(title).slice(0, 300) : undefined;
}

export function extractReadableWebContent(html: string): {
	title?: string;
	content: string;
} {
	const title = extractTitle(html);
	const article = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/iu)?.[1];
	const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/iu)?.[1];
	let content = htmlToText(article ?? main ?? html);

	if (content.length < 300) {
		const articleBody = html.match(
			/["']articleBody["']\s*:\s*("(?:\\.|[^"\\])*")/iu,
		)?.[1];
		if (articleBody) {
			try {
				const structuredContent = JSON.parse(articleBody) as string;
				if (structuredContent.length > content.length)
					content = structuredContent;
			} catch {
				// Ignore malformed structured data and keep the visible page text.
			}
		}
	}

	return { title, content: content.slice(0, MAX_CONTENT_CHARS) };
}

function fetchDirectPage(
	url: URL,
	addresses: PublicAddress[],
	options: WebReaderOptions,
): Promise<Response> {
	const signal = requestSignal(REQUEST_TIMEOUT_MS);
	if (!options.fetch)
		return (options.directRequest ?? requestPinnedWebPage)(
			url,
			addresses,
			signal,
		);
	// An explicit fetch override is a trusted test transport, never the production reader.
	return options.fetch(url, {
		headers: WEB_REQUEST_HEADERS,
		redirect: "manual",
		signal,
	});
}

async function fetchBrowserbasePage(
	url: URL,
	apiKey: string,
	fetchImpl: typeof fetch,
): Promise<Response> {
	await reserveWebQuota("browserbase-fetch", apiKey);
	const response = await fetchImpl(BROWSERBASE_FETCH_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-BB-API-Key": apiKey,
		},
		// Follow redirects ourselves so every destination is checked before fetching.
		body: JSON.stringify({
			url: url.href,
			format: "raw",
			allowRedirects: false,
		}),
		redirect: "error",
		signal: requestSignal(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Browserbase returned HTTP ${response.status}`);
	}
	const page = browserbasePageSchema.parse(
		JSON.parse(await readLimitedBody(response)),
	);
	// Redirects can legitimately have an empty body.
	if (
		page.statusCode >= 400 ||
		(page.statusCode < 300 && !page.content.trim())
	) {
		throw new Error("Browserbase could not retrieve readable page content");
	}
	// Keep only the metadata the reader uses, not upstream transport headers
	// (content-length/encoding describe the original page, not this JSON envelope).
	const headers = new Headers({ "content-type": page.contentType });
	for (const [name, value] of Object.entries(page.headers)) {
		if (name.toLowerCase() === "location") headers.set("location", value);
	}
	return new Response(
		[204, 205, 304].includes(page.statusCode) ? null : page.content,
		{
			status: page.statusCode,
			headers,
		},
	);
}

interface WebReaderOptions {
	fetch?: typeof fetch;
	browserbaseApiKey?: string;
	resolve?: typeof resolveAddresses;
	directRequest?: typeof requestPinnedWebPage;
}

export async function fetchPublicWebPage(
	rawUrl: string,
	options: WebReaderOptions = {},
): Promise<PublicWebPage> {
	let url = parseHttpUrl(rawUrl);
	if (!url) throw new Error("Invalid public web URL");
	const fetchImpl = options.fetch ?? fetch;
	let apiKey = (
		options.browserbaseApiKey ??
		(useBrowserbaseFetch() ? process.env.BROWSERBASE_API_KEY : undefined)
	)?.trim();

	for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
		const addresses = await assertPublicUrl(url, options.resolve);
		let response: Response;
		if (apiKey) {
			try {
				response = await fetchBrowserbasePage(url, apiKey, fetchImpl);
			} catch {
				// Never log provider error bodies: they may echo credentials or page data.
				log.warn(
					"[web] Browserbase retrieval failed; using the direct reader.",
				);
				apiKey = undefined;
				response = await fetchDirectPage(url, addresses, options);
			}
		} else {
			response = await fetchDirectPage(url, addresses, options);
		}

		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			const location = response.headers.get("location");
			if (!location) throw new Error("Redirect has no destination");
			url = new URL(location, url);
			if (url.protocol !== "http:" && url.protocol !== "https:") {
				throw new Error("Unsupported redirect protocol");
			}
			continue;
		}

		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`Web page returned HTTP ${response.status}`);
		}

		const contentType =
			response.headers.get("content-type")?.toLowerCase() ?? "";
		if (
			!contentType.includes("text/html") &&
			!contentType.includes("application/xhtml+xml") &&
			!contentType.includes("text/plain")
		) {
			await response.body?.cancel();
			throw new Error("URL is not an HTML or text page");
		}

		const html = await readLimitedBody(response);
		const page = extractReadableWebContent(html);
		if (!page.content) throw new Error("No readable content found on web page");
		return { url: url.href, ...page };
	}

	throw new Error("Too many redirects");
}

// Match only at the start of a complete link, never inside another URL.
export const YOUTUBE_REGEX =
	/^(?:https?:\/\/)?(?:(?:www\.|m\.)?youtube\.com|youtu\.be)\//i;

function normalizedYouTubeUrl(value: string): string | null {
	if (!YOUTUBE_REGEX.test(value)) return null;
	const url = parseHttpUrl(
		/^https?:\/\//i.test(value) ? value : `https://${value}`,
	);
	if (!url || !isPublicLookupUrl(url.href)) return null;
	if (url.hostname === "youtu.be") {
		if (!/^\/[\w-]+\/?$/.test(url.pathname)) return null;
	} else if (url.pathname === "/watch") {
		if (!/^[\w-]+$/.test(url.searchParams.get("v") ?? "")) return null;
	} else if (!/^\/shorts\/[\w-]+\/?$/.test(url.pathname)) return null;
	return url.href;
}

export function extractYouTubeUrl(ctx: LinkInput): PublicWebLink | null {
	const text = ctx.message?.text ?? "";
	const links = (ctx.message?.entities ?? []).filter(
		(entity) => entity.type === "url" || entity.type === "text_link",
	);
	function extract(value: string, start: number, length: number) {
		const url = normalizedYouTubeUrl(value);
		if (!url) return null;
		return {
			url,
			remainingText: (text.slice(0, start) + text.slice(start + length)).trim(),
		};
	}
	for (const { type, url, offset, length } of links) {
		const value =
			type === "text_link" ? (url ?? "") : text.slice(offset, offset + length);
		const link = extract(value, offset, length);
		if (link) return link;
	}

	// Keep query strings intact and never reinterpret a rejected entity or its label.
	for (const match of text.matchAll(/\S+/gu)) {
		const end = match.index + match[0].length;
		if (
			links.some(
				({ offset, length }) => offset < end && offset + length > match.index,
			)
		)
			continue;
		const token = match[0].replace(/^[<("'[“‘¿¡]+/u, "");
		const value = trimUrlPunctuation(token.replace(/[>"'”’]+$/u, ""));
		const link = extract(value, end - token.length, value.length);
		if (link) return link;
	}
	return null;
}
