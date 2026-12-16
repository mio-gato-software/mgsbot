import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateProviderConfiguration } from "../provider-options.ts";
import { atomicWriteFileSync } from "../utils.ts";
import { fields, validValue } from "./catalog.ts";

export type Settings = Record<string, string>;
export function checkSettings(value: unknown): asserts value is Settings {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		!Object.entries(value).every(([k, v]) => validValue(k, v))
	)
		throw new Error("Invalid private bot settings");
}

// One overlay per bot. Keep secrets out of the conversation directory and backups.
// Never modify the supervisor's environment file. Removing an override restores it.
export function openSettings(base: NodeJS.ProcessEnv, dir = "./.env.d") {
	const id = base.BOT_TOKEN?.split(":")[0];
	if (!id || !/^\d+$/.test(id)) return;
	const owner = base.OWNER_USER_ID;
	const path = join(dir, `telegram-${id}.json`);
	const read = () =>
		existsSync(path) ? readFileSync(path, "utf8") : undefined;
	let raw = read();
	let saved: Settings = {};
	if (raw !== undefined) {
		try {
			const data = JSON.parse(raw);
			if (data.owner !== owner || data.version !== 1) throw new Error();
			checkSettings(data.values);
			saved = data.values;
		} catch {
			throw new Error(
				"Cannot load private Telegram settings. Check the owner and the settings file.",
			);
		}
	}
	const effective = (overrides: Settings): NodeJS.ProcessEnv => ({
		...base,
		...overrides,
	});
	return {
		base,
		get saved() {
			return saved;
		},
		effective,
		apply() {
			for (const [k, v] of Object.entries(saved)) process.env[k] = v;
		},
		commit(next: Settings) {
			checkSettings(next);
			if (
				!owner ||
				!/^[1-9]\d*$/.test(owner) ||
				validateProviderConfiguration(effective(next)).errors.length
			)
				throw new Error("Invalid configuration");
			if (read() !== raw) throw new Error("Settings changed on disk");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const content = JSON.stringify({ version: 1, owner, values: next });
			atomicWriteFileSync(path, content, 0o600);
			raw = content;
			saved = { ...next };
		},
	};
}
export type SettingsStore = NonNullable<ReturnType<typeof openSettings>>;
export function changedKeys(before: Settings, after: Settings) {
	return [...fields.keys()].filter((k) => before[k] !== after[k]);
}
