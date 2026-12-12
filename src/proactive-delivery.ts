import { checkInsSchema } from "./memory/schemas.ts";
import { readStore } from "./memory/storage.ts";
import { memoryPath } from "./runtime-paths.ts";

export const CHECK_INS_PATH = memoryPath("check-ins.json");
const reservations = new Set<number>();

// The scheduler is single-process. A competing tick skips this chat immediately.
// Each sender still writes its own durable intent before contacting the channel.
export function reserveProactive(chatId: number) {
	if (reservations.has(chatId)) return;
	reservations.add(chatId);
	return () => reservations.delete(chatId);
}

export async function lastCheckIn(chatId: number) {
	const states = await readStore(CHECK_INS_PATH, checkInsSchema, () => []);
	return states.find((s) => s.chatId === chatId)?.lastSentTimestamp ?? 0;
}
