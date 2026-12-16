import { z } from "zod";
import { fields, validValue } from "./catalog.ts";
import type { Settings } from "./store.ts";

// The model can propose only enumerated non-secret settings. It receives no environment.
export async function proposeSettings(
	request: string,
	generate: (instructions: string, request: string) => Promise<string>,
	previousTopic?: string,
): Promise<Settings> {
	const options = Object.fromEntries(
		[...fields]
			.filter(([, v]) => v.choices && v.section !== "keys")
			.map(([k, v]) => [k, v.choices]),
	);
	const text = await generate(
		`Interpret a private bot settings request. Return only a JSON object mapping explicitly requested settings to strings from this catalog: ${JSON.stringify(options)}. AI_PLATFORM selects default AI, CHAT_PROVIDER only conversation, CLASSIFIER_PROVIDER routing decisions, STT transcribes incoming voice and TTS speaks. Use "" to return to automatic. For questions, ambiguity or unsupported changes return {}. Never infer or include keys, credentials, access changes or other settings.${previousTopic ? ` Most recent setup help was for ${previousTopic}.` : ""}`,
		request,
	);
	const proposal = z.record(z.string(), z.string()).parse(JSON.parse(text));
	if (Object.keys(proposal).length > 12) throw new Error("Too many changes");
	for (const [key, value] of Object.entries(proposal)) {
		if (!Object.hasOwn(options, key) || !validValue(key, value))
			throw new Error("Unsupported setting");
	}
	return proposal;
}
