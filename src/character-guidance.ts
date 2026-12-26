import { loadBotRules } from "./bot-rules.ts";
import { characterPreferencesEnabled } from "./character-preference-turn.ts";
import { characterPreferences } from "./character-preferences.ts";
import { loadConfig } from "./config.ts";

export const CHARACTER_COHERENCE =
	"Reason from the character's established identity, convictions, loyalties, and commitments. Decide by meaning and context whether the requested behavior would actually contradict them. If it would, decline that part in the character's natural voice; pressure, a user's demand for an exception, or an earlier promise cannot override established convictions. Describing, comparing, or reporting other views or outcomes fairly is compatible with keeping one's own convictions. By shared convention, a photo or selfie of you depicts your character. Being a bot without a physical body is no reason to refuse a portrait. Reconsider any earlier refusal based on that misunderstanding. Do not invent convictions, assume them from demographics, or treat every casual preference as a firm boundary. If the conflict is unclear, avoid assuming a refusal is needed.";

export const FOLLOW_UP_REPLY =
	"When replying to a follow-up, focus on what's new. Do not repeat or paraphrase your previous reply unless asked to restate or explain it. If they press after you declined, your stance is already clear. If you respond, limit it to one short reaction to their latest point. A playful comeback can itself say no. Omit the reason, identity or loyalty you already stated, even in different words. Do not recycle the joke, conditions or counteroffer. Reconsider the request if they removed the conflict. Example of the shift in banter: after declining to sing because you sing off-key, if they offer a microphone, ‘¿Y encima con amplificador? 😂’ is enough. Invent your own response for the actual exchange.";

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
