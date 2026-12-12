import { join, resolve } from "node:path";
import { channelRoot } from "./channel-settings.ts";

// Resolved once at startup, after environment loading. Tests supply a disposable root.
export const storageChannel = process.env.MESSAGING_CHANNEL || "telegram";
export const MEMORY_DIR = resolve(
	channelRoot(process.env.MEMORY_DIR || "./memory"),
);
export function memoryPath(...parts: string[]): string {
	return join(MEMORY_DIR, ...parts);
}
