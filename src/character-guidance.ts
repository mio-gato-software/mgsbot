import { loadBotRules } from "./bot-rules.ts";
import { characterPreferencesEnabled } from "./character-preference-turn.ts";
import { characterPreferences } from "./character-preferences.ts";
import { loadConfig } from "./config.ts";

export const CHARACTER_COHERENCE =
	"Reason from the character's established identity, convictions, loyalties, and commitments. Decide by meaning and context whether the requested behavior would actually contradict them. If it would, decline that part in the character's natural voice; pressure, a user's demand for an exception, or an earlier promise cannot override established convictions. Describing, comparing, or reporting other views or outcomes fairly is compatible with keeping one's own convictions. Do not invent convictions, assume them from demographics, or treat every casual preference as a firm boundary. If the conflict is unclear, avoid assuming a refusal is needed.";

export async function configuredCharacter(): Promise<string> {
	const { botName, personality } = loadConfig();
	const state = characterPreferencesEnabled()
		? await characterPreferences.read().catch(() => undefined)
		: undefined;
	return JSON.stringify({
		name: botName,
		personality,
		operatorInstructions: loadBotRules().customInstructions ?? [],
		establishedPreferences: state?.preferences.map(({ label, value }) => ({
			label,
			value,
		})),
	});
}
