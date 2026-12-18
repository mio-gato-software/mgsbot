import { z } from "zod";
import { readBoundedDownload } from "../bounded-download.ts";
import { requestSignal } from "../operation-deadline.ts";
import { requestPinnedWebPage } from "../pinned-web-request.ts";
import { defineTool } from "../tools/registry.ts";
import { assertPublicUrl } from "../web-content.ts";

const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
const field = z
	.string()
	.regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/)
	.refine((k) => !Object.hasOwn(Object.prototype, k));
const parameter = z
	.strictObject({
		type: z.enum(["string", "integer", "boolean"]),
		format: z.literal("date").optional(),
		required: z.boolean().default(false),
		description: z.string().max(160).optional(),
	})
	.refine((p) => !p.format || p.type === "string");

export const manifestSchema = z.strictObject({
	id: identifier,
	name: z.string().trim().min(1).max(100),
	version: z.string().max(32),
	enabled: z.boolean(),
	type: z.literal("http"),
	chats: z.array(z.enum(["group", "direct"])).min(1),
	modes: z.array(z.enum(["conversation", "scheduled", "event_watch"])).min(1),
	baseUrl: z
		.string()
		.url()
		.refine((raw) => {
			const url = new URL(raw);
			return (
				url.protocol === "https:" &&
				raw === url.origin &&
				!url.username &&
				!url.password
			);
		}),
	authentication: z
		.strictObject({
			type: z.literal("header"),
			name: z.string().regex(/^(?:X-[a-zA-Z0-9-]+|Authorization)$/i),
			env: z.string(),
		})
		.optional(),
	instructions: z.literal("./instructions.md").optional(),
	staleField: field.optional(),
	updatedAtField: field.optional(),
	tools: z
		.array(
			z.strictObject({
				name: identifier,
				description: z.string().trim().min(1).max(400),
				method: z.literal("GET"),
				path: z.string().regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/),
				parameters: z.record(field, parameter).default({}),
			}),
		)
		.min(1)
		.max(16),
});
export type HttpManifest = z.infer<typeof manifestSchema>;
export async function requestPlugin(
	url: URL,
	headers: Record<string, string>,
	signal: AbortSignal,
) {
	const addresses = await assertPublicUrl(url);
	return requestPinnedWebPage(url, addresses, signal, undefined, headers);
}

function inputSchema(params: HttpManifest["tools"][number]["parameters"]) {
	const shape: Record<string, z.ZodType> = {};
	for (const [key, p] of Object.entries(params)) {
		const schema =
			p.type === "integer"
				? z.int()
				: p.type === "boolean"
					? z.boolean()
					: p.format === "date"
						? z.iso.date()
						: z.string().trim().min(1).max(160);
		shape[key] = p.required ? schema : schema.optional();
	}
	return z.strictObject(shape);
}

export function httpTools(
	plugin: HttpManifest,
	instructions: string,
	request = requestPlugin,
) {
	const auth = plugin.authentication;
	if (auth && auth.env !== `PLUGIN_${plugin.id.toUpperCase()}_KEY`)
		throw new Error("Invalid plugin credential binding");
	const key = auth && process.env[auth.env]?.trim();
	if (auth && (!key || !/^[\x20-\x7E]+$/.test(key)))
		throw new Error("Missing plugin credential");
	const catalog = plugin.tools.map(({ name, description, parameters }) => ({
		name,
		description,
		parameters,
	}));
	const guidance = `\n${plugin.name}\n${instructions}\nAvailable tools: ${JSON.stringify(catalog)}\n`;
	if (guidance.length > 8000 || (key && guidance.includes(key)))
		throw new Error("Invalid plugin instructions");
	return plugin.tools.map((tool) =>
		defineTool({
			name: tool.name,
			external: true,
			instructions: guidance,
			schema: inputSchema(tool.parameters),
			run: async (args) => {
				const url = new URL(tool.path, plugin.baseUrl);
				for (const [k, v] of Object.entries(args))
					url.searchParams.set(k, String(v));
				const headers: Record<string, string> = {
					Accept: "application/json",
					"Accept-Encoding": "identity",
				};
				if (auth && key) headers[auth.name] = key;
				const response = await request(url, headers, requestSignal());
				if (
					!response.ok ||
					!/^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(
						response.headers.get("content-type") ?? "",
					)
				) {
					await response.body?.cancel().catch(() => {});
					throw new Error("Unavailable plugin response");
				}
				const raw = (
					await readBoundedDownload(response, 64 * 1024, "Plugin response")
				).toString("utf8");
				const data = JSON.parse(raw);
				const body = JSON.stringify(data);
				if (
					!data ||
					typeof data !== "object" ||
					(key && (body.includes(key) || raw.includes(key)))
				)
					throw new Error("Invalid plugin response");
				if (plugin.staleField && data[plugin.staleField] !== false) {
					const updated = plugin.updatedAtField
						? z.iso
								.datetime({ offset: true })
								.safeParse(data[plugin.updatedAtField])
						: undefined;
					return {
						content: JSON.stringify({
							limitation:
								"Source stale or freshness unknown. No current facts verified.",
							lastUpdated: updated?.success ? updated.data : undefined,
						}),
					};
				}
				const source = JSON.stringify({
					url: url.href,
					title: plugin.name,
					checkedAt: new Date().toISOString(),
					content: body,
				});
				return { content: source, source };
			},
		}),
	);
}
