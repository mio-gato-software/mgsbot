import { z } from "zod";
import { withDeadline } from "../operation-deadline.ts";
import { hasPrivateQueryData } from "../web-privacy.ts";

export const noticeSchema = z.string().trim().min(1).max(240);
export const CONTROL_MARKER =
	/\[\s*\/?\s*(?:WEB_SEARCH|WEB_READ|WEATHER_LOOKUP|TOOL_CALL)\b/i;
const envelope = z.strictObject({
	tool: z.string(),
	arguments: z.record(z.string(), z.unknown()),
	notice: noticeSchema.optional(),
});

export type ToolMode = "conversation" | "scheduled" | "event_watch";
export interface ToolResult {
	content: string;
	/** Only verified, fresh tool responses may be supplied to event reviewers. */
	source?: string;
}
export interface BotTool {
	name: string;
	instructions: string;
	external: boolean;
	prepare(value: unknown): {
		args: unknown;
		key: string;
		private: boolean;
		run: () => Promise<ToolResult>;
	};
}

export function defineTool<T>(definition: {
	name: string;
	instructions: string;
	external?: boolean;
	schema: z.ZodType<T>;
	key?: (args: T) => unknown;
	private?: (args: T) => boolean;
	run: (args: T) => Promise<ToolResult>;
}): BotTool {
	return {
		name: definition.name,
		instructions: definition.instructions,
		external: definition.external ?? false,
		prepare(value) {
			const args = definition.schema.parse(value);
			return {
				args,
				key: JSON.stringify([definition.name, definition.key?.(args) ?? args]),
				// A tool-specific check can add protection, never disable the
				// shared private-data scan of its arguments.
				private:
					definition.private?.(args) === true ||
					hasPrivateQueryData(JSON.stringify(args)),
				run: () => definition.run(args),
			};
		},
	};
}

export class ToolRegistry {
	private readonly tools = new Map<string, BotTool>();
	constructor(tools: BotTool[] = []) {
		for (const tool of tools) this.register(tool);
	}
	register(tool: BotTool) {
		if (this.tools.has(tool.name)) throw new Error("Duplicate tool name");
		this.tools.set(tool.name, tool);
	}
	get size() {
		return this.tools.size;
	}
	instructions() {
		return [
			...new Set(Array.from(this.tools.values(), (tool) => tool.instructions)),
		].join("\n");
	}
	prepare(text: string, silent: boolean) {
		if (text.length > 10_000) return;
		const match = text
			.trim()
			.match(
				/^\[(WEB_SEARCH|WEB_READ|WEATHER_LOOKUP|TOOL_CALL)\]([\s\S]*?)\[\/\1\]$/i,
			);
		if (!match) return;
		try {
			const marker = match[1]?.toUpperCase();
			const value = JSON.parse(match[2] ?? "");
			if (!value || typeof value !== "object" || Array.isArray(value)) return;
			const external = marker === "TOOL_CALL";
			const call = external ? envelope.parse(value) : undefined;
			const name = call?.tool ?? marker;
			const tool = name && this.tools.get(name);
			if (!tool || tool.external !== external) return;
			const { notice, ...params } = value;
			const message = noticeSchema.parse(
				notice === undefined && (silent || external) ? "Consultando." : notice,
			);
			const prepared = tool.prepare(
				call ? call.arguments : { ...params, notice: message },
			);
			const request = external
				? { tool: name, arguments: prepared.args, notice: message }
				: prepared.args;
			return {
				...prepared,
				name: tool.name,
				external,
				notice: message,
				control: `[${marker}]${JSON.stringify(request)}[/${marker}]`,
			};
		} catch {
			return;
		}
	}
}

/** One executor per turn. A rejected request never reaches a transport. */
export class ToolExecutor {
	private readonly seen = new Set<string>();
	constructor(
		readonly registry: ToolRegistry,
		previousKey?: string,
	) {
		if (previousKey) this.seen.add(previousKey);
	}
	prepare(text: string, silent = false) {
		const call = this.registry.prepare(text, silent);
		if (!call)
			return {
				error:
					"The lookup request was invalid or disabled. No search was performed for that request. No weather or page lookup was performed for that request. Explain any missing verification.",
			} as const;
		if (call.private || hasPrivateQueryData(call.notice))
			return {
				error:
					"A lookup was blocked because its parameters contained potentially private data. Do not repeat or disclose those parameters. Ask for public search terms or a city if necessary.",
			} as const;
		if (this.seen.has(call.key))
			return {
				error:
					"An identical lookup was already attempted. Do not retry or claim a fresh verification; finish with available evidence or ask for clarification.",
			} as const;
		return {
			control: call.control,
			name: call.name,
			key: call.key,
			notice: call.notice,
			external: call.external,
			execute: (timeoutMs: number) => {
				if (this.seen.has(call.key)) throw new Error("Duplicate tool call");
				this.seen.add(call.key);
				return withDeadline(
					"lookup batch",
					Math.min(timeoutMs, call.external ? 10_000 : 45_000),
					call.run,
				);
			},
		};
	}
}
