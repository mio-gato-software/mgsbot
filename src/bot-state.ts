import { readFileSync } from "node:fs";
import { botNow } from "./bot-time.ts";
import { log } from "./logger.ts";
import { memoryPath } from "./runtime-paths.ts";
import { atomicWriteFileSync, isFileNotFound } from "./utils.ts";

const powerPath = memoryPath("bot-power.json");
const enableSleepSchedule = process.env.ENABLE_SLEEP_SCHEDULE !== "false";

let botOff: boolean | undefined;

export function isBotOff(): boolean {
	if (botOff !== undefined) return botOff;
	try {
		const state: unknown = JSON.parse(readFileSync(powerPath, "utf-8"));
		if (
			!state ||
			typeof state !== "object" ||
			!("off" in state) ||
			typeof state.off !== "boolean"
		) {
			throw new Error("Invalid bot power state");
		}
		botOff = state.off;
	} catch (error) {
		botOff = !isFileNotFound(error);
		if (botOff)
			log.error(
				"[bot-state] Could not read power state; pausing replies",
				error,
			);
	}
	return botOff;
}

export function setBotOff(value: boolean): void {
	atomicWriteFileSync(powerPath, `${JSON.stringify({ off: value })}\n`, 0o600);
	botOff = value;
}

export function isSleepingHour(): boolean {
	if (!enableSleepSchedule) return false;
	const now = botNow();
	const hour = now.hour();
	// 11:30 PM (23:30) to 6:00 AM
	return hour < 6 || (hour === 23 && now.minute() >= 30);
}
