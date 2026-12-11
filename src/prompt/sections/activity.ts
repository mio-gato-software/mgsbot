import { botNow } from "../../bot-time.ts";
import {
	getCurrentWeatherContext,
	getDailyWeatherForImage,
} from "../../daily-weather.ts";
import { isHoliday } from "../../holidays.ts";
import { weatherService } from "../../weather.ts";
import type { PromptSection } from "../types.ts";

const DAY_NAMES = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
];

function getTimeOfDayLabel(hour: number): string {
	if (hour < 6) return "early morning";
	if (hour < 12) return "morning";
	if (hour < 14) return "midday";
	if (hour < 18) return "afternoon";
	if (hour < 21) return "early evening";
	return "night";
}

function getActivityGuidance(): string {
	const now = botNow();
	const dayOfWeek = now.day();
	const dayName = DAY_NAMES[dayOfWeek] ?? "Day";
	const timeLabel = getTimeOfDayLabel(now.hour());
	const holiday = isHoliday(now.month(), now.date(), now.year());

	const dayType = holiday
		? "holiday"
		: dayOfWeek === 0 || dayOfWeek === 6
			? "weekend"
			: "weekday";

	return `It's ${dayName} ${timeLabel} (${dayType}). Use this timing only to tune the tone and pace of the conversation. Never announce the day of the week or the hour explicitly in your responses.`;
}

export const activityCurrent: PromptSection = {
	id: "activity.current",
	render() {
		return `## Time of day\n${getActivityGuidance()}`;
	},
};

export const timeAwareness: PromptSection = {
	id: "time.awareness",
	render() {
		return `## Time awareness
Pay attention to time markers in the message history (e.g., "[~17 hours passed with no chat activity]"). When significant time has passed, acknowledge it naturally: greet according to the time of day, don't pick up the previous conversation as if it just happened, and be aware that time has passed. You don't need to mention exact hours or the day of the week — just flow naturally with the temporal context. Avoid phrases like "one Sunday afternoon" or "this Tuesday" when acknowledging a gap.`;
	},
};

export const weatherCurrent: PromptSection = {
	id: "weather.current",
	async render() {
		const weatherContext = await getCurrentWeatherContext();
		if (!weatherContext) return null;
		const guidance = weatherService.isEnabled()
			? "Use WEATHER_LOOKUP for current weather questions or forecasts."
			: "Live weather lookup is disabled; do not present cached conditions as a fresh verification or forecast.";
		return `## Current weather\n${weatherContext}\n(Ambient context for this location only, cached by part of day. It does not establish any participant's location and is not a forecast. ${guidance} Never apply this city's conditions to another place.)`;
	},
};

export async function getImageWeatherInstruction(): Promise<string> {
	const imageWeather = await getDailyWeatherForImage();
	if (!imageWeather) return "";
	const weatherContext = await getCurrentWeatherContext();
	return `\n\n**Current weather:** ${weatherContext}. If your scene is outdoors (beach, park, street, terrace, pool, garden, balcony, window with an outside view), incorporate this weather visually in the prompt: sky, lighting, rain if it applies, etc. Don't mention it in text, just show it. For fully interior scenes with no outside view, ignore the weather.`;
}
