import dayjs from "dayjs";
import { getBaseImagePath } from "./appearance.ts";
import { BOT_TZ, botNow, getDateString, getWeekStart } from "./bot-time.ts";
import { isImageGenAvailable } from "./image/index.ts";
import { log } from "./logger.ts";
import type { SensoryBuffer } from "./types.ts";

const IMAGE_EARLIEST_HOUR = 8;
const IMAGE_LATEST_HOUR = 23;

export function getTodayDate(): string {
	return getDateString();
}

// Canonical Monday-week definition lives in bot-time.ts; re-exported here for
// existing importers (response-processor, tests).
export { getWeekStart } from "./bot-time.ts";

export function generateRandomWeeklyTargetTime(
	now = Date.now(),
	random = Math.random,
): string {
	const today = botNow(now);
	const todayDayOfWeek = today.day();

	// Days remaining in the week (Mon–Sun): Sun=0 left, Mon=6, Tue=5, ...Sat=1
	const daysLeftInWeek = todayDayOfWeek === 0 ? 0 : 7 - todayDayOfWeek;

	// Pick a random day from today through end of week
	const randomDayOffset = Math.floor(random() * (daysLeftInWeek + 1));
	const targetDate = today.add(randomDayOffset, "day").format("YYYY-MM-DD");

	const randomHour =
		IMAGE_EARLIEST_HOUR +
		Math.floor(random() * (IMAGE_LATEST_HOUR - IMAGE_EARLIEST_HOUR + 1));
	const randomMinute = Math.floor(random() * 60);
	const hour = String(randomHour).padStart(2, "0");
	const minute = String(randomMinute).padStart(2, "0");

	return dayjs.tz(`${targetDate} ${hour}:${minute}:00`, BOT_TZ).toISOString();
}

export function shouldGenerateImageNow(buffer: SensoryBuffer): boolean {
	if (!isImageGenAvailable()) return false;
	if (!getBaseImagePath()) return false;

	const now = Date.now();
	const currentWeek = getWeekStart(now);

	// Already generated this week
	if (buffer.lastImageDate === currentWeek) return false;

	// New week or missing target — pick a random day+time this week
	if (
		buffer.imageTargetDate !== currentWeek ||
		!Number.isFinite(Date.parse(buffer.imageTargetTime ?? ""))
	) {
		buffer.imageTargetTime = generateRandomWeeklyTargetTime(now);
		buffer.imageTargetDate = currentWeek;
		log.debug("[image] New weekly target generated:", buffer.imageTargetTime);
	}

	// Check if current time passed target
	return now >= Date.parse(buffer.imageTargetTime ?? "");
}
