import { constants } from "node:fs";
import { mkdir, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { botNow } from "./bot-time.ts";
import { channelRoot } from "./channel-settings.ts";
import { getBotName } from "./config.ts";
import { log } from "./logger.ts";
import { capabilities } from "./prompt/modes.ts";

const LOGS_DIR = channelRoot(process.env.CHAT_LOG_DIR?.trim() || "./logs");
const enabled =
	capabilities.durableMemory && process.env.ENABLE_CHAT_LOG === "true";

const DEFAULT_RETENTION_DAYS = 30;
const retentionDays = (() => {
	const raw = Number(process.env.CHAT_LOG_RETENTION_DAYS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RETENTION_DAYS;
})();

let lastLoggedDate: string | null = null;
let writes = Promise.resolve();

async function openDailyLog(name: string, create = false) {
	const flags =
		constants.O_WRONLY |
		constants.O_APPEND |
		constants.O_NOFOLLOW |
		constants.O_NONBLOCK;
	const file = await open(
		join(LOGS_DIR, name),
		create ? flags | constants.O_CREAT : flags,
		0o600,
	);
	try {
		const status = await file.stat();
		if (!status.isFile())
			throw new Error("Chat log path is not a regular file");
		if ((status.mode & 0o777) !== 0o600) await file.chmod(0o600);
		return file;
	} catch (error) {
		await file.close();
		throw error;
	}
}

async function maintainLogs(today: string, cutoff: string): Promise<void> {
	const files = await readdir(LOGS_DIR, { withFileTypes: true });
	for (const file of files) {
		const match = file.name.match(/^(\d{4}-\d{2}-\d{2})\.txt$/);
		const date = match?.[1];
		if (!file.isFile() || !date || date === today) continue;
		try {
			if (date < cutoff) {
				await unlink(join(LOGS_DIR, file.name));
			} else {
				const handle = await openDailyLog(file.name);
				await handle.close();
			}
		} catch (error) {
			log.error("[chat-logger] Could not maintain a daily log", error);
		}
	}
}

function appendToLog(
	chatId: number,
	name: string,
	content: string,
	spacing: string,
): Promise<void> {
	const now = botNow();
	const today = now.format("YYYY-MM-DD");
	const timestamp = now.format("YYYY-MM-DD HH:mm:ss");
	writes = writes
		.then(async () => {
			if (today !== lastLoggedDate) {
				await mkdir(LOGS_DIR, { recursive: true, mode: 0o700 });
				await maintainLogs(
					today,
					now.subtract(retentionDays, "day").format("YYYY-MM-DD"),
				);
				lastLoggedDate = today;
			}
			const file = await openDailyLog(`${today}.txt`, true);
			try {
				await file.writeFile(
					`[chat ${chatId}] [${name} - ${timestamp}] ${content}${spacing}`,
					"utf-8",
				);
			} finally {
				await file.close();
			}
		})
		.catch((error) => {
			log.error("[chat-logger] Could not append to the chat log", error);
		});
	return writes;
}

export async function logUserMessage(
	chatId: number,
	userName: string,
	content: string,
): Promise<void> {
	if (enabled) await appendToLog(chatId, userName, content, "\n");
}

export async function logBotMessage(
	chatId: number,
	content: string,
): Promise<void> {
	if (!enabled) return;
	try {
		await appendToLog(chatId, getBotName(), content, "\n\n");
	} catch (error) {
		log.error("[chat-logger] Could not log the bot message", error);
	}
}
