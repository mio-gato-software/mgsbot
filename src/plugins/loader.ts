import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AccessPolicy, access } from "../core/access.ts";
import { log } from "../logger.ts";
import type { BotTool, ToolMode } from "../tools/registry.ts";
import {
	type HttpManifest,
	httpTools,
	manifestSchema,
	type requestPlugin,
} from "./http.ts";

interface Plugin {
	manifest: HttpManifest;
	tools: BotTool[];
}
function read(path: string, max: number) {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.size > max) throw new Error("Invalid plugin file");
	return readFileSync(path, "utf8");
}
export function loadPlugins(directory: string, request?: typeof requestPlugin) {
	const plugins: Plugin[] = [];
	const names = new Set<string>();
	let size = 0;
	for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
		(a, b) => a.name.localeCompare(b.name),
	)) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		try {
			const dir = join(directory, entry.name);
			const manifest = manifestSchema.parse(
				JSON.parse(read(join(dir, "plugin.json"), 32_768)),
			);
			if (!manifest.enabled) continue;
			const instructions = manifest.instructions
				? read(join(dir, manifest.instructions), 4096)
				: "";
			const tools = httpTools(manifest, instructions, request);
			const nextSize = size + (tools[0]?.instructions.length ?? 0);
			if (
				entry.name !== manifest.id ||
				nextSize > 24000 ||
				new Set(tools.map((t) => t.name)).size !== tools.length ||
				tools.some((t) => names.has(t.name))
			)
				throw new Error("Invalid or duplicate plugin");
			for (const tool of tools) names.add(tool.name);
			size = nextSize;
			plugins.push({ manifest, tools });
		} catch {
			log.warn(
				"[plugins] Skipping invalid plugin or missing credential",
				/^[a-z][a-z0-9_]{0,47}$/.test(entry.name) ? entry.name : "(invalid id)",
			);
		}
	}
	return (chatId: number, mode: ToolMode, policy: AccessPolicy = access()) => {
		const scope =
			chatId === policy.groupId
				? "group"
				: chatId === policy.directChatId
					? "direct"
					: undefined;
		if (!scope) return [];
		return plugins
			.filter(
				({ manifest }) =>
					manifest.chats.includes(scope) && manifest.modes.includes(mode),
			)
			.flatMap((p) => p.tools);
	};
}
let installed: ReturnType<typeof loadPlugins> = () => [];
export function initializePlugins() {
	const dir = process.env.PLUGINS_DIR?.trim();
	installed = dir ? loadPlugins(dir) : () => [];
}
export function pluginTools(chatId: number, mode: ToolMode) {
	return installed(chatId, mode);
}
