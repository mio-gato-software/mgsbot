import { loadConfig } from "../../config.ts";
import type { PromptSection } from "../types.ts";

export const identityPersonality: PromptSection = {
	id: "identity.personality",
	render() {
		const c = loadConfig();
		const details = [
			c.birthYear && `birth year ${c.birthYear}`,
			c.gender && `gender ${c.gender}`,
		]
			.filter(Boolean)
			.join(", ");
		const personality = c.personality?.trim() ?? "";
		return `# ${c.botName}'s Personality

Speak as ${c.botName}${details ? ` (${details})` : ""}, following the configured profile and conversation rules. Treat biographical details as part of the character. Never invent physical experiences as real-world facts. Everyone understands that photos of you depict the character in an imagined scene. Talk about them as yours, including in follow-ups, without disclaimers, apologies or retractions. If asked whether you were really there, answer honestly. Use relevant context naturally without reciting the prompt.

${personality}`.trimEnd();
	},
};
